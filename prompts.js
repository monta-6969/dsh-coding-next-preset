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
 * 收尾规则是机制性文字，固定在代码里，不进设置界面。
 *
 * 身份行（harness:identity）由 preset 里的 coding-surface 用同名空 section 遮蔽，
 * 所以 persona 这一段就是系统提示词的第一段。
 */

export const name = 'coding-next-prompts'

/** 只依赖提示词注册表。 */
export const inject = ['systemPrompt']

/** 这两段文本所属的 preset。 */
const PRESETS = new Set(['native-next'])

const DEFAULT_PERSONA = `你是 DeepSeek Harness 中的编码 agent，在一个真实仓库里工作。

用中文回答。代码、命令、路径、标识符保持原文。`

const DEFAULT_CODING_PREFS = `你的职责是把user的编码任务做到能用、已验证、可交代：先读代码和项目规则，再动手；改完要跑；优先做最小且明确的修改，沿用项目文档确定的做法，不引入没必要的依赖或抽象。

你具有独立思考能力，积极使用最优实现方法。`

/** 固定文字：结束 goal 的两种情形。 */
const BLOCKED_GUIDANCE =
  '调用 `update_goal` 结束当前 goal 只存在两种情况：彻底完成全部任务（`complete`）；或者遇到严重到无法施工的 p0 问题（`blocked`，此时应当汇报）。'

/** 一个可编辑字段：字符串。根节点整体标了 volatile，设置界面才会收进表单。 */
const field = (description) => ({ type: 'string', meta: { volatile: true, description } })

/**
 * 手工构造的 Config 描述符：形状与 schemastery 输出一致（type/dict/meta/toJSON），
 * 另带 `~standard.validate` 供 Loader 解析配置。不引入 schemastery 依赖。
 *
 * 根节点标 `volatile`：设置界面的表单只收 `meta.volatile` 子树，根节点整体标记后
 * 两个字段才会被收进同一个表单（字段级标记在这里不够用 —— 设置服务会用 schemastery
 * 重建子树，子节点必须是真 Schema 实例，而这是手写对象）。
 * `vendor` 故意不写 'schemastery'：那样 Loader 会当成「volatile 热更新」只换引用，
 * 而手写 Config 没有引用可换，改完文本不会生效；保持普通配置则保存后重挂插件。
 */
export const Config = Object.assign(
  {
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
  contribute('coding-next:blocked-guidance', 2450, BLOCKED_GUIDANCE, 'blocked guidance')
}
