import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  apply as applyDiagnostics,
  extractModifiedPaths,
  formatPostEditNotice,
} from '../coding-diagnostics.js'
import { parseTscDiagnostics, runFastDiagnostics } from '../fast-diagnostics.js'
import { encodeLspMessage, LspManager, LspMessageParser } from '../lsp-client.js'

const DSH_ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
  'title',
  'default',
  'examples',
])

function assertDshJsonSchema(node, trail = '$') {
  assert.equal(typeof node, 'object', `${trail} must be object`)
  assert.ok(node !== null && !Array.isArray(node), `${trail} must be plain object`)
  for (const key of Object.keys(node)) {
    assert.ok(DSH_ALLOWED_SCHEMA_KEYS.has(key), `${trail}.${key} is not in DSH supported JSON schema subset`)
  }
  if (node.properties) {
    for (const [k, child] of Object.entries(node.properties)) {
      assertDshJsonSchema(child, `${trail}.properties.${k}`)
    }
  }
  if (node.items) assertDshJsonSchema(node.items, `${trail}.items`)
  if (node.oneOf) {
    for (let i = 0; i < node.oneOf.length; i++) {
      assertDshJsonSchema(node.oneOf[i], `${trail}.oneOf[${i}]`)
    }
  }
}

/**
 * 写入一个轻量级真实 stdio Mock LSP 服务器脚本：
 * - 支持 initialize（同时发回一次 workspace/configuration 反向请求验证不挂死）
 * - 支持 didOpen / didChange -> 检测到 "SYNTAX_BAD" 时推送 publishDiagnostics 错误，否则推送空数组
 * - 支持 definition / references（返回 0-based Location）
 * - 支持 shutdown / exit 正常退出
 */
async function createMockLspServer(dir) {
  const serverPath = path.join(dir, 'mock-lsp-server.mjs')
  const script = `
import { fileURLToPath } from 'node:url'

const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')
let buf = Buffer.alloc(0)
let reverseReqId = 9000

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii')
  process.stdout.write(Buffer.concat([header, body]))
}

function publishForText(uri, text) {
  const diagnostics = []
  const lines = text.split(/\\r?\\n/)
  for (let i = 0; i < lines.length; i++) {
    const col = lines[i].indexOf('SYNTAX_BAD')
    if (col !== -1) {
      diagnostics.push({
        range: {
          start: { line: i, character: col },
          end: { line: i, character: col + 10 },
        },
        severity: 1,
        code: 'MOCK001',
        source: 'mock-lsp',
        message: '发现中文错误标记 SYNTAX_BAD',
      })
    }
  }
  send({
    jsonrpc: '2.0',
    method: 'textDocument/publishDiagnostics',
    params: { uri, diagnostics },
  })
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const idx = buf.indexOf(DELIM)
    if (idx === -1) break
    const header = buf.subarray(0, idx).toString('ascii')
    const m = header.match(/Content-Length:\\s*(\\d+)/i)
    if (!m) { buf = buf.subarray(idx + 4); continue }
    const len = Number(m[1])
    const start = idx + 4
    if (buf.length < start + len) break
    const msg = JSON.parse(buf.subarray(start, start + len).toString('utf8'))
    buf = buf.subarray(start + len)

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          capabilities: {
            textDocumentSync: 1,
            definitionProvider: true,
            referencesProvider: true,
          },
        },
      })
      // 模拟严格 LSP 发出反向请求，验证客户端会正常回复
      send({
        jsonrpc: '2.0',
        id: reverseReqId++,
        method: 'workspace/configuration',
        params: { items: [{ section: 'mock' }] },
      })
    } else if (msg.method === 'textDocument/didOpen') {
      publishForText(msg.params.textDocument.uri, msg.params.textDocument.text)
    } else if (msg.method === 'textDocument/didChange') {
      const text = msg.params.contentChanges?.[0]?.text ?? ''
      publishForText(msg.params.textDocument.uri, text)
    } else if (msg.method === 'textDocument/definition') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [{
          uri: msg.params.textDocument.uri,
          range: {
            start: { line: 0, character: 9 },
            end: { line: 0, character: 14 },
          },
        }],
      })
    } else if (msg.method === 'textDocument/references') {
      const uri = msg.params.textDocument.uri
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [
          { uri, range: { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } } },
          { uri, range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } } },
          { uri, range: { start: { line: 2, character: 0 }, end: { line: 2, character: 5 } } },
        ],
      })
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null })
    } else if (msg.method === 'exit') {
      process.exit(0)
    }
  }
})
`
  await writeFile(serverPath, script, 'utf8')
  return serverPath
}

test('fast-diagnostics 准确识别 JSON / JS 报错并在文件合法时返回空数组', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-fast-'))
  try {
    const goodJs = path.join(dir, 'ok.mjs')
    const badJs = path.join(dir, 'bad.mjs')
    const goodJson = path.join(dir, 'ok.json')
    const badJson = path.join(dir, 'bad.json')
    const docMd = path.join(dir, 'note.md')

    await writeFile(goodJs, 'export const value = 1 + 2\n', 'utf8')
    await writeFile(badJs, 'export const broken = (\n', 'utf8')
    await writeFile(goodJson, '{"a": 1}\n', 'utf8')
    await writeFile(badJson, '{\n  "a": \n}\n', 'utf8')
    await writeFile(docMd, '# hello\n', 'utf8')

    const resGoodJs = await runFastDiagnostics(goodJs)
    assert.equal(resGoodJs.checker, 'node --check')
    assert.deepEqual(resGoodJs.diagnostics, [])

    const resBadJs = await runFastDiagnostics(badJs)
    assert.equal(resBadJs.checker, 'node --check')
    assert.equal(resBadJs.diagnostics.length, 1)
    assert.equal(resBadJs.diagnostics[0].severity, 'error')
    assert.match(resBadJs.diagnostics[0].message, /SyntaxError/i)

    const resGoodJson = await runFastDiagnostics(goodJson)
    assert.equal(resGoodJson.checker, 'json')
    assert.deepEqual(resGoodJson.diagnostics, [])

    const resBadJson = await runFastDiagnostics(badJson)
    assert.equal(resBadJson.checker, 'json')
    assert.equal(resBadJson.diagnostics.length, 1)
    assert.equal(resBadJson.diagnostics[0].severity, 'error')

    const resMd = await runFastDiagnostics(docMd)
    assert.equal(resMd.checker, 'none')
    assert.deepEqual(resMd.diagnostics, [])

    // 验证 tsc 解析器只保留目标文件报错
    const tscOut = [
      'src/other.ts(1,1): error TS2304: Cannot find name "x".',
      'src/target.ts(12,5): error TS2322: Type "string" is not assignable to type "number".',
    ].join('\n')
    const parsed = parseTscDiagnostics(tscOut, dir, path.join(dir, 'src', 'target.ts'))
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].line, 12)
    assert.equal(parsed[0].column, 5)
    assert.equal(parsed[0].code, 'TS2322')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LspMessageParser 正确处理分片与多字节 UTF-8 帧', () => {
  const received = []
  const parser = new LspMessageParser((m) => received.push(m))
  const frame1 = encodeLspMessage({ jsonrpc: '2.0', id: 1, result: { text: '你好世界🚀' } })
  const frame2 = encodeLspMessage({ jsonrpc: '2.0', method: 'ping', params: { ok: true } })
  const combined = Buffer.concat([frame1, frame2])

  // 故意按 7 字节切分，跨 UTF-8 边界与头尾边界
  for (let i = 0; i < combined.length; i += 7) {
    parser.push(combined.subarray(i, i + 7))
  }
  assert.equal(received.length, 2)
  assert.equal(received[0].result.text, '你好世界🚀')
  assert.equal(received[1].method, 'ping')
})

test('coding-diagnostics 与真实 stdio Mock LSP 协同：工具 schema、definition/references、PTC 批量改后诊断与无错零输出', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-'))
  const disposers = []
  try {
    const serverScript = await createMockLspServer(dir)
    const sampleFile = path.join(dir, 'sample.mocklang')
    await writeFile(sampleFile, 'function hello() {}\nhello()\nhello()\n', 'utf8')

    const manager = new LspManager({
      servers: [{
        id: 'mocklang',
        extensions: new Set(['.mocklang']),
        rootMarkers: ['.git'],
        ecosystem: 'global',
        candidates: [{ bin: process.execPath, args: [serverScript] }],
      }],
      idleTtlMs: 0,
    })
    disposers.push(() => manager.dispose())

    const toolsMap = new Map()
    const listeners = new Map()

    const ctx = {
      tools: {
        register(def) {
          assertDshJsonSchema(def.parameters, `${def.name}.parameters`)
          assertDshJsonSchema(def.output.schema, `${def.name}.output.schema`)
          assert.equal(def.isConcurrencySafe?.({}), true, `${def.name} should be concurrency-safe`)
          toolsMap.set(def.name, def)
          return () => toolsMap.delete(def.name)
        },
        get(name) {
          return toolsMap.get(name)
        },
      },
      workingDirectory: {
        async ensure() { return dir },
      },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
      },
      logger: { warn: () => {}, error: () => {} },
    }

    applyDiagnostics(ctx, { lspManager: manager, postEditTimeoutMs: 2000 })

    assert.deepEqual([...toolsMap.keys()].sort(), ['lsp_definition', 'lsp_diagnostics', 'lsp_references'])
    // 0.3.0：工具说明段随工具一起注册（guidance），不再单独调 systemPrompt.section()。
    const guidance = toolsMap.get('lsp_diagnostics').guidance
    assert.equal(guidance?.section, 'tool:lsp')
    assert.equal(guidance?.order, 'TOOL_LSP', '宿主已集中分配 TOOL_LSP 段位')
    assert.match(String(guidance?.text), /lsp_definition/u)

    const fakeExec = { agent: { id: 'a1' } }

    // 1. 正常文件 -> lsp_diagnostics 返回空数组
    const cleanDiag = await toolsMap.get('lsp_diagnostics').execute({ file_path: 'sample.mocklang' }, fakeExec)
    assert.equal(cleanDiag.available, true)
    assert.equal(cleanDiag.server, 'lsp:mocklang')
    assert.deepEqual(cleanDiag.diagnostics, [])

    // 2. lsp_definition（1-based -> 0-based -> 1-based）
    const defRes = await toolsMap.get('lsp_definition').execute({ file_path: 'sample.mocklang', line: 2, character: 1 }, fakeExec)
    assert.equal(defRes.available, true)
    assert.equal(defRes.locations.length, 1)
    assert.equal(defRes.locations[0].line, 1)
    assert.equal(defRes.locations[0].column, 10)
    assert.match(defRes.locations[0].preview, /function hello/)

    // 3. lsp_references（含 max_results 截断）
    const refRes = await toolsMap.get('lsp_references').execute({
      file_path: 'sample.mocklang',
      line: 1,
      character: 10,
      max_results: 2,
    }, fakeExec)
    assert.equal(refRes.available, true)
    assert.equal(refRes.total, 3)
    assert.equal(refRes.truncated, true)
    assert.equal(refRes.locations.length, 2)

    // 4. 改坏文件后走 PTC post-execute 合批流程：
    //    嵌套 edit 阶段不吐任何上下文，直到外层 run_code 结束才吐出 1 条精准 notice
    await writeFile(sampleFile, 'function hello() {}\nconst x = SYNTAX_BAD\n', 'utf8')
    const postExec = listeners.get('tools/post-execute')[0]

    const nestedDecision = await postExec(
      { name: 'edit', parent: Symbol('ptc'), rootCallId: 'call-1', agent: fakeExec.agent },
      { isError: false, value: { path: sampleFile, before: '', after: '' } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(nestedDecision.additionalContexts, undefined, '嵌套 edit 不应在 run_code 中途注入瞬时诊断')

    const outerDecision = await postExec(
      { name: 'run_code', rootCallId: 'call-1', agent: fakeExec.agent },
      { isError: false, value: { logs: [] } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(outerDecision.additionalContexts?.length, 1)
    const notice = outerDecision.additionalContexts[0]
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'coding-next-diagnostics')
    assert.equal(notice.source.form, 'notice')
    assert.match(notice.content[0].text, /SYNTAX_BAD/)
    assert.match(notice.content[0].text, /MOCK001/)

    // 5. 修复文件后再跑一次 run_code -> 零额外上下文（无错零输出）
    await writeFile(sampleFile, 'function hello() {}\nconst x = 42\n', 'utf8')
    await postExec(
      { name: 'edit', parent: Symbol('ptc'), rootCallId: 'call-2', agent: fakeExec.agent },
      { isError: false, value: { path: sampleFile, before: '', after: '' } },
      async () => ({ kind: 'accept' }),
    )
    const cleanOuter = await postExec(
      { name: 'run_code', rootCallId: 'call-2', agent: fakeExec.agent },
      { isError: false, value: { logs: [] } },
      async () => ({ kind: 'accept' }),
    )
    assert.equal(cleanOuter.additionalContexts, undefined, '无错误时不应注入任何上下文')

    // 6. 无 LSP 覆盖的 .json 文件 -> lsp_diagnostics 自动回退到 3A fast:json
    const brokenJson = path.join(dir, 'broken.json')
    await writeFile(brokenJson, '{"bad": }\n', 'utf8')
    const fallbackDiag = await toolsMap.get('lsp_diagnostics').execute({ file_path: brokenJson }, fakeExec)
    assert.equal(fallbackDiag.available, true)
    assert.equal(fallbackDiag.server, 'fast:json')
    assert.equal(fallbackDiag.diagnostics.length, 1)

    // 7. extractModifiedPaths 正确跳过 apply_patch 中的 delete 操作、保留 add/update/move 目标
    const extracted = extractModifiedPaths('apply_patch', {
      isError: false,
      value: {
        operations: [
          { kind: 'add', path: '/a.js', status: 'completed' },
          { kind: 'delete', path: '/b.js', status: 'completed' },
          { kind: 'move', path: '/c.js', destination: '/d.js', status: 'completed' },
          { kind: 'update', path: '/e.js', status: 'failed' },
        ],
      },
    })
    assert.deepEqual(extracted, ['/a.js', '/d.js'])
    assert.equal(formatPostEditNotice([]), undefined)
  } finally {
    for (const dispose of disposers) {
      await dispose()
    }
    await rm(dir, { recursive: true, force: true })
  }
})
