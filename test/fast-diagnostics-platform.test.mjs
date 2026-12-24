/**
 * 快速诊断的外部工具回归：
 *   1. Python 语法检查不能写 `__pycache__`；
 *   2. JSON 诊断不能把 BOM / JSONC（tsconfig 等）误报为语法错误；
 *   3. Windows 下项目路径含空格时，`.cmd` shim（tsc、LSP 可执行文件）仍必须可启动。
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runFastDiagnostics } from '../fast-diagnostics.js'
import { LspManager } from '../lsp-client.js'

test('Python 语法快检不生成 __pycache__，且仍能报出语法错误', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-py-'))
  try {
    const okFile = path.join(dir, 'ok.py')
    const badFile = path.join(dir, 'bad.py')
    await writeFile(okFile, 'def f():\n    return 1\n', 'utf8')
    await writeFile(badFile, 'def f():\n    return (1\n', 'utf8')

    const ok = await runFastDiagnostics(okFile)
    if (ok.checker === 'none') {
      t.skip('本机没有可用的 Python 解释器')
      return
    }
    assert.deepEqual(ok.diagnostics, [], `合法 Python 文件不应有诊断：${JSON.stringify(ok.diagnostics)}`)
    const entries = await readdir(dir)
    assert.ok(!entries.includes('__pycache__'), `语法快检不应在工作区生成 __pycache__（实际：${entries.join(', ')}）`)

    const bad = await runFastDiagnostics(badFile)
    assert.ok(bad.diagnostics.length > 0, '语法错误必须报出诊断')
    assert.equal(bad.diagnostics[0].line, 2)
    if (bad.checker === 'py_compile') assert.match(bad.diagnostics[0].message, /SyntaxError/u)
    const entriesAfterBad = await readdir(dir)
    assert.ok(!entriesAfterBad.includes('__pycache__'), '报错路径也不应生成 __pycache__')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('JSON 快检忽略 UTF-8 BOM，并把 tsconfig 等 JSONC 文件当作合法', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next-json-'))
  try {
    const bom = path.join(dir, 'bom.json')
    await writeFile(bom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a": 1}\n', 'utf8')]))
    const bomResult = await runFastDiagnostics(bom)
    assert.equal(bomResult.checker, 'json')
    assert.deepEqual(bomResult.diagnostics, [], '带 BOM 的合法 JSON 不应报错')

    const tsconfig = path.join(dir, 'tsconfig.json')
    await writeFile(tsconfig, '{\n  // 注释是 tsconfig 的合法写法\n  "compilerOptions": {},\n}\n', 'utf8')
    const tsconfigResult = await runFastDiagnostics(tsconfig)
    assert.equal(tsconfigResult.checker, 'json')
    assert.deepEqual(tsconfigResult.diagnostics, [], 'tsconfig.json 的注释/尾逗号不应被当成 JSON 语法错误')

    const broken = path.join(dir, 'broken.json')
    await writeFile(broken, '{"a": }\n', 'utf8')
    const brokenResult = await runFastDiagnostics(broken)
    assert.equal(brokenResult.checker, 'json')
    assert.equal(brokenResult.diagnostics.length, 1, '真正的 JSON 语法错误仍须报出')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Windows：项目路径含空格时 tsc.cmd 仍由快速诊断运行', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next tsc spaced '))
  try {
    const binDir = path.join(dir, 'node_modules', '.bin')
    const srcDir = path.join(dir, 'src')
    await mkdir(binDir, { recursive: true })
    await mkdir(srcDir, { recursive: true })
    await writeFile(path.join(dir, 'tsconfig.json'), '{}\n', 'utf8')
    const target = path.join(srcDir, 'a.ts')
    await writeFile(target, 'export const a: number = 1\n', 'utf8')
    await writeFile(
      path.join(binDir, 'tsc.cmd'),
      '@echo off\r\necho src/a.ts(1,1): error TS1005: \';\' expected.\r\nexit /b 1\r\n',
      'utf8',
    )

    const result = await runFastDiagnostics(target)
    assert.equal(result.checker, 'tsc')
    assert.equal(result.diagnostics.length, 1, `tsc.cmd 没有真正执行（诊断：${JSON.stringify(result.diagnostics)}）`)
    assert.equal(result.diagnostics[0].code, 'TS1005')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** 极简 stdio Mock LSP：启动后对含 SYNTAX_BAD 的文件发布一条诊断。 */
function mockLspSource() {
  return [
    "const DELIM = Buffer.from('\\r\\n\\r\\n', 'ascii')",
    'let buf = Buffer.alloc(0)',
    'function send(msg) {',
    "  const body = Buffer.from(JSON.stringify(msg), 'utf8')",
    "  process.stdout.write(Buffer.concat([Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii'), body]))",
    '}',
    'function publish(uri, text) {',
    '  const diagnostics = []',
    '  const lines = text.split(/\\r?\\n/)',
    '  for (let i = 0; i < lines.length; i++) {',
    "    const col = lines[i].indexOf('SYNTAX_BAD')",
    '    if (col !== -1) diagnostics.push({ range: { start: { line: i, character: col }, end: { line: i, character: col + 10 } }, severity: 1, code: "MOCK", source: "mock", message: "mock error" })',
    '  }',
    "  send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } })",
    '}',
    "process.stdin.on('data', (chunk) => {",
    '  buf = Buffer.concat([buf, chunk])',
    '  while (true) {',
    "    const idx = buf.indexOf(DELIM)",
    '    if (idx === -1) break',
    "    const header = buf.subarray(0, idx).toString('ascii')",
    '    const m = header.match(/Content-Length:\\s*(\\d+)/i)',
    '    if (!m) { buf = buf.subarray(idx + 4); continue }',
    '    const len = Number(m[1])',
    '    const start = idx + 4',
    '    if (buf.length < start + len) break',
    "    const msg = JSON.parse(buf.subarray(start, start + len).toString('utf8'))",
    '    buf = buf.subarray(start + len)',
    "    if (msg.method === 'initialize') {",
    "      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1 } } })",
    "    } else if (msg.method === 'textDocument/didOpen') {",
    '      publish(msg.params.textDocument.uri, msg.params.textDocument.text)',
    "    } else if (msg.method === 'textDocument/didChange') {",
    "      publish(msg.params.textDocument.uri, msg.params.contentChanges?.[0]?.text ?? '')",
    "    } else if (msg.method === 'shutdown') {",
    "      send({ jsonrpc: '2.0', id: msg.id, result: null })",
    "    } else if (msg.method === 'exit') {",
    '      process.exit(0)',
    '    }',
    '  }',
    '})',
  ].join('\n')
}

test('Windows：含空格的目录下的 .cmd 语言服务器仍能被 LspManager 启动', { skip: process.platform !== 'win32' }, async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'coding-next lsp spaced '))
  let manager = new LspManager({ idleTtlMs: 0 })
  try {
    await writeFile(path.join(dir, 'mock-lsp-server.mjs'), mockLspSource(), 'utf8')
    const shim = path.join(dir, 'mock-lsp.cmd')
    await writeFile(shim, '@echo off\r\nnode "%~dp0mock-lsp-server.mjs" %*\r\n', 'utf8')
    const sample = path.join(dir, 'sample.mocklang')
    await writeFile(sample, 'const x = SYNTAX_BAD\n', 'utf8')

    manager = new LspManager({
      servers: [{
        id: 'mocklang',
        extensions: new Set(['.mocklang']),
        rootMarkers: ['.git'],
        ecosystem: 'global',
        candidates: [{ bin: shim, args: ['--stdio'] }],
      }],
      idleTtlMs: 0,
    })
    const client = await manager.clientForFile(sample)
    assert.ok(client, '.cmd 语言服务器启动失败（含空格的 shim 路径没有被正确引用）')
    const diagnostics = await client.getDiagnostics(sample, { waitMs: 3000 })
    assert.equal(diagnostics.length, 1)
    assert.equal(diagnostics[0].message, 'mock error')
  } finally {
    await manager.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true })
  }
})
