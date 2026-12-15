/**
 * settings-ns.js 的回归测试（0.3.0 namespace 解析）。
 *
 * 覆盖审计 #1：`settings.describe()` 的 ns 是 `entry.options.id`，由 include
 * 引入的条目 live id 带 `include:` 前缀（运行时能看到
 * `id: "include:coding-next-prompts"` 与 `patchId: "coding-next-prompts"` 并存）。
 * 因此：
 *   - 解析器要在「裸 id / include: 前缀 / 其它 :id 后缀」三种形态下都命中；
 *   - 设置页三条路由必须把解析出来的 ns 交给 settings.update()/replace()，
 *     不能再把裸 id 直接写进宿主。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { INCLUDE_PREFIX, findSettingsRow, matchesSettingsNs, resolveSettingsNs } from '../settings-ns.js'
import { apply } from '../index.js'

const BARE = 'coding-next-prompts'

function fakeSettings(rows, initial = {}) {
  const calls = { update: [], replace: [], describe: 0 }
  let revision = 7
  let value = { ...initial }
  const isOurs = (ns) => ns === BARE || ns.endsWith(`:${BARE}`)
  return {
    calls,
    get value() {
      return value
    },
    describe() {
      calls.describe += 1
      return rows.map((row) => (isOurs(row.ns) ? { ...row, value: { ...value }, revision } : row))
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

function boot({ settings, webServer = fakeWebServer() } = {}) {
  apply({
    logger: { warn: () => {} },
    inject(_declared, callback) {
      callback({ settings, webServer, effect: (body) => body() })
    },
  })
  return { settings, webServer }
}

function request(body) {
  const text = body === undefined ? '' : JSON.stringify(body)
  return {
    method: 'POST',
    headers: { host: '127.0.0.1:52040', origin: 'http://127.0.0.1:52040' },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (text.length > 0) yield Buffer.from(text, 'utf8')
    },
  }
}

function response() {
  const result = { status: undefined, body: undefined }
  return {
    result,
    writeHead(status) {
      result.status = status
    },
    end(payload) {
      result.body = payload === undefined ? undefined : JSON.parse(payload)
    },
  }
}

const call = async (handler, req) => {
  const res = response()
  await handler(req, res)
  return res.result
}

test('裸 id 命中原行（顶层条目）', () => {
  const settings = fakeSettings([{ ns: 'other.ns' }, { ns: BARE }])
  assert.equal(resolveSettingsNs(settings, BARE), BARE)
  assert.equal(findSettingsRow(settings, BARE)?.ns, BARE)
})

test('include: 前缀的 ns 被解析出来（0.3.0 include 条目的 live id）', () => {
  const settings = fakeSettings([{ ns: 'other.ns' }, { ns: `${INCLUDE_PREFIX}${BARE}` }])
  assert.equal(resolveSettingsNs(settings, BARE), `include:${BARE}`)
  assert.equal(findSettingsRow(settings, BARE)?.ns, `include:${BARE}`)
  assert.equal(INCLUDE_PREFIX, 'include:')
})

test('其它分组前缀（任意 :id 后缀）同样命中', () => {
  const settings = fakeSettings([{ ns: `bundle:group:${BARE}` }])
  assert.equal(resolveSettingsNs(settings, BARE), `bundle:group:${BARE}`)
})

test('精确行优先于带前缀的同名行', () => {
  const settings = fakeSettings([{ ns: `include:${BARE}` }, { ns: BARE }])
  assert.equal(resolveSettingsNs(settings, BARE), BARE)
})

test('找不到时退回裸 id，且不抛错', () => {
  const settings = fakeSettings([{ ns: 'other.ns' }])
  assert.equal(resolveSettingsNs(settings, BARE), BARE)
  assert.equal(findSettingsRow(settings, BARE), undefined)
  assert.equal(resolveSettingsNs(undefined, BARE), BARE, 'settings 服务缺失时也退回裸 id')
})

test('matchesSettingsNs 只认裸 id / include: / :id 后缀', () => {
  assert.equal(matchesSettingsNs(BARE, BARE), true)
  assert.equal(matchesSettingsNs(`include:${BARE}`, BARE), true)
  assert.equal(matchesSettingsNs(`x:${BARE}`, BARE), true)
  assert.equal(matchesSettingsNs(`x${BARE}`, BARE), false)
  assert.equal(matchesSettingsNs('coding-next-prompts-2', BARE), false)
  assert.equal(matchesSettingsNs(undefined, BARE), false)
})

test('read 路由在 include: 形态下读到值（不再报「Host 没有提供」）', async () => {
  const settings = fakeSettings([{ ns: `include:${BARE}` }], { persona: 'P', codingPrefs: 'C' })
  const { webServer } = boot({ settings })
  const result = await call(webServer.handlers.get('/api/coding-next/read'), request({}))
  assert.equal(result.body.ok, true, JSON.stringify(result.body))
  assert.deepEqual(result.body.value, { persona: 'P', codingPrefs: 'C' })
})

test('save 路由把解析出来的 include: ns 交给 settings.update()', async () => {
  const settings = fakeSettings([{ ns: `include:${BARE}` }], { persona: '旧', codingPrefs: '旧' })
  const { webServer } = boot({ settings })
  const result = await call(webServer.handlers.get('/api/coding-next/save'), request({
    section: { persona: '新', codingPrefs: '新' },
    revision: 7,
  }))
  assert.equal(result.body.ok, true, JSON.stringify(result.body))
  assert.equal(settings.calls.update.length, 1)
  assert.equal(settings.calls.update[0].ns, `include:${BARE}`, '不能再用裸 id 调宿主')
  assert.equal(settings.calls.update[0].expectedRevision, 7)
})

test('reset 路由把解析出来的 include: ns 交给 settings.replace()', async () => {
  const settings = fakeSettings([{ ns: `include:${BARE}` }], { persona: '旧', codingPrefs: '旧' })
  const { webServer } = boot({ settings })
  const result = await call(webServer.handlers.get('/api/coding-next/reset'), request({ revision: 7 }))
  assert.equal(result.body.ok, true, JSON.stringify(result.body))
  assert.equal(settings.calls.replace.length, 1)
  assert.equal(settings.calls.replace[0].ns, `include:${BARE}`)
})

test('三条路由都显式声明 auth: required 且是 exact 路由', () => {
  const settings = fakeSettings([{ ns: BARE }])
  const { webServer } = boot({ settings })
  for (const path of ['/api/coding-next/read', '/api/coding-next/save', '/api/coding-next/reset']) {
    const spec = webServer.specs.get(path)
    assert.ok(spec, `${path} 未注册`)
    assert.equal(spec.auth, 'required', `${path} 缺 auth: 'required'`)
    assert.equal(spec.kind, 'exact')
  }
})
