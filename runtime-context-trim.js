/**
 * coding-next 的运行时上下文裁剪：快照里只留 required 上下文（工作目录、子代理身份）。
 *
 * 优先调用 DSH 官方 `ctx.systemPrompt.suppressRuntimeContext()`，直接抑制所有可选
 * 运行时上下文（`sandbox:policy`、`approval:policy`、`harness:source`、`app:web-surface`
 * 以及宿主未来新增的可选上下文），同时自动保留 `required: true` 的核心上下文。
 *
 * 若旧版宿主尚未提供 `suppressRuntimeContext()`，则回退为逐项注册同名空文本 context。
 */

export const name = 'coding-next-runtime-context'

/** 只依赖提示词服务。 */
export const inject = ['systemPrompt']

/** 旧宿主回退表：order 取宿主当前值，取不到时退回宿主 0.2.x 的字面值。 */
const FALLBACK_TRIMMED = [
  { key: 'SANDBOX_POLICY', name: 'sandbox:policy', fallback: 110 },
  { key: 'APPROVAL_POLICY', name: 'approval:policy', fallback: 115 },
  { key: 'HARNESS_SOURCE', name: 'harness:source', fallback: 200 },
  { key: 'WEB_SURFACE', name: 'app:web-surface', fallback: 210 }
]

const brief = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * @param ctx - preset 作用域上下文（scoped）
 */
export function apply(ctx) {
  if (typeof ctx.systemPrompt.suppressRuntimeContext === 'function') {
    ctx.systemPrompt.suppressRuntimeContext()
    return
  }

  for (const entry of FALLBACK_TRIMMED) {
    let order = entry.fallback
    try {
      const current = ctx.systemPrompt.getContextOrder(entry.key)
      if (typeof current === 'number') order = current
    } catch (error) {
      ctx.logger?.warn?.(`coding-next: no context order for ${entry.key}: ${brief(error)}`)
    }
    ctx.effect(
      () => ctx.systemPrompt.context({ name: entry.name, order, text: '', interpolate: false }),
      `coding-next: trim ${entry.name}`
    )
  }
}
