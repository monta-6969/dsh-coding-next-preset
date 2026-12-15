/**
 * Host half of this package's settings page (browser half: `client.js`).
 *
 * The page edits the two prompt texts that `prompts.js` registers as the
 * `coding-next-prompts` config row. It reaches them over three same-origin routes
 * on the app's own web server instead of the generated settings RPC, because that
 * RPC's client
 * mirror is read once per page load and a namespace contributed by a plugin
 * installed while the window is open never appears in it.
 *
 * Every route is guarded to loopback requests from the app's own origin, and
 * every failure comes back as `{ ok: false, message }` so the page can print
 * the real reason instead of guessing.
 *
 * 0.2.3-alpha.2 起 WebServer 路由默认要求认证（`webserver/authorize` 由
 * `connection` 服务给出结论），宿主自己的准入在路由 handler 之前执行，所以这里
 * 不再调用已被移除的 `connection.requestRejection()`；本文件的环回 + 同源检查
 * 只作为第二道栅栏保留。
 */
import { findSettingsRow, resolveSettingsNs } from './settings-ns.js'

export const name = 'coding-next-settings'

/**
 * 裸 Loader 条目 id（prompts.js 那一行，写在 profile 里的样子）。
 *
 * 0.3.0 的 settings.describe()/update()/replace() 按 entry.options.id 定位条目，
 * 而 include/bundle 引入的条目 live id 带分组前缀（运行时可见
 * id: "include:coding-next-prompts" 与 patchId: "coding-next-prompts" 并存），
 * 所以这个常量只当「裸 id」用：真正的 ns 一律先经 settings-ns.js 解析。
 */
const NAMESPACE = 'coding-next-prompts'
/** Route prefix. */
const PREFIX = '/api/coding-next'
/** Largest accepted request body: two long prompt texts. */
const MAX_BODY_BYTES = 256 * 1024
/** Fields the page may write. */
const FIELDS = ['persona', 'codingPrefs']

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost'])

/** @param {string} authority - Host header value. @returns {string | undefined} */
function hostnameOf(authority) {
  const value = authority.trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end === -1 ? undefined : value.slice(1, end)
  }
  const colon = value.indexOf(':')
  return (colon === -1 ? value : value.slice(0, colon)).toLowerCase()
}

/**
 * Whether the request comes from this app's own page on loopback.
 * @param {import('node:http').IncomingMessage} request
 * @returns {boolean}
 */
function isTrusted(request) {
  if (!LOOPBACK_HOSTS.has(String(request.socket?.remoteAddress))) return false
  const host = request.headers.host
  if (typeof host !== 'string' || !LOOPBACK_HOSTS.has(String(hostnameOf(host)))) return false
  const origin = request.headers.origin
  if (typeof origin === 'string' && origin.length > 0) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  return true
}

function writeJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer'
  })
  response.end(JSON.stringify(body))
}

async function readBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) return undefined
    chunks.push(Buffer.from(chunk))
  }
  if (size === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/**
 * Project one settings descriptor into the page's small payload.
 * @param {{ value?: Record<string, unknown>, revision?: number }} row
 */
function sectionOf(row) {
  const value = {}
  for (const field of FIELDS) {
    const text = row?.value?.[field]
    value[field] = typeof text === 'string' ? text : ''
  }
  return { value, revision: row?.revision }
}

export function apply(ctx) {
  ctx.inject(['settings', 'webServer'], (scoped) => {
    const settings = scoped.settings
    const webServer = scoped.webServer
    if (settings === undefined || webServer === undefined) return

    try {
      // 行定位统一走解析器：顶层条目 / include: 前缀 / 其它分组前缀都能命中。
      const describe = () => findSettingsRow(settings, NAMESPACE)
      const namespace = () => resolveSettingsNs(settings, NAMESPACE)

      const handlers = {
        async read() {
          const row = describe()
          if (row === undefined) return { ok: false, message: `Host 没有提供 ${NAMESPACE} 这一项配置（插件未加载或配置无效）。` }
          return { ok: true, ...sectionOf(row) }
        },
        async save(body) {
          const input = body?.section
          if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, message: '请求体缺少 section。' }
          const patch = {}
          for (const field of FIELDS) {
            const text = input[field]
            if (text === undefined) continue
            if (typeof text !== 'string') return { ok: false, message: `${field} 必须是字符串。` }
            patch[field] = text
          }
          if (Object.keys(patch).length === 0) return { ok: true, ...sectionOf(describe()) }
          await settings.update(namespace(), patch, body?.revision)
          return { ok: true, ...sectionOf(describe()) }
        },
        async reset(body) {
          await settings.replace(namespace(), {}, body?.revision)
          return { ok: true, ...sectionOf(describe()) }
        }
      }

      const route = (path, handler) =>
        webServer.register({
          kind: 'exact',
          path: `${PREFIX}/${path}`,
          // 与同仓 normal-moxe 一致：0.3.0 的默认值就是 required，显式写出来，
          // 别让宿主的默认值变化悄悄放松这条写接口的准入。
          auth: 'required',
          handler: async (request, response) => {
            // 宿主的认证（webserver/authorize）已在 handler 之前执行；这里只补
            // 「环回 + 同源」这一道栅栏，拒绝本机其它进程的直连写入。
            if (!isTrusted(request)) {
              writeJson(response, 403, { ok: false, message: 'forbidden' })
              return
            }
            if (request.method !== 'POST') {
              writeJson(response, 405, { ok: false, message: 'method not allowed' })
              return
            }
            const body = await readBody(request)
            if (body === undefined) {
              writeJson(response, 400, { ok: false, message: '请求体不是合法 JSON。' })
              return
            }
            try {
              writeJson(response, 200, await handler(body))
            } catch (error) {
              writeJson(response, 200, { ok: false, message: error instanceof Error ? error.message : String(error) })
            }
          }
        })

      scoped.effect(() => {
        const disposers = [route('read', handlers.read), route('save', handlers.save), route('reset', handlers.reset)]
        return () => {
          for (const dispose of disposers) dispose?.()
        }
      }, 'coding-next-settings: prompt routes')
    } catch (error) {
      ctx.logger?.warn?.(`coding-next-settings: routes not mounted: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
}
