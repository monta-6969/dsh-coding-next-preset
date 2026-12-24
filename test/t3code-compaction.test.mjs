import assert from 'node:assert/strict'
import test from 'node:test'

import {
  apply,
  Config,
  DEFAULT_FORCE_COMPACT_TOKENS,
  DEFAULT_TURN_COMPACT_TOKENS,
  DEFAULT_TURN_DELTA_TOKENS,
  inspectCompactionLog,
  selectCompactionRanges,
} from '../t3code-compaction.js'

/** 构造模拟 DSH Session，支持 surface 节点、token 计量与 compactRegion 替换。 */
function createMockSession() {
  const events = []
  let surfaceNodes = []
  const tokenBySeq = new Map()
  let extraProviderOverhead = 0

  const session = {
    get seq() {
      return events.length
    },
    get surface() {
      return { nodes: surfaceNodes }
    },
    eventAt(seq) {
      return events[seq]
    },
    append(type, data, { onSurface = false, tokens = 0 } = {}) {
      const seq = events.length
      const event = { seq, type, data }
      events.push(event)
      if (onSurface) {
        surfaceNodes = [...surfaceNodes, seq]
        tokenBySeq.set(seq, tokens)
      }
      return seq
    },
    setProviderOverhead(overhead) {
      extraProviderOverhead = overhead
    },
    replaceRange(startSeq, endSeq, summaryTokens = 4_000) {
      const startIdx = surfaceNodes.indexOf(startSeq)
      const endIdx = surfaceNodes.indexOf(endSeq)
      assert.ok(startIdx !== -1 && endIdx !== -1 && startIdx <= endIdx, `invalid range ${startSeq}-${endSeq}`)
      const shadowedSeqs = surfaceNodes.slice(startIdx, endIdx + 1)
      let shadowedTokenCount = 0
      for (const s of shadowedSeqs) shadowedTokenCount += tokenBySeq.get(s) ?? 0

      const startEvtSeq = session.append('compaction/start', { compactionId: `cmp-${events.length}`, turn: 1 })
      const summaryEvtSeq = session.append('compaction/summary', {
        compactionId: `cmp-${startEvtSeq}`,
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount,
      })
      const checkpointSeq = events.length
      events.push({
        seq: checkpointSeq,
        type: 'user/message',
        data: {
          role: 'user',
          source: { kind: 'compact-checkpoint', compactionId: `cmp-${startEvtSeq}` },
          content: [{ type: 'text', text: '<compacted-summary>summary</compacted-summary>' }],
        },
      })
      tokenBySeq.set(checkpointSeq, summaryTokens)
      surfaceNodes = [
        ...surfaceNodes.slice(0, startIdx),
        checkpointSeq,
        ...surfaceNodes.slice(endIdx + 1),
      ]
      const endEvtSeq = session.append('compaction/end', { compactionId: `cmp-${startEvtSeq}`, turn: 1 })
      return {
        compactionId: `cmp-${startEvtSeq}`,
        startSeq: startEvtSeq,
        summarySeq: summaryEvtSeq,
        endSeq: endEvtSeq,
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs,
        shadowedTokenCount,
      }
    },
    measure() {
      const nodes = surfaceNodes.map((seq) => {
        const tokens = tokenBySeq.get(seq) ?? 0
        return { seq, tokens, heuristicTokens: tokens }
      })
      const surfaceTokens = nodes.reduce((sum, n) => sum + n.tokens, 0)
      return {
        totalTokens: surfaceTokens + extraProviderOverhead,
        surfaceTokens,
        nodes,
      }
    },
  }

  return session
}

function makeUserMessage(text, { kind = 'user', tokens } = {}) {
  return {
    role: 'user',
    source: { kind },
    content: [{ type: 'text', text }],
    __tokens: tokens,
  }
}

function createHarness({
  profileName = 'bridge-native-next',
  hasAcpStartup = true,
  config = {},
  onCompact,
} = {}) {
  let preStepHandler = null
  const compactCalls = []
  const infos = []
  const warns = []

  const compaction = {
    async compactRegion(start, end, agent, signal) {
      compactCalls.push({ start, end })
      if (onCompact) return onCompact(start, end, agent, signal)
      return agent.session.replaceRange(start, end, 4_000)
    },
  }

  const tokenMeter = {
    measure(session) {
      return session.measure()
    },
    estimateMessage(msg) {
      if (typeof msg?.__tokens === 'number') return msg.__tokens
      const text = msg?.content?.map((b) => b.text ?? '').join('') ?? ''
      return Math.ceil(text.length / 4) + 4
    },
  }

  const ctx = {
    get(service) {
      if (service === 'profileContext') return profileName ? { name: profileName } : undefined
      if (service === 'acpAppStartup') return hasAcpStartup ? { accepted: true } : undefined
      if (service === 'compaction') return compaction
      if (service === 'tokenMeter') return tokenMeter
      return undefined
    },
    on(event, fn) {
      if (event === 'agent/pre-step') preStepHandler = fn
      return () => {}
    },
    logger: {
      info: (msg) => infos.push(msg),
      warn: (msg) => warns.push(msg),
    },
  }

  apply(ctx, config)

  return {
    compactCalls,
    infos,
    warns,
    async runPreStep(agent, messages = [], signal = new AbortController().signal) {
      assert.ok(preStepHandler, 'agent/pre-step listener must be registered')
      let nextCalled = false
      const decision = await preStepHandler({ agent, messages, turn: 1, step: 1, signal }, async () => {
        nextCalled = true
        return { kind: 'enter', messages }
      })
      return { decision, nextCalled }
    },
  }
}

test('Config 校验默认值与非法参数', () => {
  const ok = Config['~standard'].validate({})
  assert.equal(ok.issues, undefined)
  assert.deepEqual(ok.value, {
    mode: 'auto',
    forceCompactTokens: DEFAULT_FORCE_COMPACT_TOKENS,
    turnCompactTokens: DEFAULT_TURN_COMPACT_TOKENS,
    turnDeltaTokens: DEFAULT_TURN_DELTA_TOKENS,
  })

  const badMode = Config['~standard'].validate({ mode: 'invalid' })
  assert.ok(Array.isArray(badMode.issues) && badMode.issues.length > 0)

  const badThreshold = Config['~standard'].validate({ forceCompactTokens: 0 })
  assert.ok(Array.isArray(badThreshold.issues) && badThreshold.issues.length > 0)
})

test('非 T3 Code（DSH Desktop GUI 与普通无标记 ACP）不触发压缩', async () => {
  // 1) DSH Desktop GUI：即便上下文达 250k 且消息含标记也不触发。
  const desktop = createHarness({ profileName: 'desktop', hasAcpStartup: false })
  const s1 = createMockSession()
  s1.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  s1.append('user/message', makeUserMessage('<t3_code_instructions> task'), { onSurface: true, tokens: 120_000 })
  s1.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { onSurface: true, tokens: 130_000 })

  const r1 = await desktop.runPreStep({ session: s1 }, [makeUserMessage('<t3_code_instructions> next', { tokens: 1_000 })])
  assert.equal(r1.nextCalled, true)
  assert.equal(desktop.compactCalls.length, 0)

  // 2) 普通 acp profile 且没有任何 T3 Code 标记：不触发。
  const plainAcp = createHarness({ profileName: 'acp', hasAcpStartup: true })
  const s2 = createMockSession()
  s2.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  s2.append('user/message', makeUserMessage('normal acp prompt'), { onSurface: true, tokens: 230_000 })
  s2.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }, { onSurface: true, tokens: 1_000 })

  const r2 = await plainAcp.runPreStep({ session: s2 }, [makeUserMessage('follow up', { tokens: 500 })])
  assert.equal(r2.nextCalled, true)
  assert.equal(plainAcp.compactCalls.length, 0)

  // 3) 普通 acp profile 但消息带 <t3_code_instructions>：自动识别并触发。
  const t3ViaGenericAcp = createHarness({ profileName: 'acp', hasAcpStartup: true })
  const s3 = createMockSession()
  s3.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  s3.append('user/message', makeUserMessage('<t3_code_instructions>\ntask 1'), { onSurface: true, tokens: 25_000 })
  s3.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }, { onSurface: true, tokens: 1_000 })

  const r3 = await t3ViaGenericAcp.runPreStep({ session: s3 }, [makeUserMessage('turn 2 without marker', { tokens: 500 })])
  assert.equal(r3.nextCalled, true)
  assert.equal(t3ViaGenericAcp.compactCalls.length, 1)
})

test('规则 1：任意步骤上下文达到 220k 时强制压缩，并保持尾部的 tool-call/tool-result 配对完整', async () => {
  const h = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  const session = createMockSession()

  session.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  const seqUser = session.append('user/message', makeUserMessage('start'), { onSurface: true, tokens: 10_000 })
  session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'run_code', arguments: '{}' }] },
  }, { onSurface: true, tokens: 5_000 })
  const seqTool1 = session.append('tool/result', { toolCallId: 'c1' }, { onSurface: true, tokens: 190_000 })
  // 最新一步配对的 (assistant tool-call + tool/result)，合计 12,999 -> 总计 219,999（未达 220k）
  session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'run_code', arguments: '{}' }] },
  }, { onSurface: true, tokens: 2_999 })
  session.append('tool/result', { toolCallId: 'c2' }, { onSurface: true, tokens: 10_000 })

  // 219,999 且无新用户消息：不触发。
  await h.runPreStep({ session }, [])
  assert.equal(h.compactCalls.length, 0)

  // 追加一条 1 token 的 notice 使上下文达到 220,000：立即强制压缩，且保留最后一对 (c2 assistant + c2 tool/result)。
  await h.runPreStep({ session }, [makeUserMessage('x', { kind: 'coding-next-diagnostics', tokens: 1 })])
  assert.equal(h.compactCalls.length, 1)
  assert.deepEqual(h.compactCalls[0], { start: seqUser, end: seqTool1 })
  assert.match(h.infos[0], /force-220k/u)
})

test('规则 2：每次上层 agent 发来新消息时，按增量 > 20k 或总上下文 >= 170k 触发压缩', async () => {
  const h = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  const session = createMockSession()

  // Turn 1（空 surface）：即便首条消息 25k 也不压缩（无历史可压）。
  await h.runPreStep({ session }, [makeUserMessage('turn 1 big prompt', { tokens: 25_000 })])
  assert.equal(h.compactCalls.length, 0)

  // Turn 1 执行完，surface 累积 18k（<= 20k）。
  session.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  const u1 = session.append('user/message', makeUserMessage('turn 1'), { onSurface: true, tokens: 17_000 })
  const a1 = session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'r1' }] } }, { onSurface: true, tokens: 1_000 })

  // Turn 2 新消息 2k：delta = 18k + 2k = 20,000（未超过 20k），总计 22k（< 170k）-> 不压缩。
  await h.runPreStep({ session }, [makeUserMessage('turn 2 small', { tokens: 2_000 })])
  assert.equal(h.compactCalls.length, 0)

  // Turn 2 新消息 2,001：delta = 20,001 > 20k -> 触发压缩！
  await h.runPreStep({ session }, [makeUserMessage('turn 2 over 20k', { tokens: 2_001 })])
  assert.equal(h.compactCalls.length, 1)
  assert.deepEqual(h.compactCalls[0], { start: u1, end: u1 }) // 保留尾部 a1（1k），压缩 u1（17k）
  assert.match(h.infos[0], /turn-delta-20k/u)

  // Turn 2 落盘后仅新增 8k（total = 2k + 4k + 1k + 8k = 15k）。
  session.append('user/message', makeUserMessage('turn 2'), { onSurface: true, tokens: 2_000 })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'r2' }] } }, { onSurface: true, tokens: 6_000 })

  // Turn 3 新消息 1k：距上次压缩增量 9k <= 20k，总计 16k < 170k -> 不压缩。
  await h.runPreStep({ session }, [makeUserMessage('turn 3 tiny', { tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 1)

  // Turn 3 落盘后再增 14k（距上次压缩累计增量 = 8k + 14k = 22k > 20k）。
  session.append('user/message', makeUserMessage('turn 3'), { onSurface: true, tokens: 10_000 })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'r3' }] } }, { onSurface: true, tokens: 4_000 })

  // 非用户消息（例如 runtime-context / notice）不触发上层新消息规则。
  await h.runPreStep({ session }, [makeUserMessage('notice', { kind: 'coding-next-diagnostics', tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 1)

  // Turn 4 真实用户消息到来：累计增量 23k > 20k -> 触发第二次压缩。
  await h.runPreStep({ session }, [makeUserMessage('turn 4', { tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 2)
  assert.match(h.infos[1], /turn-delta-20k/u)
  assert.ok(a1 >= 0)
})

test('规则 2：增量未超 20k 但总上下文到达 170k 时，新消息仍触发压缩', async () => {
  const h = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  const session = createMockSession()

  session.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  session.append('user/message', makeUserMessage('old'), { onSurface: true, tokens: 50_000 })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'old reply' }] } }, { onSurface: true, tokens: 1_000 })

  // 先经历一次压缩，压缩后模拟保留摘要 + 历史本身高达 165k（通过 replaceRange 设为 162k + 2k system + 1k reply = 165k）。
  session.replaceRange(1, 1, 162_000)

  // 压缩后仅新增 4k（delta = 4k + 1k = 5k <= 20k），但总上下文 = 165k + 4k + 1k = 170k！
  session.append('user/message', makeUserMessage('small step'), { onSurface: true, tokens: 3_000 })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { onSurface: true, tokens: 1_000 })

  // 先验证在无新用户消息时不触发（169k < 220k）。
  await h.runPreStep({ session }, [])
  assert.equal(h.compactCalls.length, 0)

  // 上层新消息（1k）到达，总上下文 = 170,000 -> 触发 turn-total-170k！
  await h.runPreStep({ session }, [makeUserMessage('new turn at 170k', { tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 1)
  assert.match(h.infos[0], /turn-total-170k/u)
})

test('异常与边界保护：尾单元过大回退全量、存在活跃锁时跳过、压缩失败不中断回合、Abort 正常透传', async () => {
  // 1) 尾单元单独占 30k（远大于前置 2k）时直接选择全量非 system 区间。
  const sTail = createMockSession()
  sTail.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  const u1 = sTail.append('user/message', makeUserMessage('short prompt'), { onSurface: true, tokens: 2_000 })
  const a1 = sTail.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'huge reply' }] } }, { onSurface: true, tokens: 30_000 })
  const hTail = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  await hTail.runPreStep({ session: sTail }, [makeUserMessage('next', { tokens: 500 })])
  assert.equal(hTail.compactCalls.length, 1)
  assert.deepEqual(hTail.compactCalls[0], { start: u1, end: a1 })

  // 2) 日志中有未闭合 compaction/start 锁时跳过。
  const sLocked = createMockSession()
  sLocked.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  sLocked.append('user/message', makeUserMessage('huge'), { onSurface: true, tokens: 240_000 })
  sLocked.append('compaction/start', { compactionId: 'in-flight', turn: 1 })
  assert.equal(inspectCompactionLog(sLocked).hasActiveCompaction, true)
  const hLocked = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  const rLocked = await hLocked.runPreStep({ session: sLocked }, [makeUserMessage('next', { tokens: 500 })])
  assert.equal(rLocked.nextCalled, true)
  assert.equal(hLocked.compactCalls.length, 0)

  // 3) compactRegion 抛普通错误时记录告警并继续调用 next()，不打断主流程。
  const sErr = createMockSession()
  sErr.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  sErr.append('user/message', makeUserMessage('u'), { onSurface: true, tokens: 30_000 })
  sErr.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'a' }] } }, { onSurface: true, tokens: 1_000 })
  const hErr = createHarness({
    profileName: 'bridge-native-next',
    hasAcpStartup: true,
    onCompact: async () => {
      throw new Error('summarizer unavailable')
    },
  })
  const rErr = await hErr.runPreStep({ session: sErr }, [makeUserMessage('next', { tokens: 500 })])
  assert.equal(rErr.nextCalled, true)
  assert.equal(hErr.warns.length, 1)
  assert.match(hErr.warns[0], /summarizer unavailable/u)

  // 4) Abort 中断时向外抛出中止异常。
  const ac = new AbortController()
  const hAbort = createHarness({
    profileName: 'bridge-native-next',
    hasAcpStartup: true,
    onCompact: async () => {
      ac.abort(new Error('user cancelled'))
      throw ac.signal.reason
    },
  })
  await assert.rejects(
    () => hAbort.runPreStep({ session: sErr }, [makeUserMessage('next', { tokens: 500 })], ac.signal),
    /user cancelled/u,
  )

  // 5) 220k 首轮保留尾单元后若仍 >= 220k，补发一次全量兜底压缩。
  const sDouble = createMockSession()
  sDouble.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  sDouble.append('user/message', makeUserMessage('u1'), { onSurface: true, tokens: 150_000 })
  sDouble.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] } }, { onSurface: true, tokens: 120_000 })
  const hDouble = createHarness({
    profileName: 'bridge-native-next',
    hasAcpStartup: true,
    onCompact: async (start, end, agent) => {
      // 第一次模拟压缩到 110k（加上 120k 尾单元仍 >= 220k），第二次压缩到 5k。
      const summaryTokens = hDouble.compactCalls.length === 1 ? 110_000 : 5_000
      return agent.session.replaceRange(start, end, summaryTokens)
    },
  })
  await hDouble.runPreStep({ session: sDouble }, [])
  assert.equal(hDouble.compactCalls.length, 2)
  assert.ok(sDouble.measure().totalTokens < 220_000)

  // 6) selectCompactionRanges 跳过单独的已有 compact-checkpoint，避免空转。
  const sOnlyCkpt = createMockSession()
  sOnlyCkpt.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  sOnlyCkpt.append('user/message', makeUserMessage('u'), { onSurface: true, tokens: 30_000 })
  sOnlyCkpt.replaceRange(1, 1, 4_000)
  const ranges = selectCompactionRanges(sOnlyCkpt, sOnlyCkpt.measure())
  assert.equal(ranges.primary, null)
  assert.equal(ranges.full, null)
})

test('规则 2 校准：工具 schema 的固定开销不应按比例抬高消息增量（turn-delta-20k 不误触发）', async () => {
  const h = createHarness({ profileName: 'bridge-native-next', hasAcpStartup: true })
  const session = createMockSession()

  // 模拟真实 tokenMeter.measure()：totalTokens = surfaceTokens + provider 对工具 schema 的计价。
  // 工具定义不在 surfaceTokens 里，却是每轮固定的开销（这里约 10k tokens）。
  const tools = [{ name: 'demo_tool', description: 'x'.repeat(40_000), inputSchema: { type: 'object' } }]
  const toolsTokens = Math.ceil(JSON.stringify(tools).length / 4) + 4
  assert.ok(toolsTokens > 9_000, `构造的工具 schema 应约 10k tokens，实际 ${toolsTokens}`)
  session.append('request/header', { header: { tools } })
  session.setProviderOverhead(toolsTokens)

  // surface = 2k system + 11k user + 3k assistant = 16k；其中非 system 的新增 = 14k。
  session.append('system/message', { role: 'system' }, { onSurface: true, tokens: 2_000 })
  session.append('user/message', makeUserMessage('turn 1'), { onSurface: true, tokens: 11_000 })
  session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'r1' }] },
  }, { onSurface: true, tokens: 3_000 })

  // 新消息 1k：真实新增 = 14k + 1k = 15k（<= 20k），总上下文 = 26k（< 170k）→ 不应压缩。
  // 旧实现按 total/surface = 26k/16k = 1.625 缩放：14k*1.625 + 1k ≈ 23.8k > 20k → 误触发。
  await h.runPreStep({ session }, [makeUserMessage('turn 2', { tokens: 1_000 })])
  assert.equal(
    h.compactCalls.length,
    0,
    '工具 schema 是固定开销，不应被当成每个新消息 token 更贵的理由：15k 的新增不应触发 20k 阈值',
  )

  // 再新增 7k（6k user + 1k assistant），非 system 增量 = 21k；再来 1k 用户消息 → 22k > 20k，应触发。
  session.append('user/message', makeUserMessage('turn 2 body'), { onSurface: true, tokens: 6_000 })
  session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'r2' }] },
  }, { onSurface: true, tokens: 1_000 })
  await h.runPreStep({ session }, [makeUserMessage('turn 3', { tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 1)
  assert.match(h.infos[0], /turn-delta-20k/u)

  // 有工具 schema 时，压缩后的 provider 基线增量仍应正常触发（baselineDelta 不受校准影响）。
  session.append('user/message', makeUserMessage('turn 3 body'), { onSurface: true, tokens: 18_000 })
  session.append('assistant/message', {
    message: { role: 'assistant', content: [{ type: 'text', text: 'r3' }] },
  }, { onSurface: true, tokens: 2_000 })
  await h.runPreStep({ session }, [makeUserMessage('turn 4', { tokens: 1_000 })])
  assert.equal(h.compactCalls.length, 2)
  assert.match(h.infos[1], /turn-delta-20k/u)
})
