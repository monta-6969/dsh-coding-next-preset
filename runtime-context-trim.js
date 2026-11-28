/**
 * coding-next 的运行时上下文裁剪：快照里只留「工作目录」。
 *
 * 裁掉四行（都是宿主/部署自己介绍自己，或描述平台约束的说明）：
 *   - sandbox:policy     文件策略（能不能写）
 *   - approval:policy    审批策略（审批会不会被自动拒绝）
 *   - harness:source     本安装的 checkout 在哪（只有开发 DSH 本身时有用）
 *   - app:web-surface    本 GUI 的地址（本地桌面用时是噪声）
 * 保留：
 *   - working-directory:current（required，模型必须知道在哪干活）。
 *
 * 裁掉 sandbox/approval 的代价要说清楚：模型不再事先知道「本会话可写、审批会被
 * 自动拒绝」，只能从工具返回的拒绝/升级提示里得知；这是用户明确选择的取舍。
 *
 * 做法：在 preset 作用域注册同名空文本 context。`systemPrompt` 的 scoped 注册
 * 按名字遮蔽祖先层（与 section 同一套 layers.merge），空文本在渲染时被过滤，
 * 于是模型看不到这些行，也不必改宿主、不必全局关掉对应插件。
 *
 * 注意：context 与 section 是两张表。同名的两段 section（harness:source /
 * app:web-surface）已由 coding-surface.js 的 SHADOWED 表用空文本遮蔽。
 */

export const name = 'coding-next-runtime-context'

/** 只依赖提示词服务。 */
export const inject = ['systemPrompt']

/** 被裁掉的行；order 取宿主当前值，取不到时退回宿主 0.2.x 的字面值。 */
const TRIMMED = [
  { key: 'SANDBOX_POLICY', name: 'sandbox:policy', fallback: 110 },
  { key: 'APPROVAL_POLICY', name: 'approval:policy', fallback: 115 },
  { key: 'HARNESS_SOURCE', name: 'harness:source', fallback: 200 },
  { key: 'WEB_SURFACE', name: 'app:web-surface', fallback: 210 }
]

/**
 * @param ctx - preset 作用域上下文（scoped）
 */
export function apply(ctx) {
  for (const entry of TRIMMED) {
    let order = entry.fallback
    try {
      const current = ctx.systemPrompt.getContextOrder(entry.key)
      if (typeof current === 'number') order = current
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: no context order for ${entry.key}: ${error instanceof Error ? error.message : String(error)}`)
    }
    ctx.effect(
      () => ctx.systemPrompt.context({ name: entry.name, order, text: '', interpolate: false }),
      `coding-next: trim ${entry.name}`
    )
  }
}
