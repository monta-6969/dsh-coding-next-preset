#!/usr/bin/env node
/**
 * 真实加载冒烟：用「运行中的 DSH 安装」里的真实 0.3.0-rc.1 模块把本包的宿主半边
 * 挂起来，确认它不是只在 mock 里成立。
 *
 * 普通 node 读不到 asar，必须用 DSH 自带的 Electron 以 Node 模式跑：
 *
 *   $env:ELECTRON_RUN_AS_NODE = '1'
 *   & "C:\Users\mota\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" `
 *       "scripts\smoke-host.cjs"
 *
 * 可用 DSH_INSTALL_ROOT 覆盖安装目录（默认 `%LOCALAPPDATA%\Programs\DeepSeek Harness`）。
 *
 * 覆盖范围：
 *   A. cordis.patch.yml：真实 Loader 的 YAML 方言解析 + 真实 Include patch 应用；
 *   B. 预设定义：通过真实 agent-presets 注册表的 entryListProblem() 校验，行包名全部可解析，
 *      行 config 通过各包真实 Config 校验；
 *   C. 真实 Cordis 图：dsh-system-prompt + dsh-tools + 全局 native root 上挂
 *      prompts / runtime-context-trim / coding-surface / coding-diagnostics；
 *   D. 组装一次真实系统提示词：persona、遮蔽段、LSP guidance、运行时上下文抑制、
 *      工具列表（白名单工具在、全局非编码工具被 deny）；
 *   E. 设置页宿主半边 index.js：三条真实 WebServer 形状的路由 + 拒绝路径；
 *   F. prompts / t3code-compaction 的 Config 能被真实 schemastery 重建（设置页表单前提）。
 */
'use strict'

const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')
const INSTALL_ROOT = process.env.DSH_INSTALL_ROOT
  ?? path.join(process.env.LOCALAPPDATA ?? 'C:\\Users\\mota\\AppData\\Local', 'Programs', 'DeepSeek Harness')
const ASAR_DSH = path.join(INSTALL_ROOT, 'resources', 'app.asar', 'dsh')
const load = name => require(path.join(ASAR_DSH, 'node_modules', '@deepseek-ai', name))
const loadLocal = rel => require(path.join(ROOT, rel))

let failures = 0
function ok(label, detail) {
  console.log(`  ok  ${label}${detail ? ` — ${detail}` : ''}`)
}
function bad(label, error) {
  failures += 1
  console.error(`  FAIL ${label}`)
  console.error(String(error && error.stack ? error.stack : error).split('\n').map(line => `       ${line}`).join('\n'))
}
async function check(label, task) {
  try {
    const detail = await task()
    ok(label, typeof detail === 'string' ? detail : undefined)
  } catch (error) {
    bad(label, error)
  }
}

/** 行插件名 → 真实包模块（`@deepseek-ai/` 前缀的包都在安装目录里）。 */
function loadRowPackage(name) {
  assert.ok(name.startsWith('@deepseek-ai/'), `非 DSH 包：${name}`)
  return load(name.slice('@deepseek-ai/'.length))
}

/** schemastery Config 实例可调用；标准 schema 走 `~standard`。 */
function validateConfig(schema, value) {
  if (typeof schema === 'function') return schema(value)
  if (schema && typeof schema['~standard']?.validate === 'function') return schema['~standard'].validate(value)
  throw new Error('Config 既不可调用也没有 ~standard 校验')
}

async function main() {
  console.log(`DSH 安装：${ASAR_DSH}`)

  // ── A. patch 文件 ───────────────────────────────────────────────────────────
  let rows
  await check('A1 cordis.patch.yml 用真实 Loader 方言解析并应用 patch', () => {
    const include = load('cordis-plugin-include')
    const patches = include.parseEntryYaml(readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8'))
    assert.ok(Array.isArray(patches), '顶层必须是 patch 数组')
    const warnings = []
    const applied = include.applyEntryPatches([], patches, (format, ...args) => warnings.push([format, ...args]))
    assert.deepEqual(warnings, [], `patch 应用出现告警：${JSON.stringify(warnings)}`)
    rows = applied.data
    const ids = rows.map(row => row.id)
    for (const id of ['coding-next-prompts', 'coding-next-settings', 'preset-native-next']) {
      assert.ok(ids.includes(id), `缺少插入行 ${id}`)
    }
    return `${rows.length} 个插入行`
  })

  const byId = new Map((rows ?? []).filter(row => row && typeof row.id === 'string').map(row => [row.id, row]))
  const presetRow = byId.get('preset-native-next')
  const presetPlugins = presetRow?.config?.plugins ?? []
  const flattenedRows = []
  const flatten = list => {
    for (const row of list) {
      flattenedRows.push(row)
      if (row.group === true && Array.isArray(row.config)) flatten(row.config)
    }
  }
  flatten(presetPlugins)

  // ── B. 预设定义与行包名/配置 ────────────────────────────────────────────────
  await check('B1 预设定义通过真实 agent-presets 注册表校验', () => {
    const registry = load('dsh-agent-preset-registry')
    const problem = registry.entryListProblem(presetPlugins)
    assert.equal(problem, undefined, problem)
    return `${presetPlugins.length} 行`
  })

  await check('B2 预设的每一行包名都能在安装里解析', () => {
    const local = []
    for (const row of flattenedRows) {
      const name = row.name
      assert.equal(typeof name, 'string', `行 ${row.id ?? '?'} 没有 name`)
      if (name === 'cordis:group') continue
      if (name.startsWith('dsh-coding-next-preset/')) {
        const rel = name.slice('dsh-coding-next-preset/'.length)
        loadLocal(rel)
        local.push(rel)
        continue
      }
      loadRowPackage(name)
    }
    return `本地入口 ${local.length} 个：${local.join(', ')}`
  })

  await check('B3 每一行 config 通过各包真实的 Config 校验', () => {
    const checked = []
    for (const row of flattenedRows) {
      const name = row.name
      if (name === 'cordis:group' || name.startsWith('dsh-coding-next-preset/')) continue
      const mod = loadRowPackage(name)
      const schema = mod.Config ?? mod.default?.Config
      if (schema === undefined) continue
      const parsed = validateConfig(schema, row.config ?? {})
      assert.ok(parsed !== undefined && parsed !== false, `行 ${row.id} 的 config 未通过 ${name} 的 Config`)
      checked.push(row.id ?? name)
    }
    return `${checked.length} 行：${checked.join(', ')}`
  })

  await check('B4 预设行的 @deepseek-ai/dsh-agent-preset.Config 接受整份预设', () => {
    const AgentPreset = load('dsh-agent-preset').default
    const parsed = validateConfig(AgentPreset.Config, presetRow.config)
    assert.equal(parsed.id, 'native-next')
    assert.ok(Array.isArray(parsed.plugins))
  })

  // ── F（提前做，纯数据）：Config 与 schemastery 重建 ─────────────────────────
  const promptsModule = loadLocal('prompts.js')
  const t3Module = loadLocal('t3code-compaction.js')

  await check('F1 prompts 的 Config 仍能被真实 schemastery 重建（设置页表单前提）', () => {
    const z = load('schemastery')
    const validated = promptsModule.Config['~standard'].validate({ persona: 'P', codingPrefs: 'C' })
    assert.equal(validated.value.persona, 'P')
    const defaults = promptsModule.Config['~standard'].validate({})
    assert.equal(defaults.value.persona, promptsModule.DEFAULT_PERSONA)
    const rebuilt = new z(promptsModule.Config.toJSON())
    assert.equal(rebuilt.meta.volatile, true, '根节点必须保留 volatile，设置页才收字段')
    assert.ok(rebuilt.dict.persona && rebuilt.dict.codingPrefs, '重建后必须仍有 persona / codingPrefs')
    assert.equal(rebuilt.dict.persona.type, 'string')
  })

  await check('F2 t3code-compaction 的 Config 校验与默认值', () => {
    const validated = t3Module.Config['~standard'].validate({
      mode: 'auto',
      forceCompactTokens: 220000,
      turnCompactTokens: 170000,
      turnDeltaTokens: 20000,
    })
    assert.equal(validated.value.mode, 'auto')
    assert.equal(validated.value.forceCompactTokens, 220000)
    const badMode = t3Module.Config['~standard'].validate({ mode: 'sometimes' })
    assert.ok(Array.isArray(badMode.issues) && badMode.issues.length > 0, '非法 mode 必须报 issue')
  })

  // ── C/D. 真实 Cordis 图 ────────────────────────────────────────────────────
  const { Context } = load('cordis')
  const { SystemPrompt } = load('dsh-system-prompt')
  const { ToolsService } = load('dsh-tools')
  const nativeRegistry = load('dsh-tool-registry-native')
  const { createScope } = load('dsh-scope')

  const root = new Context()
  root.provide('sessionProjections', {
    async register(definition) {
      return { key: definition?.key, stateOf: () => undefined }
    },
    stateOf: () => undefined,
  })
  root.provide('agentPresets', { composedPreset: () => 'native-next' })

  const mount = async (ctx, plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    return fiber
  }

  await check('C1 真实 system-prompt / tools 服务启动，并选中全局 native root', async () => {
    await mount(root, SystemPrompt)
    await mount(root, ToolsService)
    await mount(root, nativeRegistry)
    const globals = root.tools.getAll()
    assert.ok(Array.isArray(globals))
    return `全局根注册表 ${globals.length} 个条目`
  })

  const toolDefinition = name => ({
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'ok' }] },
    execute: async () => ({}),
  })
  for (const name of ['read', 'write', 'web_search', 'subagent', 'todo_write']) {
    root.tools.register(toolDefinition(name))
  }

  const presetKey = { preset: 'native-next' }
  const agentKey = { agent: 'smoke' }
  const presetScope = createScope(root, presetKey)
  const agentScope = createScope(root, agentKey, { parent: presetKey })

  await check('C2 全局 section 与运行时上下文就位', async () => {
    // 设置页的 persona 行挂在 profile 层（等价于 root）。
    const validated = promptsModule.Config['~standard'].validate({})
    await mount(root, promptsModule, validated.value)
    // 可选上下文（应被 suppress）+ required 上下文（应保留）。
    root.systemPrompt.context({ name: 'sandbox:policy', order: 110, text: () => 'sandbox policy line' })
    root.systemPrompt.context({ name: 'coding-next:required-dir', order: 100, text: () => 'working directory line', required: true })
    return 'prompts + 2 个运行时上下文'
  })

  await check('C3 coding-surface 在真实 tools 服务上挂载并收敛工具面', async () => {
    await mount(presetScope.ctx, loadLocal('coding-surface.js'))
    const visible = root.tools.getAll(agentKey).map(definition => definition.name).sort()
    assert.deepEqual(
      visible,
      ['read', 'write'].sort(),
      `agent 可见工具不符合预期：${visible.join(', ')}`,
    )
  })

  await check('C4 coding-diagnostics 在真实 tools 服务上注册三个 LSP 工具', async () => {
    await mount(presetScope.ctx, loadLocal('coding-diagnostics.js'))
    const visible = root.tools.getAll(agentKey).map(definition => definition.name)
    for (const name of ['lsp_diagnostics', 'lsp_definition', 'lsp_references']) {
      assert.ok(visible.includes(name), `${name} 未注册`)
    }
    const lsp = root.tools.getAll(agentKey).find(definition => definition.name === 'lsp_diagnostics')
    assert.equal(lsp.guidance?.section, 'tool:lsp')
    assert.equal(lsp.guidance?.order, 'TOOL_LSP')
  })

  await check('C5 runtime-context-trim 在 preset 作用域抑制可选上下文', async () => {
    await mount(presetScope.ctx, loadLocal('runtime-context-trim.js'))
  })

  await check('D1 组装真实系统提示词：persona / 遮蔽 / LSP guidance / 工具面 / 上下文', async () => {
    const assembly = await root.systemPrompt.assemble({ scope: agentKey, agent: { ctx: agentKey } })
    const sectionByName = new Map(assembly.sections.map(section => [section.name, section]))

    const persona = sectionByName.get('coding-next:persona')
    assert.ok(persona, '缺少 coding-next:persona 段')
    assert.match(persona.text, /编码执行子代理/)

    const identity = sectionByName.get('harness:identity')
    assert.ok(identity === undefined || identity.text.trim() === '', `harness:identity 应被遮蔽，实际：${identity?.text}`)

    const lsp = sectionByName.get('tool:lsp')
    assert.ok(lsp, '缺少 tool:lsp guidance 段')
    assert.match(lsp.text, /lsp_definition/)

    const contextNames = assembly.contexts.map(context => context.name)
    assert.ok(!contextNames.includes('sandbox:policy'), `可选上下文应被抑制：${contextNames.join(', ')}`)
    assert.ok(contextNames.includes('coding-next:required-dir'), 'required 上下文必须保留')

    const toolNames = assembly.tools.map(tool => tool.name).sort()
    assert.ok(toolNames.includes('read'), 'read 必须在工具面里')
    assert.ok(toolNames.includes('lsp_diagnostics'), 'lsp_diagnostics 必须在工具面里')
    assert.ok(!toolNames.includes('web_search'), 'web_search 必须被 deny')
    assert.ok(!toolNames.includes('subagent'), 'subagent 必须被 deny')
    assert.ok(!toolNames.includes('todo_write'), 'todo_write 必须被 deny')
    return `工具 ${toolNames.length} 个 / 段 ${assembly.sections.length} 个 / 上下文 ${contextNames.length} 个`
  })

  await check('D2 晚注册的全局工具会被 tools/change 再次拦截', async () => {
    root.tools.register(toolDefinition('mcp_late_tool'))
    // tools/change 是同步 emit；再读一次即可。
    const names = root.tools.getAll(agentKey).map(definition => definition.name)
    assert.ok(!names.includes('mcp_late_tool'), `mcp_late_tool 未被拦截：${names.join(', ')}`)
  })

  await check('C6 切到 PTC 根后：条目只剩 run_code，SDK 绑定仍是白名单工具', async () => {
    const { PtcToolRegistry } = load('dsh-tool-registry-ptc')
    // 只给 PtcToolRegistry 需要的运行时形状；程序真正执行不在本冒烟范围内。
    presetScope.ctx.provide('ptcRuntime', {
      programFormat: 'ts',
      retainsState: false,
      sandboxMode: undefined,
      release: async () => {},
    })
    let registry
    await mount(presetScope.ctx, {
      name: 'smoke-ptc-root',
      inject: ['tools', 'systemPrompt', 'ptcRuntime'],
      apply: (ctx) => {
        registry = new PtcToolRegistry(ctx, { name: 'run_code', config: {} })
        registry.mountRoot()
      },
    })

    const entries = root.tools.getAll(agentKey).map(definition => definition.name)
    assert.deepEqual(entries, ['run_code'], `PTC 根的直调条目应只有 run_code，实际：${entries.join(', ')}`)

    // 0.3.0 里不带 scope 的 getAll() 仍读未绑定作用域的全局 native root，
    // 这正是 coding-surface 取全局工具名单的依据。
    const globals = root.tools.getAll().map(definition => definition.name)
    assert.ok(globals.includes('web_search'), `读不到全局工具名单：${globals.join(', ')}`)

    const bindings = registry.bindings(agentKey).map(definition => definition.name).sort()
    assert.ok(bindings.includes('read'), 'SDK 绑定里必须有 read')
    assert.ok(bindings.includes('lsp_diagnostics'), 'SDK 绑定里必须有 lsp_diagnostics')
    assert.ok(!bindings.includes('web_search'), `SDK 绑定泄漏了 web_search：${bindings.join(', ')}`)
    assert.ok(!bindings.includes('mcp_late_tool'), `SDK 绑定泄漏了 mcp_late_tool：${bindings.join(', ')}`)
    return `绑定 ${bindings.length} 个：${bindings.join(', ')}`
  })

  // ── E. 设置页宿主半边 ──────────────────────────────────────────────────────
  await check('E1 index.js 在真实 WebServer 形状下注册三条 exact 路由并走通读写/拒绝路径', async () => {
    const settingsModule = loadLocal('index.js')
    const routes = []
    const writes = []
    const fakeSettings = {
      describe: () => [{ ns: 'coding-next-prompts', value: { persona: 'P', codingPrefs: 'C' }, revision: 7 }],
      async update(ns, patch, revision) { writes.push(['update', ns, patch, revision]) },
      async replace(ns, values, revision) { writes.push(['replace', ns, values, revision]) },
    }
    const fakeWebServer = {
      register(route) { routes.push(route); return () => {} },
    }
    const scoped = { settings: fakeSettings, webServer: fakeWebServer, effect: fn => fn() }
    settingsModule.apply({
      inject(names, callback) {
        assert.deepEqual(names, ['settings', 'webServer'])
        callback(scoped)
      },
      logger: { warn: () => {} },
    })
    assert.equal(routes.length, 3, `应注册 3 条路由，实际 ${routes.length}`)
    assert.deepEqual(routes.map(route => route.path).sort(), [
      '/api/coding-next/read',
      '/api/coding-next/reset',
      '/api/coding-next/save',
    ])
    for (const route of routes) assert.equal(route.kind, 'exact')

    const request = (overrides = {}) => ({
      socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:61159' },
      method: 'POST',
      async *[Symbol.asyncIterator]() { yield Buffer.from(overrides.body ?? '{}', 'utf8') },
      ...overrides,
    })
    const response = () => ({
      status: 0,
      payload: undefined,
      writeHead(status) { this.status = status },
      end(body) { this.payload = body === undefined ? undefined : JSON.parse(body) },
    })

    const readRoute = routes.find(route => route.path.endsWith('/read'))
    const saveRoute = routes.find(route => route.path.endsWith('/save'))
    const resetRoute = routes.find(route => route.path.endsWith('/reset'))

    const okResponse = response()
    await readRoute.handler(request(), okResponse)
    assert.equal(okResponse.status, 200)
    assert.deepEqual(okResponse.payload, { ok: true, value: { persona: 'P', codingPrefs: 'C' }, revision: 7 })

    const saveResponse = response()
    await saveRoute.handler(request({ body: JSON.stringify({ section: { persona: 'Q' }, revision: 7 }) }), saveResponse)
    assert.equal(saveResponse.status, 200)
    assert.deepEqual(writes.at(-1), ['update', 'coding-next-prompts', { persona: 'Q' }, 7])

    const resetResponse = response()
    await resetRoute.handler(request({ body: JSON.stringify({ revision: 7 }) }), resetResponse)
    assert.deepEqual(writes.at(-1), ['replace', 'coding-next-prompts', {}, 7])

    const foreignResponse = response()
    await readRoute.handler(request({ socket: { remoteAddress: '10.1.2.3' } }), foreignResponse)
    assert.equal(foreignResponse.status, 403, '非环回请求必须 403')

    const crossOrigin = response()
    await readRoute.handler(request({ headers: { host: '127.0.0.1:61159', origin: 'https://evil.example' } }), crossOrigin)
    assert.equal(crossOrigin.status, 403, '跨站 Origin 必须 403')

    const getResponse = response()
    await readRoute.handler(request({ method: 'GET' }), getResponse)
    assert.equal(getResponse.status, 405, '非 POST 必须 405')

    const badJson = response()
    await readRoute.handler(request({ body: '{oops' }), badJson)
    assert.equal(badJson.status, 400, '非法 JSON 必须 400')
  })

  console.log('')
  if (failures === 0) {
    console.log('真实加载冒烟：全部通过')
    return
  }
  console.log(`真实加载冒烟：${failures} 项失败`)
  process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
