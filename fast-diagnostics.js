/**
 * 轻量级无常驻进程的快速静态诊断（3A）。
 *
 * 定位：在未安装 LSP 或 LSP 未覆盖的文件类型上，为 write / edit / apply_patch
 * 提供毫秒~秒级语法/类型快检。正常无错时返回空数组，不向模型注入任何噪声。
 */

import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const DEFAULT_TIMEOUT_MS = 3000
const MAX_DIAGNOSTICS = 20

const JS_EXTS = new Set(['.js', '.mjs', '.cjs'])
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts'])
const PY_EXTS = new Set(['.py'])
const JSON_EXTS = new Set(['.json'])

/**
 * Well-known JSON-with-comments files (and VS Code settings) that are valid
 * despite not being strict RFC 8259 JSON. Strict `JSON.parse` would report a
 * false syntax error on every edit that keeps their comments or trailing commas.
 */
const JSONC_BASENAMES = new Set(['tsconfig.json', 'jsconfig.json', 'devcontainer.json', 'tslint.json'])

/** @param {string} filePath */
function isJsoncFile(filePath) {
  const base = path.basename(filePath).toLowerCase()
  if (JSONC_BASENAMES.has(base) || base.endsWith('.code-workspace')) return true
  return /(^|[\\/])\.vscode(?:-insiders)?[\\/]/i.test(filePath)
}

/**
 * Build a `cmd.exe` invocation for a `.cmd`/`.bat` shim on Windows.
 *
 * `cmd.exe /d /s /c` strips one outer pair of quotes, so the command line is
 * wrapped in an extra pair (`""C:\path with spaces\tool.cmd" "arg""`) and must
 * reach cmd verbatim. Passing an argv array without `windowsVerbatimArguments`
 * makes Node re-quote the whole line; cmd then splits a shim path containing
 * spaces at the first space ("'C:\Users\...' is not recognized ...").
 * @param {string} command
 * @param {string[]} args
 * @returns {{ file: string, argv: string[], windowsVerbatimArguments: true }}
 */
export function cmdShimInvocation(command, args) {
  const quoted = args.map((arg) => `"${String(arg).replaceAll('"', '\\"')}"`)
  const line = `""${command}" ${quoted.join(' ')}"`
  return {
    file: process.env.ComSpec || 'cmd.exe',
    argv: ['/d', '/s', '/c', line],
    windowsVerbatimArguments: true,
  }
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

/**
 * 向上查找最近包含任一标记文件的目录。
 * @param {string} filePath
 * @param {readonly string[]} markers
 * @returns {Promise<string | undefined>}
 */
export async function findNearestRoot(filePath, markers) {
  let current = path.dirname(path.resolve(filePath))
  while (true) {
    for (const marker of markers) {
      if (await exists(path.join(current, marker))) return current
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 在项目本地目录链（node_modules/.bin 或 .venv）里查找可执行文件。
 * @param {string} startDir
 * @param {string} binName
 * @param {'node' | 'python'} ecosystem
 * @returns {Promise<string | undefined>}
 */
export async function findLocalBinary(startDir, binName, ecosystem) {
  const isWin = process.platform === 'win32'
  const candidates = ecosystem === 'node'
    ? (isWin ? [`${binName}.cmd`, `${binName}.exe`, binName] : [binName])
    : (isWin ? [`${binName}.exe`, `${binName}.cmd`, binName] : [binName])

  let current = path.resolve(startDir)
  while (true) {
    const binDirs = ecosystem === 'node'
      ? [path.join(current, 'node_modules', '.bin')]
      : isWin
        ? [path.join(current, '.venv', 'Scripts'), path.join(current, 'venv', 'Scripts')]
        : [path.join(current, '.venv', 'bin'), path.join(current, 'venv', 'bin')]

    for (const dir of binDirs) {
      for (const candidate of candidates) {
        const full = path.join(dir, candidate)
        if (await exists(full)) return full
      }
    }
    const parent = path.dirname(current)
    if (parent === current) return undefined
    current = parent
  }
}

/**
 * 运行外部检查命令；Windows 下对 .cmd/.bat 自动走 cmd.exe /c，避免 shell 注入。
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs?: number, signal?: AbortSignal }} options
 * @returns {Promise<{ ok: boolean, stdout: string, stderr: string, timedOut: boolean, notFound: boolean }>}
 */
async function runCheckCommand(command, args, options = {}) {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)
  const spec = isWinCmd ? cmdShimInvocation(command, args) : { file: command, argv: args }
  try {
    const { stdout, stderr } = await execFileAsync(spec.file, spec.argv, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      signal: options.signal,
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
    })
    return { ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), timedOut: false, notFound: false }
  } catch (error) {
    const code = error?.code
    const timedOut = Boolean(error?.killed) || code === 'ETIMEDOUT' || error?.name === 'AbortError'
    const notFound = code === 'ENOENT'
    return {
      ok: false,
      stdout: String(error?.stdout ?? ''),
      stderr: String(error?.stderr ?? ''),
      timedOut,
      notFound,
    }
  }
}

/**
 * 将字符偏移转换为 1-based 行列号。
 * @param {string} content
 * @param {number} offset
 */
function offsetToLineColumn(content, offset) {
  const safeOffset = Math.max(0, Math.min(offset, content.length))
  let line = 1
  let column = 1
  for (let i = 0; i < safeOffset; i++) {
    if (content.charCodeAt(i) === 10) {
      line++
      column = 1
    } else {
      column++
    }
  }
  return { line, column }
}

/**
 * 进程内 JSON 校验（0ms）。
 * @param {string} filePath
 */
async function checkJson(filePath) {
  let content
  try {
    content = await readFile(filePath, 'utf8')
  } catch {
    return { checker: 'json', diagnostics: [] }
  }
  try {
    // A UTF-8 BOM is tolerated by most JSON tools (and common on Windows); JSON.parse rejects it.
    JSON.parse(content.replace(/^\uFEFF/, ''))
    return { checker: 'json', diagnostics: [] }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    let line = 1
    let column = 1
    const lineColMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i)
    if (lineColMatch) {
      line = Number(lineColMatch[1])
      column = Number(lineColMatch[2])
    } else {
      const posMatch = message.match(/position\s+(\d+)/i)
      if (posMatch) {
        const pos = offsetToLineColumn(content, Number(posMatch[1]))
        line = pos.line
        column = pos.column
      }
    }
    return {
      checker: 'json',
      diagnostics: [{ line, column, severity: 'error', source: 'json', message }],
    }
  }
}

/**
 * 解析 `node --check` 报错输出。
 * @param {string} stderr
 */
export function parseNodeCheckError(stderr) {
  const lines = stderr.split(/\r?\n/)
  let line = 1
  let message = ''
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const locMatch = trimmed.match(/:(\d+)$/)
    if (locMatch && line === 1) {
      line = Number(locMatch[1])
      continue
    }
    if (/^(SyntaxError|ReferenceError|Error):/.test(trimmed)) {
      message = trimmed
      break
    }
  }
  if (!message) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean)
    message = nonEmpty.slice(0, 3).join(' | ') || 'JavaScript syntax error'
  }
  return [{ line, column: 1, severity: 'error', source: 'node --check', message }]
}

/**
 * Node 语法快检（`node --check`）。
 * @param {string} filePath
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} options
 */
async function checkJavaScript(filePath, options) {
  const res = await runCheckCommand(process.execPath, ['--check', filePath], options)
  if (res.ok || res.timedOut || res.notFound) return { checker: 'node --check', diagnostics: [] }
  const output = (res.stderr || res.stdout).trim()
  if (!output) return { checker: 'node --check', diagnostics: [] }
  return { checker: 'node --check', diagnostics: parseNodeCheckError(output) }
}

/**
 * 无副作用的 Python 语法检查片段：只编译、不写 `__pycache__`。
 * `python -m py_compile` 会在源文件旁生成 .pyc（即使带 -B 也会），
 * 自动诊断不应改动用户工作区。`compile(bytes, ...)` 同时遵循 PEP 263 编码声明。
 */
const PY_COMPILE_CHECK = "import sys; compile(open(sys.argv[1], 'rb').read(), sys.argv[1], 'exec')"

/**
 * 解析 Python `compile()` / `py_compile` 的 SyntaxError 输出。
 * @param {string} stderr
 */
export function parsePyCompileError(stderr) {
  const lines = stderr.split(/\r?\n/)
  let line = 1
  let message = ''
  for (const raw of lines) {
    const locMatch = raw.match(/line\s+(\d+)/i)
    if (locMatch) line = Number(locMatch[1])
    const errMatch = raw.trim().match(/^((?:SyntaxError|IndentationError|TabError|ValueError):.*)$/)
    if (errMatch) message = errMatch[1]
  }
  if (!message) {
    const nonEmpty = lines.map((l) => l.trim()).filter(Boolean)
    message = nonEmpty.slice(-2).join(' | ') || 'Python syntax error'
  }
  return [{ line, column: 1, severity: 'error', source: 'py_compile', message }]
}

/**
 * Python 快检：优先项目内/全局 ruff（只报语法/E9/F 类错误），否则回退 python -m py_compile。
 * @param {string} filePath
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} options
 */
async function checkPython(filePath, options) {
  const dir = path.dirname(filePath)
  const localRuff = await findLocalBinary(dir, 'ruff', 'python')
  const ruffCmd = localRuff ?? 'ruff'
  const ruffRes = await runCheckCommand(
    ruffCmd,
    ['check', '--output-format', 'json', '--select', 'E9,F', filePath],
    options
  )
  if (!ruffRes.notFound && !ruffRes.timedOut) {
    const text = ruffRes.stdout.trim()
    if (text.startsWith('[')) {
      try {
        const items = JSON.parse(text)
        const diagnostics = items.slice(0, MAX_DIAGNOSTICS).map((item) => ({
          line: Number(item?.location?.row ?? 1),
          column: Number(item?.location?.column ?? 1),
          severity: 'error',
          code: item?.code ? String(item.code) : undefined,
          source: 'ruff',
          message: String(item?.message ?? 'Ruff check error'),
        }))
        return { checker: 'ruff', diagnostics }
      } catch {
        // 解析失败时降级到 py_compile
      }
    }
    if (ruffRes.ok) return { checker: 'ruff', diagnostics: [] }
  }

  const localPy = await findLocalBinary(dir, 'python', 'python')
  const pyCandidates = localPy
    ? [localPy]
    : (process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])

  for (const pyCmd of pyCandidates) {
    const pyArgs = pyCmd === 'py' ? ['-3', '-c', PY_COMPILE_CHECK, filePath] : ['-c', PY_COMPILE_CHECK, filePath]
    const pyRes = await runCheckCommand(pyCmd, pyArgs, options)
    if (pyRes.notFound) continue
    if (pyRes.ok || pyRes.timedOut) return { checker: 'py_compile', diagnostics: [] }
    const output = (pyRes.stderr || pyRes.stdout).trim()
    if (!output) return { checker: 'py_compile', diagnostics: [] }
    return { checker: 'py_compile', diagnostics: parsePyCompileError(output) }
  }

  return { checker: 'none', diagnostics: [] }
}

/**
 * 解析 tsc `--pretty false` 输出，并只保留属于目标文件的诊断。
 * @param {string} output
 * @param {string} rootDir
 * @param {string} targetFile
 */
export function parseTscDiagnostics(output, rootDir, targetFile) {
  const normalizedTarget = path.resolve(targetFile).toLowerCase()
  const diagnostics = []
  const pattern = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/
  for (const raw of output.split(/\r?\n/)) {
    const match = raw.match(pattern)
    if (!match) continue
    const [, rawPath, lineStr, colStr, severity, code, message] = match
    const resolved = path.resolve(rootDir, rawPath).toLowerCase()
    if (resolved !== normalizedTarget) continue
    diagnostics.push({
      line: Number(lineStr),
      column: Number(colStr),
      severity: severity === 'warning' ? 'warning' : 'error',
      code,
      source: 'tsc',
      message: message.trim(),
    })
    if (diagnostics.length >= MAX_DIAGNOSTICS) break
  }
  return diagnostics
}

/**
 * TypeScript 无 LSP 回退快检：仅当项目本地存在 node_modules/.bin/tsc 且有 tsconfig.json 时运行，
 * 严格限时并仅过滤当前修改文件的报错。
 * @param {string} filePath
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} options
 */
async function checkTypeScript(filePath, options) {
  const rootDir = await findNearestRoot(filePath, ['tsconfig.json'])
  if (!rootDir) return { checker: 'none', diagnostics: [] }
  const tscBin = await findLocalBinary(path.dirname(filePath), 'tsc', 'node')
  if (!tscBin) return { checker: 'none', diagnostics: [] }
  const res = await runCheckCommand(
    tscBin,
    ['--noEmit', '--pretty', 'false', '-p', path.join(rootDir, 'tsconfig.json')],
    { cwd: rootDir, timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal: options.signal }
  )
  if (res.ok || res.timedOut || res.notFound) return { checker: 'tsc', diagnostics: [] }
  const output = `${res.stdout}\n${res.stderr}`
  return { checker: 'tsc', diagnostics: parseTscDiagnostics(output, rootDir, filePath) }
}

/**
 * 对单个已修改文件执行快速静态检查。
 * @param {string} filePath - 绝对路径
 * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ checker: string, diagnostics: Array<{ line: number, column: number, severity: string, code?: string, source?: string, message: string }> }>}
 */
export async function runFastDiagnostics(filePath, options = {}) {
  const resolved = path.resolve(filePath)
  if (!(await exists(resolved))) return { checker: 'none', diagnostics: [] }
  const ext = path.extname(resolved).toLowerCase()
  if (JSON_EXTS.has(ext)) {
    // JSONC files (tsconfig/jsconfig/VS Code settings) legitimately contain comments and trailing
    // commas; validating them as strict JSON would report a false error after every edit.
    if (isJsoncFile(resolved)) return { checker: 'json', diagnostics: [] }
    return checkJson(resolved)
  }
  if (JS_EXTS.has(ext)) return checkJavaScript(resolved, options)
  if (PY_EXTS.has(ext)) return checkPython(resolved, options)
  if (TS_EXTS.has(ext)) return checkTypeScript(resolved, options)
  return { checker: 'none', diagnostics: [] }
}
