/**
 * 设置页三条路由的访问控制回归测试（与同仓 normal-moxe 的 settings-routes 对齐）。
 *
 * 覆盖审计发现的缺陷：coding-next 的 index.js 之前只做了「环回 + 裸 host 比较」，
 * 缺少 normal-moxe 已经修好的三件事：
 *   1. exact 路由没有 Gateway 的 owner 检查：非 owner Peer（remote-connection 的
 *      远程 Peer）能改写 owner 的提示词；
 *   2. 宿主存在 `webserver/authorize` 策略时没有按宿主策略判定来源：部署在
 *      `trustedHosts` / 非环回绑定上的合法同源页面会被本地环回栅栏 403；
 *   3. 本地兜底栅栏不拒绝 `sec-fetch-site: cross-site`，且 `new URL(origin).host`
 *      与带默认端口的 Host 直接比较会误拒合法同源请求（`:80` / `:443`）。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { apply } from '../index.js'

const BARE = 'coding-next-prompts'
const ROUTES = ['/api/coding-next/read', '/api/coding-next/save', '/api/coding-next/reset']

function fakeSettings(initial = {}) {
  const calls = { update: [], replace: [], describe: 0 }
  let revision = 7
  let value = { ...initial }
  return {
    calls,
    describe() {
      calls.describe += 1
      return [{ ns: BARE, value: { ...value }, revision }]
    },
    async update(ns, patch, expectedRevision) {
      calls.update.push({ ns, patch, expectedRevision })
      value = { ...value, ...patch }
      revision += 1
    },
    async replace(ns, section, expectedRevision) {
      calls.replace.push({ ns, section, expectedRevision })
      value = {}
      revision += 1
    },
  }
}

function fakeWebServer() {
  const handlers = new Map()
  const specs = new Map()
  return {
    handlers,
    specs,
    register(spec) {
      handlers.set(spec.path, spec.handler)
      specs.set(spec.path, spec)
      return () => {
        handlers.delete(spec.path)
        specs.delete(spec.path)
      }
    },
  }
}

function boot({ settings = fakeSettings(), webServer = fakeWebServer(), bail } = {}) {
  apply({
    logger: { warn: () => {} },
    inject(_declared, callback) {
      // bail 只在显式提供时挂上，用来模拟 DSH 的 webserver/authorize 策略是否存在。
      callback({ settings, webServer, effect: (body) => body(), ...(bail === undefined ? {} : { bail }) })
    },
  })
  return { settings, webServer }
}

/** 假 request：loopback + async iterable body。origin: null 表示浏览器没带 Origin。 */
function request(body, {
  method = 'POST',
  origin = 'http://127.0.0.1:52040',
  remote = '127.0.0.1',
  host = '127.0.0.1:52040',
  secFetchSite,
  url = '/api/coding-next/read',
} = {}) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url,
    headers: {
      host,
      ...(origin === null ? {} : { origin }),
      ...(secFetchSite === undefined ? {} : { 'sec-fetch-site': secFetchSite }),
    },
    socket: { remoteAddress: remote },
    async *[Symbol.asyncIterator]() {
      if (text.length > 0) yield Buffer.from(text, 'utf8')
    },
  }
}

function response() {
  const result = { status: undefined, body: undefined, headers: undefined }
  return {
    result,
    writeHead(status, headers) {
      result.status = status
      result.headers = headers
    },
    end(payload) {
      result.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
}

const call = async (handler, req, peer) => {
  const res = response()
  await handler(req, res, peer)
  return res.result
}

const OWNER = { principal: { kind: 'owner' } }

test('非 owner Peer 被拒（exact 路由没有 Gateway 的 owner 检查）', async () => {
  const { webServer } = boot({ settings: fakeSettings({ persona: '旧', codingPrefs: '旧' }) })
  const handler = webServer.handlers.get(ROUTES[0])

  const owner = await call(handler, request({}), OWNER)
  assert.equal(owner.status, 200, JSON.stringify(owner))
  assert.equal(owner.body.ok, true)

  const remote = await call(handler, request({}), { principal: { kind: 'remote' } })
  assert.equal(remote.status, 403, JSON.stringify(remote))
  assert.equal(remote.body.message, 'forbidden')

  // 非 owner 也不能保存/恢复：必须在写操作前拒绝。
  const { webServer: ws2, settings } = boot({ settings: fakeSettings({ persona: '旧', codingPrefs: '旧' }) })
  const remoteSave = await call(ws2.handlers.get(ROUTES[1]), request({ section: { persona: '被篡改' } }), { principal: { kind: 'remote' } })
  assert.equal(remoteSave.status, 403, JSON.stringify(remoteSave))
  const remoteReset = await call(ws2.handlers.get(ROUTES[2]), request({}), { principal: { kind: 'remote' } })
  assert.equal(remoteReset.status, 403, JSON.stringify(remoteReset))
  assert.equal(settings.calls.update.length, 0, '非 owner 不得写入设置')
  assert.equal(settings.calls.replace.length, 0, '非 owner 不得重置设置')
})

test('宿主有 webserver/authorize 策略时按宿主策略判定来源（trustedHosts 放行）', async () => {
  const calls = []
  const trustedHost = 'harness.internal:52040'
  const makeBail = (allowed) => (webServerArg, event, facts, policy) => {
    calls.push({ event, policy, host: facts.headers.host, origin: facts.headers.origin, path: facts.url?.pathname, transport: facts.transport })
    const host = String(facts.headers.host ?? '')
    const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
    const loopback = ['127.0.0.1', '::1', 'localhost', '[::1]'].includes(hostname.toLowerCase())
    if (!loopback && !allowed.includes(host)) return { kind: 'deny', status: 403 }
    if (facts.headers['sec-fetch-site'] === 'cross-site') return { kind: 'deny', status: 403 }
    const origin = facts.headers.origin
    if (typeof origin === 'string' && origin.length > 0) {
      try {
        if (new URL(origin).host !== host) return { kind: 'deny', status: 403 }
      } catch {
        return { kind: 'deny', status: 403 }
      }
    }
    return { kind: 'allow' }
  }

  const remoteTrusted = { remote: '10.0.0.42', host: trustedHost, origin: `http://${trustedHost}` }
  const { webServer } = boot({ bail: makeBail([trustedHost]) })
  const handler = webServer.handlers.get(ROUTES[0])

  const trusted = await call(handler, request({}, remoteTrusted), OWNER)
  assert.equal(trusted.status, 200, JSON.stringify(trusted))
  assert.equal(trusted.body.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].event, 'webserver/authorize')
  assert.equal(calls[0].policy, 'anonymous', '只查来源策略，不重新认证/不铸造 Peer')
  assert.equal(calls[0].transport, 'http')
  assert.equal(calls[0].path, ROUTES[0])
  assert.equal(calls[0].host, trustedHost)
  assert.equal(calls[0].origin, `http://${trustedHost}`)

  const deniedHost = await call(handler, request({}, { remote: '10.0.0.42', host: 'evil.example:52040', origin: 'http://evil.example:52040' }), OWNER)
  assert.equal(deniedHost.status, 403, JSON.stringify(deniedHost))

  const crossSite = await call(handler, request({}, { ...remoteTrusted, secFetchSite: 'cross-site' }), OWNER)
  assert.equal(crossSite.status, 403, JSON.stringify(crossSite))

  // 来源可信也不能绕过 owner Peer 与 POST 限制。
  const nonOwner = await call(handler, request({}, remoteTrusted), { principal: { kind: 'remote' } })
  assert.equal(nonOwner.status, 403, JSON.stringify(nonOwner))
  const wrongMethod = await call(handler, request({}, { ...remoteTrusted, method: 'GET' }), OWNER)
  assert.equal(wrongMethod.status, 405, JSON.stringify(wrongMethod))

  // 宿主策略自身异常时 fail closed。
  const throwing = boot({ bail: () => { throw new Error('policy bug') } }).webServer.handlers.get(ROUTES[0])
  const threw = await call(throwing, request({}), OWNER)
  assert.equal(threw.status, 403, JSON.stringify(threw))
})

test('无宿主策略时回退本地栅栏：拒绝 cross-site，按 URL 归一化比较同源，拒绝 opaque Origin', async () => {
  const handler = boot().webServer.handlers.get(ROUTES[0])

  const crossSite = await call(handler, request({}, { secFetchSite: 'cross-site' }), OWNER)
  assert.equal(crossSite.status, 403, JSON.stringify(crossSite))

  // 默认端口可省略：Host 带 :80、Origin 为 http://127.0.0.1 是同一来源。
  const sameAuthority = await call(handler, request({}, { host: '127.0.0.1:80', origin: 'http://127.0.0.1' }), OWNER)
  assert.equal(sameAuthority.status, 200, JSON.stringify(sameAuthority))

  // 浏览器没带 Origin 时只凭 Host 环回放行；Origin: null 是沙箱/文件页，拒绝。
  const noOrigin = await call(handler, request({}, { origin: null }), OWNER)
  assert.equal(noOrigin.status, 200, JSON.stringify(noOrigin))
  const opaqueOrigin = await call(handler, request({}, { origin: 'null' }), OWNER)
  assert.equal(opaqueOrigin.status, 403, JSON.stringify(opaqueOrigin))

  const nonLoopback = await call(handler, request({}, { remote: '10.0.0.7' }), OWNER)
  assert.equal(nonLoopback.status, 403, JSON.stringify(nonLoopback))
  const foreignOrigin = await call(handler, request({}, { origin: 'http://evil.example' }), OWNER)
  assert.equal(foreignOrigin.status, 403, JSON.stringify(foreignOrigin))
})
