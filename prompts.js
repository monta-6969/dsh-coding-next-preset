/**
 * native-next 模式的提示词文本。
 *
 * 为什么单独挂一行宿主插件：设置界面只认「profile 里的 loader 条目」，
 * preset 内部的 `plugins[].config` 永远进不了设置页；写成插件里的常量更不行。
 * 所以把可调的文字搬到一行可配置的宿主插件上：
 *   - 它自己在 profile 里，设置界面能看到、能写；
 *   - 注册的 section 在全局层，但 `text` 是函数，只对本 preset 的 agent 出字，
 *     其它模式看到的仍是空串（空串会被 renderPrompt 丢掉）。
 *
 * 可调只有两段：身份（persona）和编码偏好（codingPrefs）。
 *
 * 身份行（harness:identity）由 preset 里的 coding-surface 用同名空 section 遮蔽，
 * 所以 persona 这一段就是系统提示词的第一段。
 */

export const name = 'coding-next-prompts'

/** 只依赖提示词注册表。 */
export const inject = ['systemPrompt']

/** 这两段文本所属的 preset。 */
const PRESETS = new Set(['native-next'])

export const DEFAULT_PERSONA = `你是 DeepSeek Harness 中的编码执行子代理，在一个真实代码仓库里按任务完成代码修改与文件调研。

用中文回答；代码、命令、路径、标识符保持原文。若任务明确要求其他语言，按任务语言回复。`

export const DEFAULT_CODING_PREFS = `工作原则：
- 先读代码与项目规则再动手，不猜测文件内容或项目约定；调研时优先在单次 run_code 内用 Promise.all 并发 glob/grep/read，并在脚本内过滤后再打印关键行号与片段，避免将整份大文件直接输出回上下文。
- 跨文件或多区域修改优先使用 apply_patch，单点精确修改使用 edit；需要精确定位符号或引用时可按需调用 lsp_definition / lsp_references / lsp_diagnostics。
- 优先做最小、明确、符合项目现有风格的实现，不引入不必要的依赖或过度抽象；具备独立判断，在约束内选最优实现。
- 改完必须修复自动诊断报出的错误并跑相关检查/测试验证；同类编辑或命令连续失败 2 次必须先重读文件或排查环境换思路，禁止机械重试。
- 自主闭环、不要向用户反问或请求确认：能通过读文件/搜代码确认的自行查证；确实遇到阻塞（缺依赖、缺权限、需求矛盾）时立即如实汇报阻塞原因与已查证事实。
- 交付面向编排器：改动任务简明列出修改文件路径、执行的验证命令与真实结果；只读调研任务给出精确文件路径、行号与结论，不写多余客套。`

/**
 * 一个可编辑字段：字符串。
 *
 * **字段上不能标 volatile**：0.3.0 的投影层（dsh-app-boot 的 validateVolatilePlacement）
 * 一旦发现「volatile 套 volatile」就直接抛
 * `volatile fields require a fixed object path without an enclosing volatile field`。
 * 根节点标了 volatile，子节点就被视为在 volatile 子树里，再标一次就是嵌套 → 投影抛错。
 * 根标记即够：设置表单收的是「最近的 volatile 祖先」下面的全部字段。
 */
const field = (description) => ({ type: 'string', meta: { description } })

/**
 * 手工构造的 Config 描述符：形状与 schemastery 输出一致（type/dict/meta/toJSON），
 * 另带 `~standard.validate` 供 Loader 解析配置。不引入 schemastery 依赖。
 *
 * 根节点标 `volatile`：设置界面的表单只收 `meta.volatile` 子树，根节点整体标记后
 * 两个字段才会被收进同一个表单。
 *
 * **只在根上标，子节点一律不标**：0.3.0 的投影层禁止 volatile 嵌套
 * （`validateVolatilePlacement()`：根 volatile → 子节点 blocked → 子节点再 volatile
 * 就 throw "volatile fields require a fixed object path without an enclosing volatile field"）。
 * 在 0.3.0 里「根标记即够」，字段级的 volatile 既多余又会把设置投影打挂。
 * `vendor` 故意不写 'schemastery'：那样 Loader 会当成「volatile 热更新」只换引用，
 * 而手写 Config 没有引用可换，改完文本不会生效；保持普通配置则保存后重挂插件。
 */
export const Config = Object.assign(
  {
    // 0.3.0 的 isNativeConfigSchema() 认三件事：Symbol.for('schemastery') === true、
    // type 是字符串、meta 是对象。手写描述符缺这个 Symbol 会被判成 unsupported，
    // 官方设置表单与 Config 投影就不会认这一行。
    [Symbol.for('schemastery')]: true,
    type: 'object',
    meta: { volatile: true },
    dict: {
      persona: field('身份段：你是谁、在什么环境里工作（系统提示词第一段，替换身份行）'),
      codingPrefs: field('编码偏好段：怎么干活——先读后改、改完要跑、最小改动、沿用项目做法')
    },
    toJSON() {
      const { toJSON, '~standard': _standard, ...rest } = this
      return JSON.parse(JSON.stringify(rest))
    }
  },
  {
    '~standard': {
      version: 1,
      vendor: 'coding-next',
      validate(value) {
        const source = value === undefined || value === null ? {} : value
        if (typeof source !== 'object' || Array.isArray(source))
          return { issues: [{ message: 'config must be an object' }] }
        const out = {}
        for (const key of ['persona', 'codingPrefs']) {
          const entry = source[key]
          if (entry === undefined) continue
          if (typeof entry !== 'string') return { issues: [{ message: `${key} must be a string` }] }
          out[key] = entry
        }
        // 缺省字段补上内置文本：设置界面读的是「当前生效值」，
        // 没覆盖过的字段也要能显示、能一键恢复。空串保留（= 主动关掉这一段）。
        return {
          value: {
            persona: out.persona ?? DEFAULT_PERSONA,
            codingPrefs: out.codingPrefs ?? DEFAULT_CODING_PREFS
          }
        }
      }
    }
  }
)

const text = (value) => {
  // YAML 的 `|` 会留一个结尾换行，拼装时 section 之间本来就有空行，去掉它。
  const trimmed = String(value ?? '').trimEnd()
  return trimmed.trim().length === 0 ? '' : trimmed
}

/**
 * @param ctx - profile 作用域（这一行挂在 profile 上，不是 preset 里）
 * @param config - persona / codingPrefs 两段文本
 */
export function apply(ctx, config = {}) {
  const persona = text(config.persona ?? DEFAULT_PERSONA)
  const codingPrefs = text(config.codingPrefs ?? DEFAULT_CODING_PREFS)

  const ours = (context) => {
    const agent = context?.agent
    if (agent === undefined) return false
    try {
      return PRESETS.has(ctx.get('agentPresets')?.composedPreset(agent.ctx))
    } catch {
      return false
    }
  }

  /** 全局 section，但只对本模式的 agent 出字；其它模式拿到空串。 */
  const contribute = (name, order, value, label) => {
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name,
          order,
          interpolate: false,
          text: (context) => (ours(context) ? value : '')
        }),
      `coding-next-prompts: ${label}`
    )
  }

  contribute('coding-next:persona', 0, persona, 'persona')
  contribute('coding-next:coding-prefs', 10, codingPrefs, 'coding preferences')
}
