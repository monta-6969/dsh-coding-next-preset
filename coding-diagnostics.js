/**
 * coding-next 统一诊断与 LSP 桥接插件（3A + 3B）。
 *
 * 提供两部分协同能力，共享同一个懒启动 LspManager 实例：
 *   1. 三个只读、可并发的 LSP 工具（注册在 preset 作用域，自动进入 PTC SDK）：
 *      - `lsp_diagnostics`：检查指定文件的语法/类型诊断（有 LSP 走 LSP，无 LSP 自动回退 3A 快检）。
 *      - `lsp_definition`：按 1-based 行列号跳转到符号定义。
 *      - `lsp_references`：按 1-based 行列号查找符号引用。
 *   2. 改后自动诊断钩子（`tools/post-execute`，仅作用域内生效）：
 *      - 监听 `write` / `edit` / `apply_patch` 的成功修改路径；
 *      - 在 PTC（`run_code`）内批量修改多个文件时，先按 `rootCallId` 去重收集，
 *        等整次 `run_code` 结束后统一检查一次，避免跨文件改动中途的瞬时误报；
 *      - 无报错时零输出、不占任何 token；仅在存在 error 时通过 `additionalContexts`
 *        附带一条精简诊断提醒（`form: 'notice'`）。
 */

import { randomUUID } from 'node:crypto'
import { access } from 'node:fs/promises'
import path from 'node:path'
import { runFastDiagnostics } from './fast-diagnostics.js'
import { LspManager } from './lsp-client.js'

export const name = 'coding-next-diagnostics'

/** 依赖工具注册表与提示词服务（workingDirectory 可选，存在时用于解析相对路径）。 */
export const inject = ['tools', 'systemPrompt']

const MUTATING_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const MAX_ERRORS_PER_NOTICE = 20
const MAX_SUMMARY_CHARS = 120
const DEFAULT_MAX_REFERENCES = 50
const DEFAULT_TOOL_TIMEOUT_MS = 15_000
const POST_EDIT_TIMEOUT_MS = 3_000

const DIAGNOSTIC_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['line', 'column', 'severity', 'message'],
  properties: {
    line: { type: 'integer', description: '1-based line number.' },
    column: { type: 'integer', description: '1-based column number.' },
    severity: { type: 'string', enum: ['error', 'warning', 'information', 'hint'] },
    code: { type: 'string' },
    source: { type: 'string' },
    message: { type: 'string' },
  },
}

const LOCATION_ITEM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'line', 'column', 'preview'],
  properties: {
    path: { type: 'string', description: 'Absolute file path.' },
    line: { type: 'integer', description: '1-based line number.' },
    column: { type: 'integer', description: '1-based column number.' },
    preview: { type: 'string', description: 'Trimmed source line preview.' },
  },
}

/** @param {string} targetPath */
async function exists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

/** @param {string} summary */
function boundSummary(summary) {
  return summary.length <= MAX_SUMMARY_CHARS
    ? summary
    : `${summary.slice(0, MAX_SUMMARY_CHARS - 1)}…`
}

/**
 * 构造符合 DSH `UserMessage` + `form: 'notice'` 契约的只读上下文消息。
 * @param {string} text
 * @param {string} summary
 */
function createDiagnosticNotice(text, summary) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
    source: Object.freeze({
      kind: 'coding-next-diagnostics',
      form: 'notice',
      summary: boundSummary(summary),
    }),
  })
}

/**
 * 解析工具参数里的路径，与 DSH `tool-fs` 保持一致的会话 cwd 语义。
 * @param {any} ctx
 * @param {string} filePath
 * @param {any} exec
 */
async function resolveToolPath(ctx, filePath, exec) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new Error('file_path must be a non-empty string')
  }
  if (path.isAbsolute(filePath)) return path.resolve(filePath)
  let cwd = process.cwd()
  try {
    const wd = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
    if (exec?.agent && typeof wd?.ensure === 'function') {
      const ensured = await wd.ensure(exec.agent, exec.signal)
      if (typeof ensured === 'string' && ensured.length > 0) cwd = ensured
    }
  } catch {
    // 回退到进程 cwd
  }
  return path.resolve(cwd, filePath)
}

/**
 * 校验正整数行列号（1-based）。
 * @param {unknown} value
 * @param {string} fieldName
 */
function parsePositiveInt(value, fieldName) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${fieldName} must be an integer >= 1`)
  }
  return value
}

/**
 * 清洗单条诊断对象，确保严格满足输出 JSON Schema（去掉 undefined 字段）。
 * @param {any} item
 */
function cleanDiagnostic(item) {
  const out = {
    line: Number.isInteger(item?.line) && item.line >= 1 ? item.line : 1,
    column: Number.isInteger(item?.column) && item.column >= 1 ? item.column : 1,
    severity: ['error', 'warning', 'information', 'hint'].includes(item?.severity)
      ? item.severity
      : 'error',
    message: String(item?.message ?? 'Diagnostic error'),
  }
  if (typeof item?.code === 'string' && item.code.length > 0) out.code = item.code
  if (typeof item?.source === 'string' && item.source.length > 0) out.source = item.source
  return out
}

/**
 * 从 `write` / `edit` / `apply_patch` 的成功结果提取本次改动后的文件路径。
 * @param {string} toolName
 * @param {any} result
 * @returns {string[]}
 */
export function extractModifiedPaths(toolName, result) {
  if (!result || result.isError) return []
  const value = result.value
  if (!value || typeof value !== 'object') return []

  if (toolName === 'write' || toolName === 'edit') {
    return typeof value.path === 'string' && value.path.length > 0 ? [value.path] : []
  }

  if (toolName === 'apply_patch') {
    const paths = new Set()
    if (Array.isArray(value.operations)) {
      for (const op of value.operations) {
        if (op?.status !== 'completed') continue
        if (op.kind === 'delete') continue
        const target = op.kind === 'move' ? (op.destination ?? op.path) : op.path
        if (typeof target === 'string' && target.length > 0) paths.add(target)
      }
      return [...paths]
    }
    if (Array.isArray(value.affectedPaths)) {
      return value.affectedPaths.filter((p) => typeof p === 'string' && p.length > 0)
    }
  }
  return []
}

/**
 * 对单个文件执行诊断：优先 LSP，无可用 LSP 时自动回退到 fast-diagnostics（3A）。
 * @param {LspManager} lspManager
 * @param {string} filePath
 * @param {{ includeWarnings?: boolean, timeoutMs?: number, signal?: AbortSignal }} [options]
 */
export async function diagnoseFile(lspManager, filePath, options = {}) {
  const resolved = path.resolve(filePath)
  const includeWarnings = options.includeWarnings ?? false
  const timeoutMs = options.timeoutMs ?? POST_EDIT_TIMEOUT_MS

  if (!(await exists(resolved))) {
    return { available: false, server: 'none', diagnostics: [], message: `File not found: ${resolved}` }
  }

  const client = await lspManager.clientForFile(resolved)
  if (client) {
    try {
      const raw = await client.getDiagnostics(resolved, {
        waitMs: timeoutMs,
        signal: options.signal,
      })
      const filtered = raw
        .map(cleanDiagnostic)
        .filter((d) => includeWarnings || d.severity === 'error')
      return {
        available: true,
        server: `lsp:${client.serverId}`,
        diagnostics: filtered.slice(0, MAX_ERRORS_PER_NOTICE),
      }
    } catch {
      // LSP 异常时降级到快速检查
    }
  }

  const fast = await runFastDiagnostics(resolved, { timeoutMs, signal: options.signal })
  const filtered = fast.diagnostics
    .map(cleanDiagnostic)
    .filter((d) => includeWarnings || d.severity === 'error')
  if (fast.checker === 'none') {
    return {
      available: false,
      server: 'none',
      diagnostics: [],
      message: 'No LSP server or fast syntax checker available for this file type.',
    }
  }
  return {
    available: true,
    server: `fast:${fast.checker}`,
    diagnostics: filtered.slice(0, MAX_ERRORS_PER_NOTICE),
  }
}

/**
 * 将多文件报错格式化为精简的改后诊断提示；无任何 error 时返回 undefined。
 * @param {Array<{ filePath: string, server: string, diagnostics: Array<any> }>} entries
 */
export function formatPostEditNotice(entries) {
  const lines = []
  let totalErrors = 0
  const fileNames = []

  for (const entry of entries) {
    const errors = entry.diagnostics.filter((d) => d.severity === 'error')
    if (errors.length === 0) continue
    fileNames.push(path.basename(entry.filePath))
    for (const d of errors) {
      totalErrors++
      if (lines.length < MAX_ERRORS_PER_NOTICE) {
        const codeTag = d.code ? ` [${d.code}]` : ''
        const srcTag = d.source ? ` (${d.source})` : ''
        lines.push(`- ${entry.filePath}:${d.line}:${d.column}${codeTag}${srcTag}: ${d.message}`)
      }
    }
  }

  if (totalErrors === 0) return undefined
  const overflow = totalErrors > lines.length ? `\n… (${totalErrors - lines.length} more errors omitted)` : ''
  const text = `Post-edit diagnostics found ${totalErrors} error(s) in modified file(s). Fix before finishing:\n${lines.join('\n')}${overflow}`
  const summary = `Diagnostics: ${totalErrors} error(s) in ${fileNames.slice(0, 3).join(', ')}`
  return createDiagnosticNotice(text, summary)
}

/**
 * 渲染诊断列表为纯文本块。
 * @param {{ available: boolean, server: string, diagnostics: Array<any>, message?: string }} value
 */
function renderDiagnosticsText(value) {
  if (!value.available) return value.message || 'Diagnostics unavailable.'
  if (value.diagnostics.length === 0) return `No diagnostics (${value.server}).`
  const lines = value.diagnostics.map((d) => {
    const codeTag = d.code ? ` [${d.code}]` : ''
    return `${d.severity.toUpperCase()} L${d.line}:${d.column}${codeTag} ${d.message}`
  })
  return `[${value.server}] ${value.diagnostics.length} diagnostic(s):\n${lines.join('\n')}`
}

/**
 * 渲染位置列表为纯文本块。
 * @param {{ available: boolean, server: string, locations: Array<any>, total?: number, truncated?: boolean, message?: string }} value
 */
function renderLocationsText(value) {
  if (!value.available) return value.message || 'LSP server unavailable.'
  if (value.locations.length === 0) return `No locations found (${value.server}).`
  const lines = value.locations.map((loc) =>
    `${loc.path}:${loc.line}:${loc.column}${loc.preview ? `  ${loc.preview}` : ''}`
  )
  const extra = value.truncated && typeof value.total === 'number'
    ? `\n… (${value.total - value.locations.length} more locations truncated)`
    : ''
  return `[${value.server}] ${lines.join('\n')}${extra}`
}

/**
 * @param {any} ctx - preset 作用域上下文
 * @param {{ lspManager?: LspManager, postEditTimeoutMs?: number }} [config]
 */
export function apply(ctx, config = {}) {
  const ownsManager = !config.lspManager
  const lspManager = config.lspManager ?? new LspManager({ logger: ctx.logger })
  const postEditTimeoutMs = config.postEditTimeoutMs ?? POST_EDIT_TIMEOUT_MS

  if (ownsManager) {
    ctx.effect(() => () => lspManager.dispose(), 'coding-next-diagnostics: lsp cleanup')
  }

  // ── 1. 注册 1 行精简 LSP 工具说明段 ─────────────────────────────────────────
  const registerPrompt = () => {
    let order = 505
    try {
      const grepOrder = ctx.systemPrompt?.getSectionOrder?.('TOOL_GREP')
      if (typeof grepOrder === 'number') order = grepOrder + 5
    } catch {
      // 宿主无 TOOL_GREP key 时退回默认值 505
    }
    return ctx.systemPrompt.section({
      name: 'tool:lsp',
      order,
      interpolate: false,
      text: ({ scope }) => ctx.tools.get('lsp_diagnostics', scope) === undefined
        ? ''
        : 'Use lsp_definition / lsp_references (1-based line and character) for symbol navigation when an LSP server is available, and lsp_diagnostics for file-level checks (falls back to fast syntax checks when no LSP is installed).',
    })
  }
  ctx.effect(registerPrompt, 'coding-next-diagnostics: tool:lsp section')

  // ── 2. 注册 lsp_diagnostics / lsp_definition / lsp_references ───────────────
  ctx.tools.register({
    name: 'lsp_diagnostics',
    description: 'Check syntax/type diagnostics for a file using its Language Server when installed, falling back to fast local syntax checks (JSON, JS/MJS/CJS, Python, local tsc).',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path'],
      properties: {
        file_path: { type: 'string', description: 'File path (absolute or relative to the session working directory).' },
        include_warnings: { type: 'boolean', description: 'Include warnings/info in addition to errors. Defaults to false.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['available', 'server', 'diagnostics'],
        properties: {
          available: { type: 'boolean' },
          server: { type: 'string' },
          diagnostics: { type: 'array', items: DIAGNOSTIC_ITEM_SCHEMA },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderDiagnosticsText(value) }],
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const resolved = await resolveToolPath(ctx, args?.file_path, exec)
      return diagnoseFile(lspManager, resolved, {
        includeWarnings: Boolean(args?.include_warnings),
        timeoutMs: DEFAULT_TOOL_TIMEOUT_MS - 1000,
        signal: exec?.signal,
      })
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Diagnostics ${args?.file_path ?? ''}`.trim(),
      kind: 'read',
    }),
  })

  ctx.tools.register({
    name: 'lsp_definition',
    description: 'Jump to the definition of a symbol at a 1-based line and character position via the workspace Language Server.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path', 'line', 'character'],
      properties: {
        file_path: { type: 'string', description: 'File path containing the symbol.' },
        line: { type: 'integer', description: '1-based line number.' },
        character: { type: 'integer', description: '1-based character (column) offset on that line.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['available', 'server', 'locations'],
        properties: {
          available: { type: 'boolean' },
          server: { type: 'string' },
          locations: { type: 'array', items: LOCATION_ITEM_SCHEMA },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderLocationsText(value) }],
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const resolved = await resolveToolPath(ctx, args?.file_path, exec)
      const line = parsePositiveInt(args?.line, 'line')
      const character = parsePositiveInt(args?.character, 'character')
      const client = await lspManager.clientForFile(resolved)
      if (!client) {
        return {
          available: false,
          server: 'none',
          locations: [],
          message: `No LSP server installed for ${path.basename(resolved)}; fall back to grep/read.`,
        }
      }
      const locations = await client.definition(resolved, line, character, {
        timeoutMs: DEFAULT_TOOL_TIMEOUT_MS - 1000,
        signal: exec?.signal,
      })
      return { available: true, server: `lsp:${client.serverId}`, locations }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Definition ${args?.file_path ?? ''}:${args?.line ?? ''}`,
      kind: 'read',
    }),
  })

  ctx.tools.register({
    name: 'lsp_references',
    description: 'Find all references to a symbol at a 1-based line and character position via the workspace Language Server.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['file_path', 'line', 'character'],
      properties: {
        file_path: { type: 'string', description: 'File path containing the symbol.' },
        line: { type: 'integer', description: '1-based line number.' },
        character: { type: 'integer', description: '1-based character (column) offset on that line.' },
        include_declaration: { type: 'boolean', description: 'Include the symbol declaration in results. Defaults to true.' },
        max_results: { type: 'integer', description: 'Maximum locations to return. Defaults to 50.' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['available', 'server', 'total', 'truncated', 'locations'],
        properties: {
          available: { type: 'boolean' },
          server: { type: 'string' },
          total: { type: 'integer' },
          truncated: { type: 'boolean' },
          locations: { type: 'array', items: LOCATION_ITEM_SCHEMA },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: renderLocationsText(value) }],
    },
    timeoutMs: DEFAULT_TOOL_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const resolved = await resolveToolPath(ctx, args?.file_path, exec)
      const line = parsePositiveInt(args?.line, 'line')
      const character = parsePositiveInt(args?.character, 'character')
      const maxResults = args?.max_results === undefined
        ? DEFAULT_MAX_REFERENCES
        : Math.min(200, parsePositiveInt(args.max_results, 'max_results'))

      const client = await lspManager.clientForFile(resolved)
      if (!client) {
        return {
          available: false,
          server: 'none',
          total: 0,
          truncated: false,
          locations: [],
          message: `No LSP server installed for ${path.basename(resolved)}; fall back to grep.`,
        }
      }
      const all = await client.references(resolved, line, character, {
        includeDeclaration: args?.include_declaration ?? true,
        timeoutMs: DEFAULT_TOOL_TIMEOUT_MS - 1000,
        signal: exec?.signal,
      })
      const locations = all.slice(0, maxResults)
      return {
        available: true,
        server: `lsp:${client.serverId}`,
        total: all.length,
        truncated: all.length > locations.length,
        locations,
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `References ${args?.file_path ?? ''}:${args?.line ?? ''}`,
      kind: 'read',
    }),
  })

  // ── 3. 改后自动诊断钩子（PTC 批量合批 + 直调即检，永不抛出异常） ─────────────
  /** @type {Map<string, Set<string>>} rootCallId -> deduplicated modified absolute paths */
  const pendingByRoot = new Map()

  const collectAndDiagnose = async (paths, signal) => {
    const entries = []
    for (const filePath of paths) {
      if (signal?.aborted) break
      try {
        const res = await diagnoseFile(lspManager, filePath, {
          includeWarnings: false,
          timeoutMs: postEditTimeoutMs,
          signal,
        })
        if (res.diagnostics.length > 0) {
          entries.push({ filePath, server: res.server, diagnostics: res.diagnostics })
        }
      } catch (error) {
        ctx.logger?.warn?.(`coding-next-diagnostics: check failed for ${filePath}: ${error?.message ?? error}`)
      }
    }
    return formatPostEditNotice(entries)
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next()
    try {
      // 仅对属于真实 agent 轮次的调用挂上下文
      if (!exec) return downstream

      if (MUTATING_TOOLS.has(exec.name)) {
        const paths = extractModifiedPaths(exec.name, result)
        if (paths.length === 0) return downstream

        // 在 run_code 内部：先暂存去重，等整次 run_code 结束统一诊断，避免跨文件改动瞬时误报
        if (exec.parent !== undefined && exec.rootCallId) {
          let set = pendingByRoot.get(exec.rootCallId)
          if (!set) pendingByRoot.set(exec.rootCallId, set = new Set())
          for (const p of paths) set.add(path.resolve(p))
          return downstream
        }

        // 直调场景（非 PTC）：立即诊断
        const notice = await collectAndDiagnose(paths, exec.signal)
        if (!notice) return downstream
        return {
          ...downstream,
          additionalContexts: [...(downstream.additionalContexts ?? []), notice],
        }
      }

      if (exec.name === 'run_code' && exec.rootCallId) {
        const staged = pendingByRoot.get(exec.rootCallId)
        pendingByRoot.delete(exec.rootCallId)
        if (!staged || staged.size === 0) return downstream

        const notice = await collectAndDiagnose([...staged], exec.signal)
        if (!notice) return downstream
        return {
          ...downstream,
          additionalContexts: [...(downstream.additionalContexts ?? []), notice],
        }
      }
    } catch (error) {
      ctx.logger?.warn?.(`coding-next-diagnostics: post-execute hook failed: ${error?.message ?? error}`)
    }
    return downstream
  })

  // 兜底清理：若 run_code 因异常跳过 post-execute，防止 pendingByRoot 泄漏
  ctx.on('tools/result', (exec) => {
    if (exec?.name === 'run_code' && exec.rootCallId) {
      pendingByRoot.delete(exec.rootCallId)
    }
  })
}
