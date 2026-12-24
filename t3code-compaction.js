/**
 * T3 Code (ACP) 专用上下文压缩策略插件（挂载于 preset-native-next 作用域）。
 *
 * 仅在 T3 Code 通过 ACP 通道（如 `--profile bridge-native-next` 或携带
 * `<t3_code_instructions>` 的 ACP 会话）调用 `native-next` 时生效；
 * 在 DSH 桌面端 / Web GUI 中自动静默跳过，不干扰普通对话。
 *
 * 触发规则（在每步 `agent/pre-step` 判定，此时新消息尚未写入 surface，
 * 旧历史与当前 turn 已就绪，可直接通过 `ctx.compaction.compactRegion` 压缩旧历史）：
 *   1. 硬上限强制压缩：任意步骤进入前，当前上下文（surface + 待入步消息）达到
 *      `forceCompactTokens`（默认 220,000）时，强制执行一次 `/compact` 级别压缩。
 *   2. 上层 Agent 新调用压缩：收到上层 Agent 发来的新 `user` 消息（`source.kind === 'user'`）时，
 *      若满足以下任一条件则先压缩一次旧历史再进入本轮：
 *      - 距上次成功压缩（或会话开始）的新增上下文超过 `turnDeltaTokens`（默认 20,000）；
 *      - 或当前总上下文达到 `turnCompactTokens`（默认 170,000）。
 */

export const name = 'coding-next-t3code-compaction'

export const DEFAULT_FORCE_COMPACT_TOKENS = 220_000
export const DEFAULT_TURN_COMPACT_TOKENS = 170_000
export const DEFAULT_TURN_DELTA_TOKENS = 20_000

const T3_INSTRUCTION_MARKER = '<t3_code_instructions>'
const MIN_PRIMARY_COMPACT_TOKENS = 2_000

const VALID_MODES = new Set(['auto', 'always', 'off'])

/**
 * 解析并校验插件配置。零外部依赖，兼容 Cordis / Standard Schema。
 */
export function resolveConfig(raw = {}) {
  const source = raw === undefined || raw === null ? {} : raw
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('t3code-compaction: config must be an object')
  }
  const mode = source.mode ?? 'auto'
  if (!VALID_MODES.has(mode)) {
    throw new Error(`t3code-compaction: mode must be one of auto, always, off (got ${String(mode)})`)
  }
  const forceCompactTokens = source.forceCompactTokens ?? DEFAULT_FORCE_COMPACT_TOKENS
  const turnCompactTokens = source.turnCompactTokens ?? DEFAULT_TURN_COMPACT_TOKENS
  const turnDeltaTokens = source.turnDeltaTokens ?? DEFAULT_TURN_DELTA_TOKENS

  for (const [key, val] of [
    ['forceCompactTokens', forceCompactTokens],
    ['turnCompactTokens', turnCompactTokens],
    ['turnDeltaTokens', turnDeltaTokens],
  ]) {
    if (typeof val !== 'number' || !Number.isInteger(val) || val <= 0) {
      throw new Error(`t3code-compaction: ${key} must be a positive integer`)
    }
  }

  return Object.freeze({
    mode,
    forceCompactTokens,
    turnCompactTokens,
    turnDeltaTokens,
  })
}

export const Config = Object.assign(
  {
    // 0.3.0 的 isNativeConfigSchema() 需要 Symbol.for('schemastery') === true、
    // type 为字符串、meta 为对象；手写描述符缺 Symbol（和 meta）会被判 unsupported。
    [Symbol.for('schemastery')]: true,
    type: 'object',
    meta: {},
    dict: {
      mode: { type: 'string', meta: { description: 'Activation mode: auto (T3 Code/ACP only), always, or off' } },
      forceCompactTokens: { type: 'number', meta: { description: 'Force compact on any step when context reaches this token count (default 220000)' } },
      turnCompactTokens: { type: 'number', meta: { description: 'Compact on incoming user message when context reaches this token count (default 170000)' } },
      turnDeltaTokens: { type: 'number', meta: { description: 'Compact on incoming user message when context grew by more than this token count since last compaction (default 20000)' } },
    },
    toJSON() {
      const { toJSON, '~standard': _standard, ...rest } = this
      return JSON.parse(JSON.stringify(rest))
    },
  },
  {
    '~standard': {
      version: 1,
      vendor: 'coding-next',
      validate(value) {
        try {
          return { value: resolveConfig(value) }
        } catch (error) {
          return { issues: [{ message: error instanceof Error ? error.message : String(error) }] }
        }
      },
    },
  },
)

/** 从消息内容块中检测是否包含 T3 Code 注入标记。 */
export function messageContainsT3Marker(message) {
  if (!message || !Array.isArray(message.content)) return false
  for (const block of message.content) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.includes(T3_INSTRUCTION_MARKER)) {
      return true
    }
  }
  return false
}

/** 是否为上层调用方发出的真实用户消息（排除 runtime-context / notice / checkpoint）。 */
export function isIncomingUserMessage(message) {
  return message != null && message.role === 'user' && message.source?.kind === 'user'
}

/**
 * 判断当前会话是否由 T3 Code 经 ACP 通道调用。
 *
 * - `mode: 'off'` -> 永不触发
 * - `mode: 'always'` -> 总是触发（便于显式配置或测试）
 * - `mode: 'auto'` -> 必须处于 ACP / bridge 运行环境（绝不在 DSH Desktop / Web GUI 触发），
 *   且满足以下之一：
 *     1. 当前 profile 名以 `bridge-` 开头（如 T3 Code 专用的 `bridge-native-next`）；
 *     2. 本次消息或历史消息中出现过 `<t3_code_instructions>`；
 *     3. 环境变量中显式声明了 `T3_CODE` / `T3CODE`。
 */
export function detectT3CodeCaller(ctx, session, messages, mode = 'auto', cache) {
  if (mode === 'off') return false
  if (mode === 'always') return true

  const profileName = String(ctx.get?.('profileContext')?.name ?? '')
  const hasAcpRuntime = ctx.get?.('acpAppStartup') !== undefined || profileName.startsWith('bridge-')
  if (!hasAcpRuntime) return false

  if (cache?.get(session) === true) return true

  if (profileName.startsWith('bridge-')) {
    cache?.set(session, true)
    return true
  }

  if (process.env.T3_CODE || process.env.T3CODE) {
    cache?.set(session, true)
    return true
  }

  if (Array.isArray(messages) && messages.some(messageContainsT3Marker)) {
    cache?.set(session, true)
    return true
  }

  if (session && typeof session.seq === 'number' && typeof session.eventAt === 'function') {
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq)
      if (event?.type === 'user/message' && messageContainsT3Marker(event.data)) {
        cache?.set(session, true)
        return true
      }
    }
  }

  return false
}

/**
 * 扫描 session 日志尾部，返回：
 * - `lastCompactEndSeq`: 最近一次成功压缩的 `compaction/end` 序号（无则为 -1）
 * - `hasActiveCompaction`: 是否存在未闭合的 `compaction/start`
 */
export function inspectCompactionLog(session) {
  let lastCompactEndSeq = -1
  let hasActiveCompaction = false
  let lockResolved = false
  let latestEndSeedSeq = -1

  if (!session || typeof session.seq !== 'number' || typeof session.eventAt !== 'function') {
    return { lastCompactEndSeq, hasActiveCompaction }
  }

  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (!event) continue

    if (latestEndSeedSeq === -1 && event.type === 'session/end-seed') {
      latestEndSeedSeq = event.seq ?? seq
    }

    if (!lockResolved) {
      if (event.type === 'compaction/start') {
        const startSeq = event.seq ?? seq
        hasActiveCompaction = latestEndSeedSeq === -1 || startSeq > latestEndSeedSeq
        lockResolved = true
      } else if (event.type === 'compaction/end') {
        lockResolved = true
      }
    }

    if (lastCompactEndSeq === -1 && event.type === 'compaction/end' && event.data?.error === undefined) {
      lastCompactEndSeq = event.seq ?? seq
    }

    if (lockResolved && lastCompactEndSeq !== -1) break
  }

  return { lastCompactEndSeq, hasActiveCompaction }
}

function isSystemHead(session, seq) {
  return session.eventAt(seq)?.type === 'system/message'
}

function isCheckpointNode(session, seq) {
  const event = session.eventAt(seq)
  return event?.type === 'user/message' && event.data?.source?.kind === 'compact-checkpoint'
}

/** 计算表面节点每个切点前的 tool-call / tool-result 配对是否平衡。 */
function computeCutBalances(session, surfaceNodes) {
  const balancedBefore = new Array(surfaceNodes.length + 1)
  balancedBefore[0] = true
  let openToolCalls = 0

  for (let i = 0; i < surfaceNodes.length; i += 1) {
    const event = session.eventAt(surfaceNodes[i])
    if (event?.type === 'assistant/message') {
      const blocks = event.data?.message?.content
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.type === 'tool-call') openToolCalls += 1
        }
      }
    } else if (event?.type === 'tool/result') {
      openToolCalls -= 1
    }
    if (openToolCalls < 0) return null
    balancedBefore[i + 1] = openToolCalls === 0
  }

  return balancedBefore
}

/**
 * 为当前 surface 选择安全的压缩区间：
 * - `primary`: 类似 `/compact`（`retainTokens = 0`），保留最后一个配对完整的尾单元，
 *   保持 `system -> checkpoint -> assistant -> user` 交替并保留刚完成的收口回复/工具结果。
 * - `full`: 覆盖全部非 system 节点，作为尾部过大或 `primary` 不可用/缩减失败时的兜底。
 */
export function selectCompactionRanges(session, measurement) {
  const pricedNodes = measurement?.nodes ?? []
  const surfaceNodes = session?.surface?.nodes ?? []
  if (pricedNodes.length === 0 || surfaceNodes.length !== pricedNodes.length) {
    return { primary: null, full: null }
  }

  const firstIdx = isSystemHead(session, surfaceNodes[0]) ? 1 : 0
  if (surfaceNodes.length <= firstIdx) {
    return { primary: null, full: null }
  }

  const balancedBefore = computeCutBalances(session, surfaceNodes)
  if (!balancedBefore || !balancedBefore[firstIdx]) {
    return { primary: null, full: null }
  }

  // Primary: 保留最后一个配对完整的尾单元（等同于 retainTokens = 0）。
  let keepFromIdx = surfaceNodes.length - 1
  while (keepFromIdx > firstIdx && !balancedBefore[keepFromIdx]) {
    keepFromIdx -= 1
  }

  let primary = null
  if (keepFromIdx > firstIdx) {
    const endIdx = keepFromIdx - 1
    const isSingleCheckpoint = endIdx === firstIdx && isCheckpointNode(session, surfaceNodes[firstIdx])
    if (!isSingleCheckpoint) {
      let tokens = 0
      for (let i = firstIdx; i <= endIdx; i += 1) tokens += pricedNodes[i].tokens
      let tailTokens = 0
      for (let i = keepFromIdx; i < pricedNodes.length; i += 1) tailTokens += pricedNodes[i].tokens
      primary = {
        start: surfaceNodes[firstIdx],
        end: surfaceNodes[endIdx],
        tokens,
        tailTokens,
      }
    }
  }

  // Full: 覆盖所有非 system 节点（要求末尾配对完整，且不是单个已有 checkpoint）。
  let full = null
  const lastIdx = surfaceNodes.length - 1
  const isOnlyCheckpoint = lastIdx === firstIdx && isCheckpointNode(session, surfaceNodes[firstIdx])
  if (balancedBefore[surfaceNodes.length] && !isOnlyCheckpoint) {
    let tokens = 0
    for (let i = firstIdx; i <= lastIdx; i += 1) tokens += pricedNodes[i].tokens
    full = {
      start: surfaceNodes[firstIdx],
      end: surfaceNodes[lastIdx],
      tokens,
      tailTokens: 0,
    }
  }

  return { primary, full }
}

/**
 * 从会话日志里最近一次 `request/header` 事件取工具 schema 的启发式 token 数。
 *
 * `TokenMeasurement.totalTokens` 的 provider 基线包含工具定义（`header.tools`），
 * 而 `surfaceTokens` 只统计 surface 节点（system prompt + 消息），不含工具定义。
 * 按 `totalTokens / surfaceTokens` 直接校准会把工具定义的固定开销摊到每条新增
 * 消息上。这里用与 `dsh-token-meter` 的 `estimateToolsTokens` 相同的估价
 * （JSON 字符数 / 4 + 4）把它从 total 里扣掉，得到消息部分的比例。
 *
 * @param any session
 * @returns {number} 工具 schema 的估计 token 数；没有 header / 没有工具时为 0
 */
export function estimateRequestToolsTokens(session) {
  if (!session || typeof session.eventAt !== 'function' || typeof session.seq !== 'number') return 0
  for (let seq = session.seq - 1; seq >= 0; seq -= 1) {
    const event = session.eventAt(seq)
    if (event?.type !== 'request/header') continue
    const tools = event.data?.header?.tools
    if (!Array.isArray(tools) || tools.length === 0) return 0
    try {
      return Math.ceil(JSON.stringify(tools).length / 4) + 4
    } catch {
      return 0
    }
  }
  return 0
}

/**
 * 估算待入步消息的 token 数、总上下文 token 数以及距上次成功压缩的新增上下文 token 数。
 */
export function measureContextDelta(session, measurement, incomingMessages, meter, sessionState, lastCompactEndSeq) {
  let incomingTokens = 0
  if (Array.isArray(incomingMessages) && typeof meter?.estimateMessage === 'function') {
    for (const msg of incomingMessages) {
      incomingTokens += meter.estimateMessage(msg)
    }
  }

  const effectiveContextTokens = (measurement?.totalTokens ?? 0) + incomingTokens
  const pricedNodes = measurement?.nodes ?? []
  const surfaceNodes = session?.surface?.nodes ?? []
  const firstIdx = surfaceNodes.length > 0 && isSystemHead(session, surfaceNodes[0]) ? 1 : 0

  let uncompactedNodeTokens = 0
  for (let i = firstIdx; i < pricedNodes.length; i += 1) {
    if (pricedNodes[i].seq > lastCompactEndSeq) {
      uncompactedNodeTokens += pricedNodes[i].tokens
    }
  }

  // 若 provider usage 显著高于启发式估算（例如中文密集文本），按消息部分的比例校准增量。
  // provider 的 totalTokens 还包含工具 schema（header.tools），它不在 surfaceTokens 里，
  // 却是每轮固定的开销；直接按 total/surface 缩放会把这份固定开销当成“每个新 token 都
  // 更贵”，工具定义越大、surface 越小，虚高越严重（上限 3 倍），turn-delta-20k 会被提前
  // 误触发。先扣掉同一份工具 schema 的启发式估价，再对消息增量做比例校准。
  const surfaceTokens = measurement?.surfaceTokens ?? 0
  const totalTokens = measurement?.totalTokens ?? 0
  const toolsTokens = estimateRequestToolsTokens(session)
  const messageTotalTokens = Math.max(0, totalTokens - toolsTokens)
  const scale = surfaceTokens > 0 && messageTotalTokens > surfaceTokens
    ? Math.min(3, messageTotalTokens / surfaceTokens)
    : 1
  const calibratedNodeDelta = Math.round(uncompactedNodeTokens * scale) + incomingTokens

  let baselineDelta = 0
  if (sessionState !== undefined && sessionState.compactEndSeq === lastCompactEndSeq) {
    baselineDelta = Math.max(0, effectiveContextTokens - sessionState.postCompactTotalTokens)
  }

  const deltaTokens = Math.max(calibratedNodeDelta, baselineDelta)

  return {
    incomingTokens,
    effectiveContextTokens,
    deltaTokens,
    uncompactedNodeTokens,
  }
}

/**
 * 依据当前测量结果决定是否触发压缩及触发原因。
 * 返回 `'force-220k' | 'turn-total-170k' | 'turn-delta-20k' | null`。
 */
export function decideCompactionTrigger({ effectiveContextTokens, deltaTokens, hasNewUserMessage }, config) {
  if (effectiveContextTokens >= config.forceCompactTokens) {
    return 'force-220k'
  }
  if (hasNewUserMessage) {
    if (effectiveContextTokens >= config.turnCompactTokens) {
      return 'turn-total-170k'
    }
    if (deltaTokens > config.turnDeltaTokens) {
      return 'turn-delta-20k'
    }
  }
  return null
}

/** 选择尝试顺序：正常优先保留尾单元；若尾单元占比过大或无法降到硬上限以下，则直接或回退压缩全量。 */
function buildRangePlan(ranges, trigger, effectiveContextTokens, config) {
  const { primary, full } = ranges
  if (!primary && !full) return []

  const preferFull =
    full !== null &&
    (primary === null
      || primary.tokens < MIN_PRIMARY_COMPACT_TOKENS
      || primary.tailTokens > primary.tokens
      || (trigger === 'force-220k' && effectiveContextTokens - primary.tokens >= config.forceCompactTokens))

  if (preferFull) {
    return primary && (primary.start !== full.start || primary.end !== full.end)
      ? [full, primary]
      : [full]
  }

  return full && (full.start !== primary.start || full.end !== primary.end)
    ? [primary, full]
    : [primary]
}

const brief = (error) => {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

/**
 * @param ctx - preset 作用域上下文
 * @param rawConfig - 插件配置
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  if (config.mode === 'off') return

  const callerCache = new WeakMap()
  const stateBySession = new WeakMap()

  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    if (signal?.aborted) return next()

    const session = agent?.session
    if (!session) return next()

    if (!detectT3CodeCaller(ctx, session, messages, config.mode, callerCache)) {
      return next()
    }

    const compaction = ctx.get?.('compaction')
    const meter = ctx.get?.('tokenMeter')
    if (typeof compaction?.compactRegion !== 'function' || typeof meter?.measure !== 'function') {
      return next()
    }

    const { lastCompactEndSeq, hasActiveCompaction } = inspectCompactionLog(session)
    if (hasActiveCompaction) return next()

    const incomingMessages = Array.isArray(messages) ? messages : []
    const hasNewUserMessage = incomingMessages.some(isIncomingUserMessage)

    let measurement
    try {
      measurement = meter.measure(session)
    } catch (error) {
      ctx.logger?.warn?.(`t3code-compaction: tokenMeter.measure failed: ${brief(error)}`)
      return next()
    }

    const metrics = measureContextDelta(
      session,
      measurement,
      incomingMessages,
      meter,
      stateBySession.get(session),
      lastCompactEndSeq,
    )

    const trigger = decideCompactionTrigger(
      {
        effectiveContextTokens: metrics.effectiveContextTokens,
        deltaTokens: metrics.deltaTokens,
        hasNewUserMessage,
      },
      config,
    )
    if (trigger === null) return next()

    const ranges = selectCompactionRanges(session, measurement)
    const plan = buildRangePlan(ranges, trigger, metrics.effectiveContextTokens, config)
    if (plan.length === 0) return next()

    let result = null
    let lastError
    for (const candidate of plan) {
      if (signal?.aborted) break
      try {
        result = await compaction.compactRegion(candidate.start, candidate.end, agent, signal)
        break
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
        // 若第一次尝试因摘要未缩小等原因失败，继续尝试兜底范围（如全量范围）。
      }
    }

    if (result !== null) {
      let afterTokens
      try {
        const after = meter.measure(session)
        afterTokens = after.totalTokens
        stateBySession.set(session, {
          compactEndSeq: result.endSeq,
          postCompactTotalTokens: after.totalTokens,
        })
      } catch {
        // 测量失败不影响已提交的压缩结果。
      }
      ctx.logger?.info?.(
        `t3code-compaction (${trigger}): compacted ${result.shadowedSeqs?.length ?? 0} nodes `
        + `(seqs ${result.shadowedRange?.start}-${result.shadowedRange?.end}, ~${result.shadowedTokenCount ?? 0} tokens; `
        + `before=${metrics.effectiveContextTokens}, delta=${metrics.deltaTokens}`
        + `${afterTokens !== undefined ? `, after=${afterTokens}` : ''})`,
      )

      // 硬上限 220k 场景下，如果首轮保留尾单元后仍 >= 220k，再补一次全量兜底压缩。
      if (trigger === 'force-220k' && afterTokens !== undefined && afterTokens + metrics.incomingTokens >= config.forceCompactTokens && !signal?.aborted) {
        try {
          const secondMeasurement = meter.measure(session)
          const secondRanges = selectCompactionRanges(session, secondMeasurement)
          if (secondRanges.full !== null) {
            const secondResult = await compaction.compactRegion(secondRanges.full.start, secondRanges.full.end, agent, signal)
            const finalAfter = meter.measure(session)
            stateBySession.set(session, {
              compactEndSeq: secondResult.endSeq,
              postCompactTotalTokens: finalAfter.totalTokens,
            })
            ctx.logger?.info?.(
              `t3code-compaction (${trigger} follow-up): after=${finalAfter.totalTokens}`,
            )
          }
        } catch (error) {
          if (signal?.aborted) throw error
          ctx.logger?.warn?.(`t3code-compaction (${trigger} follow-up) failed: ${brief(error)}; continuing the turn`)
        }
      }
    } else if (lastError !== undefined) {
      ctx.logger?.warn?.(`t3code-compaction (${trigger}) failed: ${brief(lastError)}; continuing the turn`)
    }

    return next()
  })
}
