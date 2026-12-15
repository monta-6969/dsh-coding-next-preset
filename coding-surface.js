/**
 * coding-next 的呈现收敛层。
 *
 * 只做两件事，不新增任何能力：
 *   1. 用同名的空 section 遮蔽全局注入的、与编码任务无关的说明；
 *   2. 在 preset 作用域按白名单动态 deny 所有不属于本编码预设的全局工具
 *      （包括宿主全局工具、第三方插件全局工具以及动态接入的 MCP 工具）。
 *
 * 为什么不用 `tools.restrict({ allow: [...] })`：
 *   在 `@deepseek-ai/dsh-tools` 的 `visible(agent)` 实现中，agent 是 preset 的
 *   子作用域，preset 层自己注册的工具对 agent 属于 `inherited`，会经过
 *   `presetLayer.admits(name)`；若 preset 层设 `allow: []`，会把 preset 自己挂
 *   的编码工具一并拦截。而 deny 只点名非白名单工具，不会误伤本 preset 的工具。
 *
 * 为什么用不带参数的 `ctx.tools.getAll()` 读全局工具：
 *   0.2.3-alpha.2（tool-registry-roots）删除了 `tools.definitions()`，工具面改由
 *   「根工具注册表」回答。不传 viewing scope 时 `ctx.tools.getAll()` 选中未绑定
 *   作用域的那个根（交付组合里是全局的 `tool-registry-native`），列出的是全局层
 *   注册的工具——正好是原来 `definitions()` 的那份名单；preset 自己的工具注册在
 *   preset 作用域，不在其中，也不需要 deny。有的组合不挂全局根（`getAll()` 抛
 *   `TOOL_REGISTRY_UNAVAILABLE`），此时退回本文件的静态名单。
 *
 * 监听 `tools/change`（及 `agent/created` / `turn/start` 兜底）可及时拦截晚注册的
 * 全局工具与 MCP 工具。另外注册一个 `tools.guard` 兜底：即使某个动态工具既没被
 * 动态名单也没被静态名单覆盖，它的调用也会在执行前被拒，而不是真的跑起来。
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

/**
 * 读不到全局根注册表时的兜底名单：宿主交付的非编码工具名。
 * 只用来在异常组合里仍把常见的全局工具挡在 SDK 之外；正常路径读的是真实列表。
 */
export const FALLBACK_GLOBAL_TOOLS = [
  'ask_user_question',
  'create_goal',
  'enter_worktree',
  'exit_plan_mode',
  'get_goal',
  'list_agents',
  'list_subagent_models',
  'present',
  'schedule_create',
  'schedule_edit',
  'schedule_list',
  'schedule_view',
  'send_message',
  'skill',
  'subagent',
  'subagent_fork',
  'team_task_create',
  'team_task_get',
  'team_task_list',
  'team_task_update',
  'todo_write',
  'update_goal',
  'wait_agent',
  'web_fetch',
  'web_search',
  'workflow'
]

/** PTC 程序入口名：`tools.restrict()` 明确拒绝点名它。 */
const RUN_CODE_NAME = 'run_code'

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
 * 全局层当前注册的工具名清单；读不到时返回 undefined。
 *
 * `ctx.tools.getAll()` 不带 scope 时读的是未绑定作用域的根注册表（交付组合里是
 * 全局 `tool-registry-native`），因此这里拿到的是全局工具，而不是本 preset 的。
 * @param ctx - preset 作用域上下文（scoped）
 * @returns 工具名数组，或 undefined 表示这份组合没有可读的全局根注册表
 */
function globalToolNames(ctx) {
  let entries
  try {
    entries = ctx.tools.getAll()
  } catch (error) {
    ctx.logger?.warn?.(`coding-next: global tool registry unavailable, using the static list: ${brief(error)}`)
    return undefined
  }
  if (!Array.isArray(entries)) return undefined
  const names = []
  for (const entry of entries) {
    const name = entry?.name
    if (typeof name === 'string' && name.length > 0) names.push(name)
  }
  return names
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
  const tools = ctx.tools
  if (typeof tools?.restrict !== 'function' || typeof tools?.getAll !== 'function') return

  const applied = new Set()
  let sweeping = false
  let restrictFailed = false

  const sweep = () => {
    if (sweeping) return
    const names = globalToolNames(ctx) ?? FALLBACK_GLOBAL_TOOLS

    const deny = []
    for (const name of names) {
      if (name === RUN_CODE_NAME || ALLOWED_TOOLS.has(name) || applied.has(name)) continue
      deny.push(name)
    }
    if (deny.length === 0) return

    sweeping = true
    try {
      // 每一次 restrict 都在本插件作用域上追加一层 filter；只对“新出现”的名字追加，
      // 这样 deny 集合单调增长，撤销任何一层都不会让已拦截的工具重新可见。
      tools.restrict({ deny })
      for (const toolName of deny) applied.add(toolName)
    } catch (error) {
      if (!restrictFailed) {
        restrictFailed = true
        ctx.logger?.error?.(`coding-next: tools.restrict failed: ${brief(error)}`)
      }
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

  // ── 兜底守卫：名单之外的名字不允许执行 ─────────────────────────────────────
  // 动态名单来自全局根注册表，静态名单只覆盖宿主交付的工具；两者都可能漏掉某个
  // 晚接入的第三方/MCP 工具。guard 是最后一道闸：不属于本模式白名单的调用在执行
  // 前就被拒，模型的 SDK 里即使列着它也不会真的跑起来。
  if (typeof tools.guard === 'function') {
    try {
      ctx.effect(
        () => tools.guard((exec) => {
          const toolName = exec?.name
          if (typeof toolName !== 'string' || ALLOWED_TOOLS.has(toolName)) return undefined
          return `"${toolName}" is not available in the native-next coding preset.`
        }),
        'coding-next: tool guard'
      )
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: tools.guard not mounted: ${brief(error)}`)
    }
  }
}
