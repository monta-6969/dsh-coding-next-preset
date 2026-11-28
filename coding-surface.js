/**
 * coding-next 的呈现收敛层。
 *
 * 只做两件事，不新增任何能力：
 *   1. 用同名的空 section 遮蔽全局注入的、与编码任务无关的说明
 *      （同一层内重名会抛错，所以这里只能遮蔽 *全局* 注册的 section）；
 *   2. 在 preset 作用域里 deny 掉宿主塞进来的、本模式不提供的工具
 *      （`working_directory`、子代理、workflow、skill、todo、present、
 *      插件管理、定时任务、MCP 资源等）。
 *
 * 为什么 restrict 可以在 preset 作用域调用：`tools.restrict()` 只过滤
 * 「本作用域继承来的」工具（全局层 + 祖先层），preset 层自己注册的工具
 * （本包挂的 tool-fs / tool-fs-search / tool-pwsh / tool-jobs …）不在其中；
 * preset 层的限制对它的每个 agent 都生效，不必等 agent 创建。写进 deny 的
 * 名字若此刻还不存在，restrict 会抛 unknown global tool——所以这里按报错里
 * 点名的未知名字逐个剔除再重试，并在 agent/created 与 turn/start 时再扫一遍。
 *
 * 时机（2026-11-01 实测）：preset 作用域收得到 `session/event`，而
 * `turn/start` 在第一次 assembly 之前、agent scope 绑定之后。所以这里同步调用
 * restrict，不再开子 fiber 异步装：之前用 agent.ctx.plugin 异步装，第 1 轮工具表
 * 已经快照完，要收的工具第 1 轮可见、第 2 轮才消失（session-f58d11b0 实证）。
 *
 * 刻意不做的事：不改宿主、不注册工具、不遮蔽已经挂载的原生工具说明。
 */

export const name = 'coding-next-surface'

/** 这两个服务在管线上必须已经存在，否则挂载无意义。 */
export const inject = ['tools', 'systemPrompt']

/**
 * 全局 section 的遮蔽表。order 必须和原注册一致，否则排序会漂移；
 * 文本为空字符串时 renderPrompt 会把它整段丢掉。
 *
 * 宿主段的 order 走 `systemPrompt.getSectionOrder(key)` 现取，不再抄字面数字：
 * 宿主调序时这里跟着动，不会静默错位。取不到时退回 fallback（旧值），并把这件事
 * 交给下面的告警。
 *
 * - harness:identity                 「You are an AI agent powered by DeepSeek Harness.」
 *   persona 由 prompts 行提供并排在第一段，这段英文身份行就重复了，遮蔽掉。
 * - deployment:persona-prefix        `system-prompt` 行的 personaPrefix：
 *   「You are a coding agent powered by the {{model}} model.」。本模式不挂
 *   dsh-persona 行，于是这条部署级前缀会落在 persona 与编码偏好之间，把两段中文切断。
 * - ui:deliverable-file-references     present 工具的使用指导（9000），本模式没有 present。
 * - harness:source                    「这个 checkout 只用来检查 DSH 本身」。
 * - app:web-surface                   「Vite / pnpm dev:web / 别另起服务器」。
 */
const SHADOWED = [
  { name: 'harness:identity', key: 'HARNESS_IDENTITY', fallback: -1000 },
  { name: 'deployment:persona-prefix', key: 'DEPLOYMENT_PERSONA_PREFIX', fallback: 0 },
  { name: 'ui:deliverable-file-references', key: 'DELIVERABLE_FILE_REFERENCES', fallback: 9000 },
  { name: 'harness:source', key: 'HARNESS_SOURCE', fallback: 10000 },
  { name: 'app:web-surface', key: 'WEB_SURFACE', fallback: 10100 }
]

/**
 * 本模式没有挂载的原生工具段：本模式不联网、不带 workflow、没有子代理。
 * 不遮 tool:read / write / edit / glob / grep / pwsh：这些就是本模式挂的原生工具，
 * 它们自己的说明是权威说明。
 */
const TOOL_SHADOWS = [
  ['tool:web_search', 'TOOL_WEB_SEARCH'],
  ['tool:web_fetch', 'TOOL_WEB_FETCH'],
  ['tool:workflow', 'TOOL_WORKFLOW'],
  ['tool:subagent', 'TOOL_SUBAGENT']
]

/**
 * 本模式不提供的工具。REQUIRED 缺了说明宿主改名（该报错）；
 * 其余缺了只是那个插件没装，静默跳过。
 *
 * 不要列本 preset 自己挂的名字（read / write / edit / glob / grep / pwsh /
 * read_image / job_* / goal_*）：restrict 只认继承来的全局工具，
 * 作用域内注册的名字会被当成 unknown 抛错。
 */
const REQUIRED_DENY = ['working_directory']
const BASE_DENY = [
  // 桌面宿主才有这一行（其它 profile 里它按配置 disabled），所以只当可选。
  'load_workspace_dependencies',
  'skill', 'workflow', 'todo_write', 'present', 'plugin_manager',
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'cordis_inspect_list', 'cordis_inspect_query',
  'pwsh7_install', 'pwsh7_status',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
  'acp_status', 'acp_cache', 'decompress', 'search_context'
]
/** 本模式没有的交互与协作面：不问用户、不联网、不派子代理。 */
const EXTRA_DENY = [
  'ask_user_question', 'web_fetch', 'web_search',
  'subagent', 'subagent_fork', 'interrupt_agent', 'list_agents',
  'send_message', 'wait_agent'
]

const brief = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/** 从 restrict 的报错里取出它不认识的名字。 */
const unknownNames = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  if (!text.includes('names unknown global tool')) return []
  return [...text.split(';')[0].matchAll(/"([^"]+)"/g)].map((match) => match[1])
}

/** 宿主段取当前 order；没有 key 或宿主换了名字时退回字面值，并留下证据。 */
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

  const shadow = (name, key) => {
    try {
      const order = ctx.systemPrompt.getSectionOrder(key)
      if (typeof order !== 'number') {
        ctx.logger?.warn?.(`coding-next: no section order for ${key}, skip shadow ${name}`)
        return
      }
      ctx.effect(
        () => ctx.systemPrompt.section({ name, order, text: '', interpolate: false }),
        `coding-next: shadow ${name}`
      )
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: cannot shadow ${name}: ${brief(error)}`)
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

  // 只遮本模式没有挂载的原生工具段。
  // 冲突（同层已有同名 section）只告警，不让整个呈现层失败。
  for (const [name, key] of TOOL_SHADOWS) shadow(name, key)

  // ── 工具面收敛 ────────────────────────────────────────────────────────────
  const optionalDeny = [...BASE_DENY, ...EXTRA_DENY]
  const applied = new Set()
  const missing = new Set()
  let reported = false
  let noted = false

  const sweep = () => {
    const tools = ctx.tools
    if (typeof tools?.restrict !== 'function') return
    const wanted = [...REQUIRED_DENY, ...optionalDeny].filter((tool) => !applied.has(tool))
    let deny = wanted
    for (let round = 0; round < 2 && deny.length > 0; round += 1) {
      try {
        tools.restrict({ deny })
        for (const tool of deny) {
          applied.add(tool)
          missing.delete(tool)
        }
        deny = []
      } catch (error) {
        const unknown = unknownNames(error)
        if (unknown.length === 0) {
          ctx.logger?.error?.(`coding-next: tools.restrict failed: ${brief(error)}`)
          return
        }
        for (const tool of unknown) if (wanted.includes(tool)) missing.add(tool)
        deny = deny.filter((tool) => !unknown.includes(tool))
      }
    }
    if (!reported) {
      const absent = REQUIRED_DENY.filter((tool) => missing.has(tool))
      if (absent.length > 0) {
        reported = true
        ctx.logger?.error?.(`coding-next: required tool not available: ${absent.join(', ')}`)
      }
    }
    if (!noted && applied.size > 0) {
      const absent = [...missing].filter((tool) => !REQUIRED_DENY.includes(tool))
      if (absent.length > 0) {
        noted = true
        ctx.logger?.info?.(`coding-next: optional deny not present (plugin absent?): ${absent.join(', ')}`)
      }
    }
  }

  sweep()
  ctx.on('agent/created', () => sweep())
  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/start') return
    sweep()
  })
}
