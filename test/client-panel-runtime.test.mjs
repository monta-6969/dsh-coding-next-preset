// client.js 是只在 DSH Web 壳里运行的浏览器模块（window.__ModuleLoader__ + React）。
// 这里用一个极小的 React hooks 运行时把它真正挂载起来跑，验证两件只有运行时才能证明的事：
//   1) 备用压缩面板在主面板已接管 / 独立安装（Host 路由 404）时不再发 compact 请求，
//      也不再重试；首次失败后 fetch 次数不再增长。
//   2) 设置页保存失败（如 revision 冲突）时，用户刚输入的草稿仍在屏幕上，不会被错误页吞掉。
import assert from 'node:assert/strict'
import test from 'node:test'

let definition
globalThis.window = {
  __ModuleLoader__: {
    load(def) {
      definition = def
    },
  },
}
await import('../client.js')
assert.ok(definition !== undefined, 'client.js 没有向 __ModuleLoader__ 注册模块')

/** 每次调用都给出一套全新的 hook 状态，避免测试之间串状态。 */
function createReact() {
  const instances = new Map()
  let current = null
  let rootElement = null
  let tree = null
  let dirty = false
  let scheduled = false
  let renderedThisPass = new Set()

  const schedule = () => {
    dirty = true
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      flushSync()
    })
  }

  const depsEqual = (a, b) => {
    if (a === undefined || b === undefined) return false
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false
    return true
  }

  function getInstance(type) {
    let inst = instances.get(type)
    if (inst === undefined) {
      inst = { type, hooks: [], effects: [], dirtyEffects: new Set(), index: 0, rendered: false }
      instances.set(type, inst)
    }
    return inst
  }

  function createElement(type, props, ...children) {
    const next = { ...(props ?? {}) }
    if (children.length === 1) next.children = children[0]
    else if (children.length > 1) next.children = children
    return { type, props: next }
  }

  function renderNode(node) {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(renderNode)
    if (typeof node.type === 'function') {
      const inst = getInstance(node.type)
      const previous = current
      current = inst
      inst.index = 0
      let output
      try {
        output = node.type(node.props)
      } finally {
        current = previous
      }
      if (inst.index > inst.hooks.length) inst.hooks.length = inst.index
      inst.rendered = true
      renderedThisPass.add(inst)
      return renderNode(output)
    }
    const props = node.props ?? {}
    return { type: node.type, props, children: renderNode(props.children) }
  }

  function commitEffects() {
    for (const inst of renderedThisPass) {
      for (const record of [...inst.dirtyEffects]) {
        if (typeof record.cleanup === 'function') record.cleanup()
        record.cleanup = null
        record.fn = record.nextFn
        record.deps = record.nextDeps
        record.hasRun = true
        const cleanup = record.fn()
        record.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
      inst.dirtyEffects.clear()
    }
    renderedThisPass = new Set()
  }

  function flushSync() {
    let guard = 0
    while (dirty) {
      guard += 1
      if (guard > 100) throw new Error('fake React: render loop did not settle')
      dirty = false
      tree = renderNode(rootElement)
      commitEffects()
    }
  }

  function useState(initial) {
    const inst = current
    const index = inst.index++
    if (!(index in inst.hooks)) inst.hooks[index] = typeof initial === 'function' ? initial() : initial
    const setState = (value) => {
      const next = typeof value === 'function' ? value(inst.hooks[index]) : value
      if (Object.is(next, inst.hooks[index])) return
      inst.hooks[index] = next
      schedule()
    }
    return [inst.hooks[index], setState]
  }

  function useEffect(fn, deps) {
    const inst = current
    const index = inst.index++
    let record = inst.effects[index]
    let changed = false
    if (record === undefined) {
      record = { fn: null, deps: undefined, nextFn: fn, nextDeps: deps, cleanup: null, hasRun: false }
      inst.effects[index] = record
      changed = true
    } else if (deps === undefined || !depsEqual(record.deps, deps)) {
      changed = true
    }
    record.nextFn = fn
    record.nextDeps = deps
    if (changed) inst.dirtyEffects.add(record)
  }

  function useCallback(fn, deps) {
    const inst = current
    const index = inst.index++
    const record = inst.hooks[index]
    if (record !== undefined && depsEqual(record.deps, deps)) return record.fn
    inst.hooks[index] = { fn, deps }
    return fn
  }

  function useRef(initial) {
    const inst = current
    const index = inst.index++
    if (!(index in inst.hooks)) inst.hooks[index] = { current: initial }
    return inst.hooks[index]
  }

  const React = { createElement, useState, useEffect, useCallback, useRef }

  return {
    ...React,
    mount(element) {
      rootElement = element
      dirty = true
      flushSync()
      return tree
    },
    unmount() {
      for (const inst of instances.values()) {
        for (const record of inst.effects) {
          if (record !== undefined && typeof record.cleanup === 'function') {
            record.cleanup()
            record.cleanup = null
          }
        }
      }
    },
    tree: () => tree,
  }
}

/** 把工厂产出的 slot renderer 收集起来。 */
function boot(React) {
  const renderers = new Map()
  const t = (key) => key
  const ctx = {
    locale: {
      bind: () => t,
      register: () => () => {},
    },
    effect: () => () => {},
    slots: {
      inject: (_name, cb) => {
        cb()
        return () => {}
      },
      register: (meta, renderer) => {
        renderers.set(meta.name, renderer)
        return () => {}
      },
    },
  }
  const plugin = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error(`Cannot find module '${name}'`)
  })
  plugin.apply(ctx)
  return { renderers, t }
}

/** 递归遍历渲染树并找到第一个匹配的宿主节点。 */
function findNode(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) findNode(child, predicate, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  findNode(node.children, predicate, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.children)
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

function installFetch(handler) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ url: String(url), body })
    const result = await handler(String(url), body)
    if (result.thrown !== undefined) throw result.thrown
    return { status: result.status ?? 200, json: async () => result.body }
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

function installFakeIntervals() {
  const originalSet = globalThis.setInterval
  const originalClear = globalThis.clearInterval
  let nextId = 1
  let now = 0
  const timers = new Map()
  globalThis.setInterval = (fn, ms, ...args) => {
    const id = nextId++
    timers.set(id, { fn, ms, args, nextDue: now + ms })
    return id
  }
  globalThis.clearInterval = (id) => {
    timers.delete(id)
  }
  return {
    count: () => timers.size,
    /** 推进虚拟时钟，到点的 interval 各触发一次（回调里的 await 用 settle 排空）。 */
    async advance(ms) {
      const target = now + ms
      for (;;) {
        let due = null
        for (const [id, timer] of timers) {
          if (timer.nextDue <= target && (due === null || timer.nextDue < due.timer.nextDue)) {
            due = { id, timer }
          }
        }
        if (due === null) break
        now = due.timer.nextDue
        due.timer.nextDue += due.timer.ms
        due.timer.fn(...due.timer.args)
        await settle()
      }
      now = target
      await settle()
    },
    restore() {
      globalThis.setInterval = originalSet
      globalThis.clearInterval = originalClear
    },
  }
}

function mountDock(React, props = {}) {
  const runtime = boot(React)
  const renderer = runtime.renderers.get('conversation.composer.dock')
  assert.equal(typeof renderer, 'function', '没有注册 conversation.composer.dock')
  const element = renderer({ sessionId: 's-1', useProjection: () => undefined, ...props })
  React.mount(element)
  return runtime
}

test('备用面板 #5：独立面板旗子已立时，挂载不发任何 compact 请求、不排轮询 interval', async () => {
  const React = createReact()
  const timers = installFakeIntervals()
  const fetch = installFetch(() => ({ body: { ok: true, threshold: 0.35, usedTokens: 10, contextWindow: 100 } }))
  globalThis.__dshCompactPanelClient = true
  try {
    mountDock(React)
    await settle()
    assert.equal(fetch.calls.length, 0, '主面板已接管时浏览器端不应再碰本包的 compact/* 路由')
    assert.equal(timers.count(), 0, '主面板已接管时 mount 不应排任何重试 interval')
    assert.equal(React.tree(), null, '主面板已接管时备用面板应渲染 null')
  } finally {
    React.unmount()
    delete globalThis.__dshCompactPanelClient
    timers.restore()
    fetch.restore()
  }
})

test('备用面板 #5：独立安装（compact/state 回 ok:false/404）只发一次请求，12 秒内不再重试', async () => {
  const React = createReact()
  const timers = installFakeIntervals()
  const fetch = installFetch(() => ({ status: 404, body: { ok: false, message: 'HTTP 404' } }))
  delete globalThis.__dshCompactPanelClient
  try {
    mountDock(React)
    await settle()
    assert.equal(fetch.calls.length, 1, '首轮 compact/state 应恰好发一次')
    assert.match(fetch.calls[0].url, /\/api\/coding-next\/compact\/state$/u)

    // 旧实现会在 2s/4s/…/12s 再发 6 次（12 秒内共 7 次）。现在首次失败后应停表。
    await timers.advance(12_500)
    assert.equal(fetch.calls.length, 1, 'ok!==true 的首次失败后不得再重试 compact/state')
    assert.equal(timers.count(), 0, '失败后轮询 interval 应被清掉')
    assert.equal(React.tree(), null, 'Host 路由不存在时应退回官方计量器（渲染 null）')
  } finally {
    React.unmount()
    timers.restore()
    fetch.restore()
  }
})

test('备用面板 #5：请求在飞时主面板才挂上（旗子后置）→ 丢弃结果并与主面板让位，不再发请求', async () => {
  const React = createReact()
  const timers = installFakeIntervals()
  let release
  const original = globalThis.fetch
  let count = 0
  globalThis.fetch = async () => {
    count += 1
    return new Promise((resolve) => {
      release = () => resolve({ status: 200, json: async () => ({ ok: true, threshold: 0.35, usedTokens: 10, contextWindow: 100 }) })
    })
  }
  try {
    mountDock(React)
    await settle()
    assert.equal(count, 1)
    globalThis.__dshCompactPanelClient = true
    release()
    await settle()
    assert.equal(React.tree(), null, '旗子后置后备用面板应立即让位')
    await timers.advance(12_500)
    assert.equal(count, 1, '旗子立起后重试不得再发 compact 请求')
  } finally {
    React.unmount()
    delete globalThis.__dshCompactPanelClient
    globalThis.fetch = original
    timers.restore()
  }
})

test('备用面板正常路径：Host 可用时仍渲染读数，并保留最多 6 次重试', async () => {
  const React = createReact()
  const timers = installFakeIntervals()
  const fetch = installFetch(() => ({
    body: { ok: true, threshold: 0.5, usedTokens: 5_000, contextWindow: 10_000, owner: 'dsh', compressAvailable: false },
  }))
  delete globalThis.__dshCompactPanelClient
  try {
    mountDock(React)
    await settle()
    assert.equal(fetch.calls.length, 1)
    assert.match(textOf(React.tree()), /50%/u, 'Host 可用时应显示占用读数（5000/10000 = 50%）')
    assert.equal(timers.count(), 1, '正常路径应排一个 2 秒重试 interval')

    await timers.advance(12_500)
    assert.equal(fetch.calls.length, 7, '正常路径应保留首轮 + 最多 6 次重试')
    assert.equal(timers.count(), 0, '6 次重试后 interval 应清除')
    assert.match(textOf(React.tree()), /50%/u)
  } finally {
    React.unmount()
    timers.restore()
    fetch.restore()
  }
})

test('设置页 #4：保存失败（revision 冲突）时保留用户草稿与表单，只显示错误提示', async () => {
  const React = createReact()
  const fetch = installFetch((url, body) => {
    if (url.endsWith('/read')) {
      return { body: { ok: true, value: { persona: 'old persona', codingPrefs: 'old prefs' }, revision: 7 } }
    }
    if (url.endsWith('/save')) {
      return { body: { ok: false, message: 'revision conflict: expected 8, got 7' } }
    }
    return { body: { ok: false, message: `unexpected ${url}` } }
  })
  try {
    const runtime = boot(React)
    const page = runtime.renderers.get('settings.section')()
    React.mount(page)
    await settle()

    const textareas = () => findNode(React.tree(), (node) => node.type === 'textarea')
    assert.equal(textareas().length, 2, '读取成功后应显示两个文本框')
    const persona = textareas()[0]
    assert.equal(persona.props.value, 'old persona')

    persona.props.onChange({ target: { value: 'my unsaved draft' } })
    await settle()
    assert.equal(textareas()[0].props.value, 'my unsaved draft', '输入后草稿应显示在文本框里')

    const saveButton = findNode(
      React.tree(),
      (node) => node.type === 'button' && textOf(node).trim() === 'save',
    )[0]
    assert.ok(saveButton !== undefined, '找不到保存按钮')
    saveButton.props.onClick()
    await settle()

    // 保存失败（旧实现：accept() 把 state 置 error，整个表单消失，只剩错误页 + Reload）。
    assert.equal(textareas().length, 2, '保存失败后表单/文本框不应被错误页替换')
    assert.equal(textareas()[0].props.value, 'my unsaved draft', '保存失败后用户刚输入的草稿必须仍然可见')
    assert.equal(textareas()[1].props.value, 'old prefs')
    assert.match(textOf(React.tree()), /revision conflict: expected 8, got 7/u, '应显示保存失败的 Host 消息')
    // textarea 的值在 props.value 上（不是 children 文本），上面已断言它仍是用户刚输入的草稿。
    assert.equal(textareas().filter((node) => node.props.value === 'my unsaved draft').length, 1)
    assert.equal(React.tree().props.className, 'dcn-page')
    // 保存按钮应可重试（dirty 仍为 true，busy 已复位）。
    const retryButton = findNode(
      React.tree(),
      (node) => node.type === 'button' && textOf(node).trim() === 'save',
    )[0]
    assert.equal(retryButton.props.disabled, false, '失败后保存按钮不应保持禁用')

    const saveCall = fetch.calls.find((call) => call.url.endsWith('/save'))
    assert.deepEqual(saveCall.body, {
      section: { persona: 'my unsaved draft', codingPrefs: 'old prefs' },
      revision: 7,
    })
  } finally {
    React.unmount()
    fetch.restore()
  }
})

test('设置页正常保存：成功后更新正文与 revision，后续保存带新 revision', async () => {
  const React = createReact()
  const fetch = installFetch((url, body) => {
    if (url.endsWith('/read')) {
      return { body: { ok: true, value: { persona: 'old persona', codingPrefs: 'old prefs' }, revision: 7 } }
    }
    if (url.endsWith('/save')) {
      return { body: { ok: true, value: { persona: 'saved persona', codingPrefs: 'old prefs' }, revision: 8 } }
    }
    return { body: { ok: false, message: `unexpected ${url}` } }
  })
  try {
    const runtime = boot(React)
    React.mount(runtime.renderers.get('settings.section')())
    await settle()

    findNode(React.tree(), (node) => node.type === 'textarea')[0].props.onChange({ target: { value: 'saved persona' } })
    await settle()
    findNode(React.tree(), (node) => node.type === 'button' && textOf(node).trim() === 'save')[0].props.onClick()
    await settle()

    const textareas = findNode(React.tree(), (node) => node.type === 'textarea')
    assert.equal(textareas[0].props.value, 'saved persona', '成功后应以 Host 返回值为准')
    assert.match(textOf(React.tree()), /savedSaved|saved/u, '成功后应显示 saved 提示')
    assert.ok(!textOf(React.tree()).includes('revision conflict'))

    // 再改一次并保存，应带上次成功返回的 revision 8。
    textareas[0].props.onChange({ target: { value: 'second edit' } })
    await settle()
    findNode(React.tree(), (node) => node.type === 'button' && textOf(node).trim() === 'save')[0].props.onClick()
    await settle()
    const saves = fetch.calls.filter((call) => call.url.endsWith('/save'))
    assert.equal(saves.length, 2)
    assert.equal(saves[1].body.revision, 8)
    assert.equal(saves[1].body.section.persona, 'second edit')
  } finally {
    React.unmount()
    fetch.restore()
  }
})
