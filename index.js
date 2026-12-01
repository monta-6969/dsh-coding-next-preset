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
 */
export const name = 'coding-next-settings'

/** Loader entry id of the row that holds the two texts (see prompts.js). */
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
 * Host admission: ask `connection.requestRejection(req)` before our own fence.
 *
 * Why `isTrusted` alone is not enough: it only proves "loopback peer + Host header
 * + same Origin", and it returns true when `Origin` is *absent* — which is exactly
 * the shape of a non-browser client. Another process on this machine could POST to
 * 127.0.0.1 and be let through, and these routes rewrite a preset's prompt.
 *
 * The host's own check knows who is allowed in (tokens, origin policy) and returns
 * 401/403 to refuse, `undefined` to allow. Ask it first, then run our fence.
 *
 * When `connection` is unavailable (older host) this returns `undefined` and the
 * plugin keeps its previous loopback-only behaviour, so nothing stops loading.
 *
 * @param {any} connection
 * @param {import('node:http').IncomingMessage} request
 * @returns {401 | 403 | undefined} `undefined` means this layer does not refuse
 */
function hostRejection(connection, request) {
  if (!connection || typeof connection.requestRejection !== 'function') return undefined
  return connection.requestRejection(request)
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
  ctx.inject(['settings', 'webServer', 'connection'], (scoped) => {
    const settings = scoped.settings
    const webServer = scoped.webServer
    const connection = scoped.connection
    if (settings === undefined || webServer === undefined) return

    try {
      const describe = () => settings.describe().find((row) => row.ns === NAMESPACE)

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
          await settings.update(NAMESPACE, patch, body?.revision)
          return { ok: true, ...sectionOf(describe()) }
        },
        async reset(body) {
          await settings.replace(NAMESPACE, {}, body?.revision)
          return { ok: true, ...sectionOf(describe()) }
        }
      }

      const route = (path, handler) =>
        webServer.register({
          kind: 'exact',
          path: `${PREFIX}/${path}`,
          handler: async (request, response) => {
            // The host's answer is final: a 401/403 goes straight back out.
            const rejection = hostRejection(connection, request)
            if (rejection !== undefined) {
              writeJson(response, rejection, { ok: false, message: 'forbidden' })
              return
            }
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
