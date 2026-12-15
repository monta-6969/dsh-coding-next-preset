/**
 * 设置行 namespace 解析（0.3.0）。
 *
 * `settings.describe()` 里的 `ns` 是 Loader 条目的 `entry.options.id`，而条目
 * **实际可寻址的 id** 未必等于插件自己写在 profile 里的那个裸 id：
 *   - profile 顶层条目：`options.id === 'coding-next-prompts'`，两者一致；
 *   - 由 include/bundle 引入的条目：live id 会带分组前缀
 *     （运行时 `cordis_inspect` 里能看到 `id: "include:coding-next-prompts"`
 *     与 `patchId: "coding-next-prompts"` 并存）。
 *
 * 所以读写设置时不能假设裸 id 一定命中，也不能假设前缀一定是 `include:`。
 * 这里统一按「先精确、再 include: 前缀、最后任意 `:<裸 id>` 后缀」的顺序定位，
 * 找不到才退回裸 id（由调用方给出可读的报错）。
 *
 * 两个包（coding-next / normal-moxe）各自持有一份等价实现：它们是独立发布的
 * npm 包，不能互相 import。
 */

/** include 引入条目时 live id 的分组前缀（0.3.0 loader 的写法）。 */
export const INCLUDE_PREFIX = 'include:'

/**
 * 读取 `settings.describe()` 的行数组；服务缺失/未就绪/返回非数组时 undefined。
 * @param {unknown} settings - settings 服务（可缺省）
 * @returns {readonly unknown[] | undefined}
 */
function rowsOf(settings) {
  if (settings === undefined || settings === null || typeof settings.describe !== 'function') return undefined
  const rows = settings.describe()
  return Array.isArray(rows) ? rows : undefined
}

/**
 * 一个 `ns` 是否指向裸 id 对应的那条设置行。
 * @param {unknown} ns - `describe()` 行上的 ns
 * @param {string} bareId - 插件作者写下的裸条目 id
 * @returns {boolean}
 */
export function matchesSettingsNs(ns, bareId) {
  if (typeof ns !== 'string' || typeof bareId !== 'string' || bareId.length === 0) return false
  if (ns === bareId) return true
  if (ns === `${INCLUDE_PREFIX}${bareId}`) return true
  return ns.endsWith(`:${bareId}`)
}

/**
 * 在 `settings.describe()` 里定位那条设置行。
 *
 * 优先精确匹配（顶层条目），其次 `include:<bareId>`，最后任何 `:<bareId>` 后缀
 * （其它 include 分组写法）。这样「同一个包在顶层和在 bundle/include 里」都能命中，
 * 且顶层行不会被带前缀的同名行抢走。
 * @param {unknown} settings - settings 服务
 * @param {string} bareId - 裸条目 id
 * @returns {{ ns?: string, value?: Record<string, unknown>, revision?: number } | undefined}
 */
export function findSettingsRow(settings, bareId) {
  const rows = rowsOf(settings)
  if (rows === undefined) return undefined
  const exact = rows.find((row) => row !== null && typeof row === 'object' && row.ns === bareId)
  if (exact !== undefined) return exact
  const prefixed = rows.find((row) => row !== null && typeof row === 'object' && row.ns === `${INCLUDE_PREFIX}${bareId}`)
  if (prefixed !== undefined) return prefixed
  return rows.find((row) => row !== null && typeof row === 'object' && matchesSettingsNs(row.ns, bareId))
}

/**
 * 解析出真正可以传给 `settings.update()/replace()` 的 namespace。
 *
 * 找不到行时**不抛错**，退回裸 id：调用方要么已自行判空，要么会把
 * 宿主的 `No configurable plugin entry` 原样报给页面（比在这里抛更可诊断）。
 * @param {unknown} settings - settings 服务
 * @param {string} bareId - 裸条目 id
 * @returns {string}
 */
export function resolveSettingsNs(settings, bareId) {
  const row = findSettingsRow(settings, bareId)
  const ns = row?.ns
  return typeof ns === 'string' && ns.length > 0 ? ns : bareId
}
