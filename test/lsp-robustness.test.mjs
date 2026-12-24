// LSP 健壮性回归：
// 1) pull 诊断超时/中止时，不能把“编辑前的缓存”当作最新诊断返回（旧错误会回魂、新错误会被掩盖）；
// 2) 服务端反向请求不能一律回 result:null —— 不同方法有不同的返回契约，未知方法要回 -32601。
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { LspClient } from '../lsp-client.js'

/** 写一个带 pull 诊断能力的 mock LSP；HANG_PULL 时对 pull 请求永不应答。 */
async function createPullServer(dir) {
  const serverPath = path.join(dir, 'mock-pull-server.mjs')
  const script = `
const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')
let buf = Buffer.alloc(0)
const docs = new Map()

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]))
}
function diagnostic(message) {
  return {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    severity: 1,
    code: 'MOCK_PULL',
    source: 'mock-pull',
    message,
  }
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
            diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false },
          },
        },
      })
    } else if (msg.method === 'textDocument/didOpen') {
      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text)
    } else if (msg.method === 'textDocument/didChange') {
      docs.set(msg.params.textDocument.uri, msg.params.contentChanges?.[0]?.text ?? '')
    } else if (msg.method === 'textDocument/diagnostic') {
      const uri = msg.params.textDocument.uri
      const text = docs.get(uri) ?? ''
      if (text.includes('HANG_PULL')) continue
      const items = text.includes('SYNTAX_BAD') ? [diagnostic('SYNTAX_BAD from pull')] : []
      send({ jsonrpc: '2.0', id: msg.id, result: { kind: 'full', items } })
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

/** 写一个同时会 push 的 pull 服务器：HANG_PULL 时忽略 pull，但稍后推一份新诊断。 */
async function createPullAndPushServer(dir) {
  const serverPath = path.join(dir, 'mock-pull-push-server.mjs')
  const script = `
const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')
let buf = Buffer.alloc(0)
const docs = new Map()

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]))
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
            diagnosticProvider: { interFileDependencies: false, workspaceDiagnostics: false },
          },
        },
      })
    } else if (msg.method === 'textDocument/didOpen') {
      docs.set(msg.params.textDocument.uri, msg.params.textDocument.text)
    } else if (msg.method === 'textDocument/didChange') {
      const uri = msg.params.textDocument.uri
      const text = msg.params.contentChanges?.[0]?.text ?? ''
      docs.set(uri, text)
      if (text.includes('PUSH_FRESH')) {
        const pushLater = () => send({
          jsonrpc: '2.0',
          method: 'textDocument/publishDiagnostics',
          params: {
            uri,
            diagnostics: [{
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } },
              severity: 1,
              message: 'fresh push after change',
            }],
          },
        })
        setTimeout(pushLater, 25)
      }
    } else if (msg.method === 'textDocument/diagnostic') {
      const uri = msg.params.textDocument.uri
      const text = docs.get(uri) ?? ''
      // SYNTAX_BAD 那次正常回 full（用于建立旧缓存）；之后的编辑一律忽略 pull，
      // 模拟拉取超时，只能靠同步到达的 publishDiagnostics。
      if (text.includes('SYNTAX_BAD')) {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            kind: 'full',
            items: [{
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
              severity: 1,
              message: 'stale error from pull',
            }],
          },
        })
      }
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

test('LSP pull 超时：不返回编辑前缓存诊断，旧代码会回魂旧错误', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-pull-'))
  const file = path.join(dir, 'sample.mock')
  const client = new LspClient({
    serverId: 'mock-pull',
    rootDir: dir,
    command: process.execPath,
    args: [await createPullServer(dir)],
  })
  try {
    await writeFile(file, 'SYNTAX_BAD here\n', 'utf8')
    const first = await client.getDiagnostics(file, { waitMs: 1_000, settleMs: 20 })
    assert.equal(first.length, 1)
    assert.match(first[0].message, /SYNTAX_BAD from pull/u)

    // 编辑：错误已修掉（内容不再含 SYNTAX_BAD），但服务器这次对 pull 永不应答。
    await writeFile(file, 'HANG_PULL after fix\n', 'utf8')
    await assert.rejects(
      () => client.getDiagnostics(file, { waitMs: 120, settleMs: 10 }),
      /timed out after 120ms/u,
      'pull 失败后必须明确失败，而不是把编辑前的 SYNTAX_BAD 旧缓存当作最新诊断返回',
    )
  } finally {
    await client.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('LSP pull 期间 abort：立即拒绝，不回退旧缓存', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-abort-'))
  const file = path.join(dir, 'sample.mock')
  const client = new LspClient({
    serverId: 'mock-pull',
    rootDir: dir,
    command: process.execPath,
    args: [await createPullServer(dir)],
  })
  try {
    await writeFile(file, 'SYNTAX_BAD here\n', 'utf8')
    const first = await client.getDiagnostics(file, { waitMs: 1_000, settleMs: 20 })
    assert.equal(first.length, 1)

    await writeFile(file, 'HANG_PULL after fix\n', 'utf8')
    const ac = new AbortController()
    const pending = client.getDiagnostics(file, { waitMs: 5_000, settleMs: 10, signal: ac.signal })
    setTimeout(() => ac.abort(), 30)
    await assert.rejects(() => pending, /aborted/u, 'abort 必须向外拒绝；旧代码会解析为编辑前的缓存')
  } finally {
    await client.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('LSP pull 失败但同时收到本次同步后的 publishDiagnostics：可用新鲜推送兜底', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-pushfallback-'))
  const file = path.join(dir, 'sample.mock')
  const client = new LspClient({
    serverId: 'mock-pull-push',
    rootDir: dir,
    command: process.execPath,
    args: [await createPullAndPushServer(dir)],
  })
  try {
    await writeFile(file, 'SYNTAX_BAD here\n', 'utf8')
    const first = await client.getDiagnostics(file, { waitMs: 1_000, settleMs: 20 })
    assert.equal(first.length, 1)

    // 编辑后 pull 被忽略；25ms 后服务器推来新诊断。等待期间收到的新推送应被采用。
    await writeFile(file, 'PUSH_FRESH after fix\n', 'utf8')
    const fresh = await client.getDiagnostics(file, { waitMs: 300, settleMs: 20 })
    assert.equal(fresh.length, 1)
    assert.equal(fresh[0].message, 'fresh push after change')
  } finally {
    await client.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('LSP push-only：改后超时没有新推送时，也不返回上一版缓存', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-pushstale-'))
  const serverPath = path.join(dir, 'mock-push-server.mjs')
  await writeFile(serverPath, `
const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')
let buf = Buffer.alloc(0)
function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]))
}
function publish(uri, text) {
  if (text.includes('HANG_PUSH')) return
  const items = text.includes('SYNTAX_BAD')
    ? [{
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        severity: 1,
        message: 'push-only error',
      }]
    : []
  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: items } })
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
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1 } } })
    } else if (msg.method === 'textDocument/didOpen') {
      publish(msg.params.textDocument.uri, msg.params.textDocument.text)
    } else if (msg.method === 'textDocument/didChange') {
      publish(msg.params.textDocument.uri, msg.params.contentChanges?.[0]?.text ?? '')
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null })
    } else if (msg.method === 'exit') {
      process.exit(0)
    }
  }
})
`, 'utf8')

  const file = path.join(dir, 'sample.mock')
  const client = new LspClient({
    serverId: 'mock-push',
    rootDir: dir,
    command: process.execPath,
    args: [serverPath],
  })
  try {
    await writeFile(file, 'SYNTAX_BAD here\n', 'utf8')
    const first = await client.getDiagnostics(file, { waitMs: 1_000, settleMs: 20 })
    assert.equal(first.length, 1)

    await writeFile(file, 'HANG_PUSH after fix\n', 'utf8')
    await assert.rejects(
      () => client.getDiagnostics(file, { waitMs: 120, settleMs: 10 }),
      /did not publish fresh diagnostics/u,
      '改后没等到新推送时，上一版内容的旧错误不应被当成最新诊断',
    )
  } finally {
    await client.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})

test('服务端反向请求：按 LSP 返回契约回复，未知方法回 -32601 而不是 result:null', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-lsp-reverse-'))
  const outFile = path.join(dir, 'reverse-results.json')
  const serverPath = path.join(dir, 'mock-reverse-server.mjs')
  await writeFile(serverPath, `
import { writeFileSync } from 'node:fs'
const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')
let buf = Buffer.alloc(0)
const results = {}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8')
  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]))
}
const requests = [
  { id: 9000, method: 'workspace/configuration', params: { items: [{ section: 'a' }, { section: 'b' }] } },
  { id: 9001, method: 'workspace/workspaceFolders' },
  { id: 9002, method: 'workspace/applyEdit', params: { edit: { changes: {} } } },
  { id: 9003, method: 'window/showDocument', params: { uri: 'https://example.invalid/doc' } },
  { id: 9004, method: 'client/registerCapability', params: { registrations: [] } },
  { id: 9005, method: 'window/workDoneProgress/create', params: { token: 't1' } },
  { id: 9006, method: 'window/showMessageRequest', params: { type: 1, message: 'hi', actions: [] } },
  { id: 9007, method: 'workspace/semanticTokens/refresh' },
  { id: 9008, method: 'custom/unknownRequest', params: {} },
]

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
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1 } } })
      for (const request of requests) send({ jsonrpc: '2.0', ...request })
    } else if (msg.id !== undefined && msg.method === undefined) {
      results[msg.id] = 'error' in msg
        ? { hasResult: 'result' in msg, error: msg.error }
        : { hasResult: 'result' in msg, result: msg.result }
      writeFileSync(process.argv[2], JSON.stringify(results))
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null })
    } else if (msg.method === 'exit') {
      process.exit(0)
    }
  }
})
`, 'utf8')

  const client = new LspClient({
    serverId: 'mock-reverse',
    rootDir: dir,
    command: process.execPath,
    args: [serverPath, outFile],
  })
  try {
    await client.start()
    const expectedIds = [9000, 9001, 9002, 9003, 9004, 9005, 9006, 9007, 9008]
    let results = {}
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      try {
        results = JSON.parse(await readFile(outFile, 'utf8'))
      } catch {
        results = {}
      }
      if (expectedIds.every((id) => results[id] !== undefined)) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.deepEqual(
      expectedIds.filter((id) => results[id] === undefined),
      [],
      `服务器还没收齐反向请求的响应：${JSON.stringify(results)}`,
    )

    // 1) workspace/configuration 仍然按 items 数量逐项回 {}。
    assert.deepEqual(results[9000], { hasResult: true, result: [{}, {}] })
    // 2) workspace/workspaceFolders 声明了支持，必须给出已上报的文件夹而不是 null。
    const folders = results[9001].result
    assert.ok(Array.isArray(folders) && folders.length === 1, `workspaceFolders 应为数组：${JSON.stringify(results[9001])}`)
    assert.match(folders[0].uri, /^file:\/\//u)
    assert.equal(folders[0].name, path.basename(dir))
    // 3) applyEdit：不应用编辑的明确结果；不是 null。
    assert.equal(results[9002].hasResult, true)
    assert.equal(results[9002].result.applied, false)
    assert.equal(typeof results[9002].result.failureReason, 'string')
    // 4) showDocument：要 {success}，不是 null。
    assert.deepEqual(results[9003].result, { success: false })
    // 5) 合法结果为 null 的请求保持 null。
    for (const id of [9004, 9005, 9006, 9007]) {
      assert.deepEqual(results[id], { hasResult: true, result: null }, `id ${id} 应回 result:null`)
    }
    // 6) 未知方法：JSON-RPC MethodNotFound，不能伪装成 result:null 成功。
    assert.equal(results[9008].hasResult, false)
    assert.equal(results[9008].error.code, -32601)
    assert.match(results[9008].error.message, /custom\/unknownRequest/u)
  } finally {
    await client.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
