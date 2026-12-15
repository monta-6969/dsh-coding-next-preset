import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'

import { ALLOWED_TOOLS, FALLBACK_GLOBAL_TOOLS, apply as applySurface } from '../coding-surface.js'
import { apply as applyPrompts, Config as PromptsConfig, DEFAULT_CODING_PREFS, DEFAULT_PERSONA } from '../prompts.js'
import { apply as applyRuntimeTrim } from '../runtime-context-trim.js'

const HERE = import.meta.dirname
const PATCH_TEXT = readFileSync(join(HERE, '..', 'cordis.patch.yml'), 'utf8')

/**
 * 模拟 @deepseek-ai/dsh-tools（0.3.0-rc.1 / rc.2）的 global + preset + agent 三层语义：
 *   - global.tools：全局层注册的工具（全局 root registry 的条目）
 *   - preset.tools：预设作用域注册的编码工具
 *   - preset.restrictions：preset 层注册的 restrict 规则
 *   - getAll()（不带 scope）：读未绑定作用域的全局根注册表 → 只有 global.tools
 *   - view(agent)：合并 global + preset 为 inherited，再按 preset.restrictions.admits() 过滤；
 *     preset 自己注册的工具对 agent 也算 inherited（会被 preset 的 restriction 过滤），
 *     所以这里必须保证 deny 只点名全局工具。
 *   - restrict({ allow }) 里出现未知继承名时抛错并列出已知继承名（真实实现如此）。
 */
function createMockToolsService(globalNames, presetNames) {
  const globalTools = new Map(globalNames.map((name) => [name, { name }]))
  const presetTools = new Map(presetNames.map((name) => [name, { name }]))
  const restrictions = []
  const guards = []
  const listeners = new Map()
  let restrictCalls = 0

  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }

  const admits = (name) => {
    for (const filter of restrictions) {
      if ((filter.allow !== undefined && !filter.allow.has(name))
        || (filter.deny !== undefined && filter.deny.has(name))) {
        return false
      }
    }
    return true
  }

  return {
    tools: {
      getAll(scope) {
        if (scope === undefined) return [...globalTools.values()]
        const inherited = new Map([...globalTools, ...presetTools])
        return [...inherited.values()].filter((def) => admits(def.name))
      },
      restrict(filter) {
        const allow = filter.allow
        const deny = filter.deny
        if (allow === undefined && deny === undefined) throw new Error('empty filter')
        const names = [...(allow ?? []), ...(deny ?? [])]
        if (names.includes('run_code')) throw new Error('cannot name reserved run_code')
        // 真实实现只校验 allow 里的名字必须是当前已知的继承工具。
        const unknown = (allow ?? []).filter((n) => !globalTools.has(n))
        if (unknown.length > 0) {
          throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}; known inherited tools: ${[...globalTools.keys()].sort().join(', ')}`)
        }
        restrictCalls += 1
        restrictions.push({
          ...(allow !== undefined ? { allow: new Set(allow) } : {}),
          ...(deny !== undefined ? { deny: new Set(deny) } : {}),
        })
        // 真实 dsh-tools 每次 restrict 都会同步触发 tools/change。
        emit('tools/change')
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    addGlobalTool(name) {
      globalTools.set(name, { name })
      emit('tools/change')
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    emit,
    /** agent 视角下最终可见的工具名（preset 自己的工具也受 preset restriction 约束）。 */
    agentVisibleNames() {
      const inherited = new Map([...globalTools, ...presetTools])
      return [...inherited.keys()].filter((name) => admits(name)).sort()
    },
    /** 执行一次 guard 链，返回拒绝理由或 undefined。 */
    checkGuard(name) {
      let denial
      for (const guard of guards) {
        const reason = guard({ name })
        if (reason !== undefined) {
          denial = typeof reason === 'string' ? reason : reason.reason
          break
        }
      }
      return denial
    },
    get restrictCalls() {
      return restrictCalls
    },
  }
}

function createContext(harness, sections) {
  return {
    tools: harness.tools,
    systemPrompt: {
      getSectionOrder: (key) => ({
        HARNESS_IDENTITY: -1000,
        DEPLOYMENT_PERSONA_PREFIX: 0,
        DELIVERABLE_FILE_REFERENCES: 9000,
        HARNESS_SOURCE: 10000,
        WEB_SURFACE: 10100,
        TOOL_WEB_SEARCH: 2000,
        TOOL_WEB_FETCH: 2100,
        TOOL_GOAL: 2400,
        TOOL_SCHEDULE: 2500,
        TOOL_WORKFLOW: 2600,
        TOOL_SUBAGENT: 2800,
      }[key]),
      section: (entry) => {
        sections.push(entry)
        return () => {}
      },
    },
    effect: (fn) => fn(),
    on: harness.on,
    logger: {
      error: () => {},
      warn: () => {},
      info: () => {},
    },
  }
}

test('coding-surface 用全局 root registry 名单安全地拦截非编码全局工具（含晚到 MCP 工具）', () => {
  const harness = createMockToolsService(
    ['working_directory', 'load_workspace_dependencies', 'team_task_create', 'plugin_manager', 'mcp_github_search'],
    ['read', 'write', 'edit', 'read_image', 'glob', 'grep', 'pwsh', 'job_list', 'job_output', 'job_kill'],
  )
  const sections = []
  const errors = []
  const ctx = createContext(harness, sections)
  ctx.logger.error = (msg) => errors.push(msg)

  applySurface(ctx)

  assert.deepEqual(errors, [], `不应产生错误日志：${errors.join('; ')}`)
  assert.equal(harness.restrictCalls, 1, '启动时只需一次 restrict，不能被 tools/change 重入循环')
  assert.deepEqual(
    harness.agentVisibleNames(),
    ['edit', 'glob', 'grep', 'job_kill', 'job_list', 'job_output', 'pwsh', 'read', 'read_image', 'write'],
    'preset 自己的编码工具不能被 preset 自己的 restriction 误伤',
  )

  // 运行时新接入的 MCP / 第三方全局工具应被立即拦截。
  harness.addGlobalTool('mcp_late_tool')
  assert.equal(harness.restrictCalls, 2)
  assert.ok(!harness.agentVisibleNames().includes('mcp_late_tool'))

  // allow 名单校验与 run_code 保留名都没有被触碰：两次 restrict 都是 deny 名单。
  assert.equal(harness.checkGuard('read'), undefined, 'guard 不能拦住白名单工具')
  assert.equal(harness.checkGuard('run_code'), undefined, 'guard 不能拦住 PTC 入口')
  assert.match(String(harness.checkGuard('mcp_late_tool')), /not available in the native-next coding preset/)

  // 确认遮蔽了 tool:goal 与非编码全局段，且所有编码工具都在白名单里。
  const shadowedNames = new Set(sections.map((s) => s.name))
  assert.ok(shadowedNames.has('harness:identity'))
  assert.ok(shadowedNames.has('tool:goal'))
  assert.ok(shadowedNames.has('tool:subagent'))
  assert.ok(ALLOWED_TOOLS.has('read') && ALLOWED_TOOLS.has('pwsh') && ALLOWED_TOOLS.has('bash'))
  assert.ok(ALLOWED_TOOLS.has('apply_patch'))
  assert.ok(ALLOWED_TOOLS.has('lsp_diagnostics') && ALLOWED_TOOLS.has('lsp_definition') && ALLOWED_TOOLS.has('lsp_references'))
  // 静态兜底名单存在的意义：读不到全局 root registry 的组合仍有基本拦截。
  assert.ok(FALLBACK_GLOBAL_TOOLS.includes('web_search'))
  assert.ok(!FALLBACK_GLOBAL_TOOLS.includes('read'))
})

test('coding-surface 在没有全局 root registry（getAll 抛错）时退回静态名单并仍然拦截', () => {
  const harness = createMockToolsService(
    ['web_search', 'subagent'],
    ['read', 'write'],
  )
  // 模拟没有全局 root registry 的组合：不带 scope 的 getAll() 抛 TOOL_REGISTRY_UNAVAILABLE。
  const original = harness.tools.getAll
  harness.tools.getAll = (scope) => {
    if (scope === undefined) throw new Error('The selected tool registry is unavailable.')
    return original(scope)
  }
  const sections = []
  const ctx = createContext(harness, sections)
  const warnings = []
  ctx.logger.warn = (msg) => warnings.push(msg)

  applySurface(ctx)

  assert.ok(warnings.some((msg) => /static list/u.test(msg)), '读不到全局注册表时应留下一次告警')
  assert.ok(!harness.agentVisibleNames().includes('web_search'), '静态名单里的工具仍要被拦下')
  assert.ok(harness.agentVisibleNames().includes('read'), 'preset 自己的工具不受影响')
})

test('prompts.js 只注册 persona 与 codingPrefs，不再注入 blocked-guidance，且仅对 native-next 出字', () => {
  const registered = []
  const ctx = {
    effect: (fn) => fn(),
    get: (service) => {
      if (service !== 'agentPresets') return undefined
      return {
        composedPreset: (agentCtx) => agentCtx.presetId,
      }
    },
    systemPrompt: {
      section: (entry) => {
        registered.push(entry)
        return () => {}
      },
    },
  }

  const validated = PromptsConfig['~standard'].validate({})
  assert.equal(validated.value.persona, DEFAULT_PERSONA)
  assert.equal(validated.value.codingPrefs, DEFAULT_CODING_PREFS)

  applyPrompts(ctx, validated.value)

  assert.deepEqual(
    registered.map((s) => s.name),
    ['coding-next:persona', 'coding-next:coding-prefs'],
  )

  const nativeNextAgent = { agent: { ctx: { presetId: 'native-next' } } }
  const ptcAgent = { agent: { ctx: { presetId: 'ptc' } } }

  assert.equal(registered[0].text(nativeNextAgent), DEFAULT_PERSONA)
  assert.equal(registered[1].text(nativeNextAgent), DEFAULT_CODING_PREFS)
  assert.equal(registered[0].text(ptcAgent), '')
  assert.equal(registered[1].text(ptcAgent), '')
})

test('runtime-context-trim.js 优先使用官方 suppressRuntimeContext()', () => {
  let suppressed = 0
  let fallbackContexts = 0
  applyRuntimeTrim({
    systemPrompt: {
      suppressRuntimeContext() {
        suppressed += 1
        return () => {}
      },
      context() {
        fallbackContexts += 1
        return () => {}
      },
    },
    effect: (fn) => fn(),
  })

  assert.equal(suppressed, 1)
  assert.equal(fallbackContexts, 0)
})

test('cordis.patch.yml 使用 0.3.0 的 PTC 根注册表、启用 apply_patch、挂载 coding-diagnostics 与 t3code-compaction、移除 goal 并包含跨平台 shell', () => {
  assert.match(PATCH_TEXT, /@deepseek-ai\/dsh-tool-registry-ptc/u)
  assert.doesNotMatch(PATCH_TEXT, /@deepseek-ai\/dsh-tool-executor-ptc/u)
  assert.match(PATCH_TEXT, /applyPatch:\s*true/u)
  assert.match(PATCH_TEXT, /dsh-coding-next-preset\/coding-diagnostics\.js/u)
  assert.match(PATCH_TEXT, /dsh-coding-next-preset\/t3code-compaction\.js/u)
  assert.match(PATCH_TEXT, /forceCompactTokens:\s*220000/u)
  assert.match(PATCH_TEXT, /turnCompactTokens:\s*170000/u)
  assert.match(PATCH_TEXT, /turnDeltaTokens:\s*20000/u)
  assert.match(PATCH_TEXT, /@deepseek-ai\/dsh-tool-pwsh/u)
  assert.match(PATCH_TEXT, /@deepseek-ai\/dsh-tool-bash/u)
  assert.doesNotMatch(PATCH_TEXT, /@deepseek-ai\/dsh-tool-goal/u)
  assert.doesNotMatch(PATCH_TEXT, /@deepseek-ai\/dsh-command-goal/u)
})
