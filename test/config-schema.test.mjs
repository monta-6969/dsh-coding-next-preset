/**
 * 手写 Config 的形状约束（0.3.0 投影层）。
 *
 * 两条硬规则：
 *   1. `isNativeConfigSchema()` 要求 Symbol.for('schemastery') === true、
 *      `type` 为字符串、`meta` 为对象 —— 否则行被投影成 `unsupported`；
 *   2. 投影层的 `validateVolatilePlacement()` **禁止 volatile 嵌套**：
 *      根节点 `meta.volatile` 为 true 时子节点全部 blocked，子节点再标 volatile
 *      直接 throw `volatile fields require a fixed object path without an enclosing
 *      volatile field`，设置页整行投影失败。
 *
 * 所以「根标记即够」：volatile 只允许出现在根节点，任何后代节点都不能有。
 */
import assert from 'node:assert/strict'
import test from 'node:test'

import { Config as PromptsConfig } from '../prompts.js'
import { Config as CompactionConfig } from '../t3code-compaction.js'

const SCHEMASTERy = Symbol.for('schemastery')

/** 深度遍历 dict/inner/list，收集所有后代节点（含路径）。 */
function descendants(node, path = []) {
  const out = []
  const visit = (child, childPath) => {
    if (child === null || typeof child !== 'object') return
    out.push({ node: child, path: childPath })
    for (const [key, value] of Object.entries(child.dict ?? {})) visit(value, [...childPath, key])
    if (child.inner !== undefined) visit(child.inner, [...childPath, '<inner>'])
    for (const [index, value] of (child.list ?? []).entries()) visit(value, [...childPath, `<list:${index}>`])
  }
  for (const [key, value] of Object.entries(node.dict ?? {})) visit(value, [...path, key])
  return out
}

function assertNativeShape(schema, label) {
  assert.equal(schema[SCHEMASTERy], true, `${label}: 缺 Symbol.for('schemastery')，0.3.0 会判成 unsupported`)
  assert.equal(typeof schema.type, 'string', `${label}: type 必须是字符串`)
  assert.ok(schema.meta !== null && typeof schema.meta === 'object', `${label}: meta 必须是对象`)
  assert.equal(typeof schema.toJSON, 'function', `${label}: 需要 toJSON()`)
}

test('prompts.js 的 Config 是 0.3.0 认的 native schema（根 volatile）', () => {
  assertNativeShape(PromptsConfig, 'prompts.Config')
  assert.equal(PromptsConfig.meta.volatile, true, '根节点必须标 volatile，否则设置表单收不到任何字段')
})

test('prompts.js 的 Config 没有任何子节点带 meta.volatile（0.3.0 禁止 volatile 嵌套）', () => {
  const offenders = descendants(PromptsConfig)
    .filter(({ node }) => node.meta !== undefined && node.meta !== null && node.meta.volatile === true)
    .map(({ path }) => path.join('.'))
  assert.deepEqual(offenders, [], `以下子节点误标了 meta.volatile，投影会 throw 空指针式错误：${offenders.join(', ')}`)
  // 字段本身仍在，只是不带 volatile；description 必须保留（设置页标签靠它）。
  assert.deepEqual(Object.keys(PromptsConfig.dict ?? {}).sort(), ['codingPrefs', 'persona'])
  for (const [key, node] of Object.entries(PromptsConfig.dict)) {
    assert.equal(node.type, 'string', `${key} 必须是字符串字段`)
    assert.equal(typeof node.meta?.description, 'string', `${key} 丢了 description`)
    assert.equal(node.meta.volatile, undefined, `${key} 不能带 meta.volatile`)
  }
})

test('t3code-compaction.js 的 Config 是 native schema 且无任何 volatile', () => {
  assertNativeShape(CompactionConfig, 't3code-compaction.Config')
  assert.notEqual(CompactionConfig.meta.volatile, true, '这三个阈值是普通配置，不该标 volatile')
  const offenders = descendants(CompactionConfig)
    .filter(({ node }) => node.meta !== undefined && node.meta !== null && node.meta.volatile === true)
    .map(({ path }) => path.join('.'))
  assert.deepEqual(offenders, [])
})
