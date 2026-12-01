// 备用压缩面板的滑条必须把 sessionId 发给 Host —— 静态回归。
//
// 报告的原样复现（2026-12-01）：独立压缩面板的浏览器模块没挂上、由
// dsh-coding-next-preset 里这条备用面板接管时，滑条请求漏传 sessionId。
// 同一个 35% 请求没有 sessionId 就失败，补上就能保存。
//
// 为什么这个缺口只在「备用」路径上出现：
//   主路径（dsh-compact-panel）的客户端一直带着 sessionId，所以两头各自看都没毛病；
//   只有把两个发布包放一起联测、把独立面板那块摘掉，才会走到这条漏了参数的路径。
//   单看任何一个包，代码都是「对的」。
//
// 这条用例之所以是静态的：client.js 是浏览器模块，跑它要一整套宿主。
// 但**要验的东西恰好是静态的** —— 一次网络调用的请求体里有没有某个字段。
// 所以直接把源码读出来，把它发出的 compact/* 调用逐个解析。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

const HERE = import.meta.dirname
const SOURCE = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

/**
 * 找出源码里所有 `call('compact/xxx', {...})`，把请求体的文本取出来。
 * 只取到配对的右花括号为止 —— 请求体都是一层的字面量，够用且不引入解析器。
 */
function compactCalls() {
  const calls = []
  const pattern = /call\('(compact\/[a-zA-Z]+)',\s*\{/gu
  let match
  while ((match = pattern.exec(SOURCE)) !== null) {
    let depth = 1
    let index = pattern.lastIndex
    while (index < SOURCE.length && depth > 0) {
      const char = SOURCE[index]
      if (char === '{') depth += 1
      else if (char === '}') depth -= 1
      index += 1
    }
    calls.push({ route: match[1], body: SOURCE.slice(pattern.lastIndex, index - 1) })
  }
  return calls
}

test('备用面板发出的每一次 compact/* 都带 sessionId', () => {
  const calls = compactCalls()
  assert.ok(calls.length >= 3, `只找到 ${calls.length} 处 compact/* 调用，解析可能失效了`)

  const routes = calls.map((entry) => entry.route)
  for (const expected of ['compact/state', 'compact/threshold', 'compact/run']) {
    assert.ok(routes.includes(expected), `找不到 ${expected} 的调用（改名了？这一条要跟着改）`)
  }

  const missing = calls.filter((entry) => !/\bsessionId\b/u.test(entry.body))
  assert.deepEqual(
    missing.map((entry) => entry.route),
    [],
    `这些调用没带 sessionId，Host 认不出会话：${missing.map((entry) => entry.route).join('、')}`,
  )
})

test('滑条那一次调用确实同时带了阈值（别只补了 sessionId 却丢了值）', () => {
  const thresholdCall = compactCalls().find((entry) => entry.route === 'compact/threshold')
  assert.ok(thresholdCall !== undefined, '找不到 compact/threshold 的调用')
  assert.match(thresholdCall.body, /threshold:/u, '请求体里没有 threshold')
  // 滑条是百分数，接口要的是比例：`next / 100` 这一步不能少。
  assert.match(thresholdCall.body, /threshold:\s*next\s*\/\s*100/u, '阈值没从百分数换算成比例')
})

test('三处调用的 sessionId 都来自同一个 props，不是各自另取的', () => {
  // 这条防的是「补了一个 sessionId，但它是 undefined」：只有一处解构才可靠。
  const spreads = SOURCE.match(/const \{ sessionId[^}]*\} = props/gu) ?? []
  assert.ok(spreads.length >= 1, '没有从 props 解构 sessionId（取值来源变了？）')
  // 反向：不许出现 `sessionId = props.sessionId` 之类的第二来源。
  assert.doesNotMatch(SOURCE, /sessionId\s*=\s*props\.sessionId/u, 'sessionId 有两个来源，迟早分叉')
})
