/**
 * coding-next 的呈现收敛层。
 *
 * 只做两件事，不新增任何能力：
 *   1. 用同名的空 section 遮蔽全局注入的、与编码任务无关的说明；
 *   2. 在 preset 作用域按白名单动态 deny 所有不属于本编码预设的全局工具
 *      （包括宿主全局工具、第三方插件全局工具以及动态接入的 MCP 工具）。
 *
 * 为什么不用 `tools.restrict({ allow: [] })`：
 *   在 `@deepseek-ai/dsh-tools` 的 `view(agent)` 实现中，agent 是 preset 的子作用域，
 *   preset 层自己注册的工具对 agent 属于 `inherited`，会经过 `presetLayer.admits(name)`；
 *   若 preset 层设 `allow: []`，会把 preset 自己挂的编码工具一并拦截。
 *   而调用 `ctx.tools.definitions()`（不传 scope）会返回全部全局工具，只把其中
 *   不在 `ALLOWED_TOOLS` 里的名字加入 `deny`，既能拦截一切未知全局/MCP 工具，
 *   又绝不会误伤本 preset 注册的编码工具，且不会触发 `unknown global tool` 报错。
 *
 * 监听 `tools/change`（及 `agent/created` / `turn/start` 兜底）可及时拦截晚注册的
 * 全局工具与 MCP 工具，并用 `sweeping` 标志避免 `restrict()` 触发的 `tools/change` 重入。
 */

export const name = 'coding-next-surface'

/** 这两个服务在管线上必须已经存在，否则挂载无意义。 */
export const inject = ['tools', 'systemPrompt']

/**
 * 全局 section 的遮蔽表。order 取宿主当前值，取不到时退回字面值。
 *
 * - harness:identity                 英文默认身份行，由 prompts.js 的 persona 替代。
 * - deployment:persona-prefix        部署级英文前缀，避免插在 persona 与编码偏好之间。
 * - ui:deliverable-file-references   present 工具指南（本模式不挂 present）。
 * - harness:source                   「这个 checkout 只用来检查 DSH 本身」。
 * - app:web-surface                  「Vite / pnpm dev:web / 别另起服务器」。
 */
const SHADOWED = [
  { name: 'harness:identity', key: 'HARNESS_IDENTITY', fallback: -1000 },
  { name: 'deployment:persona-prefix', key: 'DEPLOYMENT_PERSONA_PREFIX', fallback: 0 },
  { name: 'ui:deliverable-file-references', key: 'DELIVERABLE_FILE_REFERENCES', fallback: 9000 },
  { name: 'harness:source', key: 'HARNESS_SOURCE', fallback: 10000 },
  { name: 'app:web-surface', key: 'WEB_SURFACE', fallback: 10100 }
]

/**
 * 本模式未挂载的原生工具说明段（若在全局层存在则遮蔽）。
 * 不遮 tool:read / write / edit / apply_patch / glob / grep / pwsh / bash / jobs：
 * 这些工具由本预设挂载，它们自己的说明是权威说明。
 */
const TOOL_SHADOWS = [
  ['tool:web_search', 'TOOL_WEB_SEARCH'],
  ['tool:web_fetch', 'TOOL_WEB_FETCH'],
  ['tool:goal', 'TOOL_GOAL'],
  ['tool:schedule', 'TOOL_SCHEDULE'],
  ['tool:workflow', 'TOOL_WORKFLOW'],
  ['tool:subagent', 'TOOL_SUBAGENT']
]

/**
 * 本预设允许保留的编码工具白名单（绝不加入 deny，以免在子作用域 agent 继承时被误拦）。
 * `run_code` 是 PTC 保留传输名，同样不能写入 restrict。
 */
export const ALLOWED_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'read_image',
  'apply_patch',
  'glob',
  'grep',
  'lsp_diagnostics',
  'lsp_definition',
  'lsp_references',
  'pwsh',
  'bash',
  'job_list',
  'job_output',
  'job_kill',
  'run_code'
])

const brief = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** 宿主段取当前 order；没有 key 或宿主换了名字时退回字面值，并留下告警。 */
const orderOf = (ctx, section) => {
  if (section.key === undefined) return section.fallback
  try {
    const order = ctx.systemPrompt.getSectionOrder(section.key)
    if (typeof order === 'number') return order
  } catch (error) {
    ctx.logger?.warn?.(`coding-next: no section order for ${section.key}: ${brief(error)}`)
  }
  ctx.logger?.warn?.(`coding-next: section order ${section.key} missing, using ${section.fallback}`)
  return section.fallback
}

/**
 * @param ctx - preset 作用域上下文（scoped）
 */
export function apply(ctx) {
  const shadow = (sectionName, key) => {
    try {
      const order = ctx.systemPrompt.getSectionOrder(key)
      if (typeof order !== 'number') {
        ctx.logger?.warn?.(`coding-next: no section order for ${key}, skip shadow ${sectionName}`)
        return
      }
      ctx.effect(
        () => ctx.systemPrompt.section({ name: sectionName, order, text: '', interpolate: false }),
        `coding-next: shadow ${sectionName}`
      )
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: cannot shadow ${sectionName}: ${brief(error)}`)
    }
  }

  for (const section of SHADOWED) {
    const order = orderOf(ctx, section)
    try {
      ctx.effect(
        () => ctx.systemPrompt.section({ name: section.name, order, text: '', interpolate: false }),
        `coding-next: shadow ${section.name}`
      )
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: cannot shadow ${section.name}: ${brief(error)}`)
    }
  }

  for (const [sectionName, key] of TOOL_SHADOWS) shadow(sectionName, key)

  // ── 工具面收敛：动态拦截所有非白名单全局工具 ───────────────────────────────
  const applied = new Set()
  let sweeping = false

  const sweep = () => {
    if (sweeping) return
    const tools = ctx.tools
    if (typeof tools?.restrict !== 'function' || typeof tools?.definitions !== 'function') return

    let globals
    try {
      // 不传 scope = 读取全局层可见工具列表（含 MCP 与第三方全局工具）。
      globals = tools.definitions()
    } catch (error) {
      ctx.logger?.error?.(`coding-next: tools.definitions() failed: ${brief(error)}`)
      return
    }

    const deny = []
    for (const def of globals) {
      const toolName = def?.name
      if (typeof toolName !== 'string' || toolName.length === 0) continue
      if (ALLOWED_TOOLS.has(toolName) || applied.has(toolName)) continue
      deny.push(toolName)
    }
    if (deny.length === 0) return

    sweeping = true
    try {
      tools.restrict({ deny })
      for (const toolName of deny) applied.add(toolName)
    } catch (error) {
      ctx.logger?.error?.(`coding-next: tools.restrict failed: ${brief(error)}`)
    } finally {
      sweeping = false
    }
  }

  sweep()
  ctx.on('tools/change', () => sweep())
  ctx.on('agent/created', () => sweep())
  ctx.on('session/event', (_session, event) => {
    if (event?.type !== 'turn/start') return
    sweep()
  })
}
