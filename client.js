window.__ModuleLoader__.load({
  id: 'dsh-coding-next-preset',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Locale namespace owned by this plugin. */
    const NS = 'settings.codingNext'
    /** Settings nav id; a fresh id means the page sits beside the shipped ones. */
    const SECTION_ID = 'coding-next-prompts'
    /** Right after Agent 预设 (20). */
    const ORDER = 23
    /** Same-origin routes mounted by this bundle's Host half. */
    const ROUTES = '/api/coding-next'

    const zh = {
      nav: '编码模式提示词',
      title: '编码模式提示词',
      intro:
        '这两段只注入 native-next 的系统提示词，其它模式看到的是空。保存后从下一轮对话开始生效。',
      personaLabel: 'persona（身份）',
      personaDesc: '第一段：你是谁、在什么环境里工作。',
      prefsLabel: '编码偏好',
      prefsDesc: '第二段：怎么干活——先读后改、改完要跑、最小改动、沿用项目做法。',
      save: '保存',
      reset: '恢复默认',
      reload: '重新读取',
      saving: '保存中…',
      saved: '已保存，下一轮对话生效。',
      resetDone: '已恢复默认文本。',
      loading: '读取配置…',
      failed: '操作失败：',
      dirty: '有未保存的修改。',
      dockLabel: '自动压缩',
      dockTitle: '上下文压缩',
      usageLine: '上下文已用',
      ctxUsed: '上下文已用',
      ctxSystem: '系统提示词',
      ctxTools: '工具定义',
      ctxMessages: '对话消息',
      thresholdLabel: '自动压缩阈值',
      thresholdHint: '占用到 {percent}%（约 {tokens} tokens）时，在轮末自动压缩。',
      thresholdHintNoTokens: '占用到 {percent}% 时，在轮末自动压缩。',
      compactNow: '立即压缩',
      biliOwned: '压缩由 bili 接管：入口是 compress 工具，官方 /compact 已停用。',
      biliMissing: 'bili 已接管但代理不可达：compress 还没注册，当前没有可用的压缩入口。',
      compactShort: '压缩',
      compacting: '压缩中…',
      compactDone: '已压缩。',
      savedThreshold: '阈值已保存。'
    }

    const en = {
      nav: 'Coding mode prompts',
      title: 'Coding mode prompts',
      intro:
        'These two texts are injected only into the native-next system prompt; other modes see nothing. Changes take effect from the next turn.',
      personaLabel: 'persona (identity)',
      personaDesc: 'First section: who you are and the environment you work in.',
      prefsLabel: 'Coding preferences',
      prefsDesc: 'Second section: how to work — read before editing, run what you change, keep diffs minimal, follow project practice.',
      save: 'Save',
      reset: 'Restore defaults',
      reload: 'Reload',
      saving: 'Saving…',
      saved: 'Saved. Takes effect from the next turn.',
      resetDone: 'Default texts restored.',
      loading: 'Reading configuration…',
      failed: 'Failed: ',
      dirty: 'Unsaved changes.',
      dockLabel: 'Auto-compact',
      dockTitle: 'Context compaction',
      usageLine: 'Context used',
      ctxUsed: 'Context used',
      ctxSystem: 'System prompt',
      ctxTools: 'Tool definitions',
      ctxMessages: 'Conversation',
      thresholdLabel: 'Auto-compact threshold',
      thresholdHint: 'Compacts at the end of a turn once usage reaches {percent}% (about {tokens} tokens).',
      thresholdHintNoTokens: 'Compacts at the end of a turn once usage reaches {percent}%.',
      compactNow: 'Compact now',
      biliOwned: 'Compression is owned by bili: the entry point is the compress tool, /compact is off.',
      biliMissing: 'bili owns compression but its proxy is unreachable: compress is not registered, so there is no compaction entry right now.',
      compactShort: 'Compact',
      compacting: 'Compacting…',
      compactDone: 'Compacted.',
      savedThreshold: 'Threshold saved.'
    }

    const FIELDS = [
      { key: 'persona', label: 'personaLabel', desc: 'personaDesc', rows: 6 },
      { key: 'codingPrefs', label: 'prefsLabel', desc: 'prefsDesc', rows: 8 }
    ]

    const CSS = `
.dcn-page{display:flex;flex-direction:column;gap:16px;padding:2px 0 28px;max-width:820px}
.dcn-title{margin:0;font-size:16px;line-height:24px;font-weight:600;color:var(--dsw-alias-label-primary)}
.dcn-intro{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.dcn-field{display:flex;flex-direction:column;gap:6px}
.dcn-head{display:flex;flex-direction:column;gap:2px}
.dcn-label{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}
.dcn-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.dcn-textarea{box-sizing:border-box;width:100%;resize:vertical;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);padding:8px 10px;font-family:inherit;font-size:13px;line-height:20px;outline:none}
.dcn-textarea:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent)}
.dcn-textarea:disabled{opacity:.6}
.dcn-actions{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dcn-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:6px 14px;font-size:13px;line-height:20px;cursor:pointer}
.dcn-btn:disabled{cursor:default;opacity:.55}
.dcn-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted);font-weight:500}
.dcn-btn-primary:disabled{opacity:1;border-color:var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}
.dcn-note{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.dcn-note-ok{color:var(--dsw-alias-state-success-primary)}
.dcn-note-error{color:var(--dsw-alias-state-error-primary)}
`

    const DOCK_CSS = `
/* 顶掉官方那个「上下文已用」圆环：官方是闭源组件、槽位里没有可插东西的位置，只好由我们
   自己画一个同款（下面的 dcc-*，多出滑条与压缩按钮）并在同一行把它藏起来。
   只按**官方组件的类名**隐藏，且只在**我们已经渲染出数据**（.dcc-live）时才隐藏：
   - 不碰结构（不用 > div 之类选择器），所以绝不会连我们自己一起藏掉；
   - 官方哪天换了类名 → 这条失配 → 并排两个圆环，可修可见，不会一片空白。 */
[data-composer-dock]:has(.dcc-live) .A6Bq1a_root{display:none!important}
.dcc-root{flex:none;display:inline-flex}
.dcc-trigger{border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font-family:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-variant-numeric:tabular-nums;line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));white-space:nowrap;cursor:pointer;background:0 0;border:none;flex:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex}
.dcc-trigger:hover,.dcc-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dcc-track{fill:none;stroke:var(--dsw-alias-border-l3);stroke-width:2px}
.dcc-fill{fill:none;stroke:var(--dsw-alias-label-tertiary);stroke-width:2px;stroke-linecap:round}
.dcc-panel{z-index:1100;box-sizing:border-box;border-radius:var(--dsw-radius-lg);background:var(--dsw-specific-menu);width:min(300px,100vw - 24px);backdrop-filter:var(--dsw-menu-backdrop-filter);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent);color:var(--dsw-alias-label-secondary);cursor:default;border:0;padding:12px;font-size:12px;line-height:20px;position:fixed}
.dcc-header{align-items:center;gap:6px;display:flex}
.dcc-figures{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);margin-left:auto;font-weight:500}
.dcc-percent{color:var(--dsw-alias-label-primary);font-weight:500}
.dcc-headline{color:var(--dsw-alias-label-tertiary)}
.dcc-bar{corner-shape:round;background:var(--dsw-alias-interactive-bg-hover);border-radius:999px;gap:1px;height:4px;margin:10px 0 12px;display:flex;overflow:hidden}
.dcc-segment{background:var(--meter-tint,var(--dsw-alias-label-tertiary));border-radius:1px;flex:none;min-width:2px;height:100%}
.dcc-swatch{background:var(--meter-tint);vertical-align:baseline;border-radius:2px;width:8px;height:8px;margin-right:6px;display:inline-block}
.dcc-tintSystem{--meter-tint:var(--dsw-static-neutral-bluish-400)}
.dcc-tintTools{--meter-tint:#a78bfa}
.dcc-tintMessages{--meter-tint:var(--dsw-static-blue-450)}
.dcc-rows{margin:6px 0 0}
.dcc-row{justify-content:space-between;align-items:center;gap:12px;padding:2px 0;display:flex}
.dcc-row dt{color:var(--dsw-alias-label-secondary)}
.dcc-row dd{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary);margin:0}
.dcc-sep{border-top:1px solid var(--dsw-alias-border-l1);margin:10px -12px 10px}
.dcc-slider{box-sizing:border-box;width:100%;margin:6px 0 2px;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dcc-hint{margin:2px 0 10px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.dcc-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.dcc-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 12px;font-family:inherit;font-size:12px;line-height:18px;cursor:pointer}
.dcc-btn:disabled{cursor:default;opacity:.55}
.dcc-btn-primary{border-color:transparent;background:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary-inverted);font-weight:500}
.dcc-btn-primary:hover:not(:disabled){opacity:.88}
.dcc-note{font-size:12px;line-height:18px;overflow-wrap:anywhere}
.dcc-note-ok{color:var(--dsw-alias-state-success-primary)}
.dcc-note-error{color:var(--dsw-alias-state-error-primary)}
`

    /**
     * POST one route and normalize the answer.
     * @param route - route name under the prefix.
     * @param body - JSON body.
     * @returns the parsed payload; `{ ok: false, message }` on any failure.
     */
    async function call(route, body) {
      try {
        const response = await fetch(`${ROUTES}/${route}`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {})
        })
        const payload = await response.json().catch(() => undefined)
        if (payload === undefined || typeof payload !== 'object' || payload === null)
          return { ok: false, message: `HTTP ${response.status}` }
        return payload
      } catch (error) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    }

    /**
     * @param props - `t` (bound translator) only; every value comes from the
     *   Host routes, so the page never depends on a settings snapshot.
     */
    function CodingNextPromptsPage(props) {
      const { t } = props
      const [state, setState] = React.useState({ status: 'loading', value: {}, revision: undefined, message: '' })
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)

      const accept = (payload) => {
        if (payload.ok === true) {
          setState({ status: 'ready', value: payload.value ?? {}, revision: payload.revision, message: '' })
          setDraft({ ...(payload.value ?? {}) })
          return true
        }
        setState({ status: 'error', value: {}, revision: undefined, message: String(payload.message ?? '') })
        return false
      }

      const load = React.useCallback(async () => {
        setState((current) => ({ ...current, status: 'loading' }))
        accept(await call('read', {}))
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const ready = state.status === 'ready'
      const value = state.value
      const dirty = draft !== null && FIELDS.some((field) => (draft[field.key] ?? '') !== (value[field.key] ?? ''))

      const run = async (route, body, doneText) => {
        setBusy(true)
        setNote(null)
        try {
          const payload = await call(route, { ...body, revision: state.revision })
          if (payload.ok === true) {
            accept(payload)
            setNote({ kind: 'ok', text: t(doneText) })
            return
          }
          // 保存/恢复失败（典型是 revision 冲突）不能走 accept()：它会把 state 置为
          // error，整个表单被错误页替换，用户刚输入、尚未保存的草稿瞬间看不见了，
          // 只能 Reload 后重打。这里保留 ready 状态与草稿，只显示错误提示；旧
          // revision 也保留，重试仍会被 Host 拒绝，但用户至少能复制/对照草稿并
          // 手动 Reload，不会丢字。
          setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
        } finally {
          setBusy(false)
        }
      }

      const save = () => run('save', { section: draft ?? {} }, 'saved')
      const restore = () => run('reset', {}, 'resetDone')

      const children = [
        h('style', { key: 'style' }, CSS),
        h('h2', { className: 'dcn-title', key: 'title' }, t('title')),
        h('p', { className: 'dcn-intro', key: 'intro' }, t('intro'))
      ]

      if (state.status === 'error') {
        children.push(
          h('p', { className: 'dcn-note dcn-note-error', key: 'error' }, `${t('failed')}${state.message}`),
          h(
            'div',
            { className: 'dcn-actions', key: 'actions' },
            h('button', { className: 'dcn-btn', type: 'button', onClick: load }, t('reload'))
          )
        )
        return h('div', { className: 'dcn-page' }, children)
      }

      if (!ready || draft === null) {
        children.push(h('p', { className: 'dcn-note', key: 'loading' }, t('loading')))
        return h('div', { className: 'dcn-page' }, children)
      }

      for (const field of FIELDS) {
        children.push(
          h(
            'div',
            { className: 'dcn-field', key: field.key },
            h(
              'div',
              { className: 'dcn-head' },
              h('span', { className: 'dcn-label' }, t(field.label)),
              h('span', { className: 'dcn-desc' }, t(field.desc))
            ),
            h('textarea', {
              className: 'dcn-textarea',
              rows: field.rows,
              spellCheck: false,
              disabled: busy,
              value: draft[field.key] ?? '',
              onChange: (event) => {
                const next = event.target.value
                setDraft((current) => ({ ...(current ?? {}), [field.key]: next }))
                setNote(null)
              }
            })
          )
        )
      }

      children.push(
        h(
          'div',
          { className: 'dcn-actions', key: 'actions' },
          h(
            'button',
            {
              className: 'dcn-btn dcn-btn-primary',
              type: 'button',
              disabled: busy || !dirty,
              onClick: save
            },
            busy ? t('saving') : t('save')
          ),
          h('button', { className: 'dcn-btn', type: 'button', disabled: busy, onClick: restore }, t('reset')),
          h('button', { className: 'dcn-btn', type: 'button', disabled: busy, onClick: load }, t('reload')),
          note === null
            ? dirty
              ? h('span', { className: 'dcn-note' }, t('dirty'))
              : null
            : h('span', { className: `dcn-note dcn-note-${note.kind}` }, note.text)
        )
      )

      return h('div', { className: 'dcn-page' }, children)
    }

    /**
     * Compact token counts the way the shipped meter does.
     * @param value - token count
     * @returns short localized count
     */
    function shortTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      if (value < 1e3) return String(Math.round(value))
      if (value < 1e6) return `${Math.round(value / 1e2) / 10}K`
      return `${Math.round(value / 1e4) / 100}M`
    }

    /** Ring geometry, same as the shipped meter: 14px viewBox, 2px stroke. */
    const RING_RADIUS = 5.5
    const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

    /** `createPortal` when the page exposes react-dom, else render in place. */
    let createPortal = null
    try {
      const reactDom = require('react-dom')
      if (typeof reactDom?.createPortal === 'function') createPortal = reactDom.createPortal
    } catch {
      createPortal = null
    }

    /**
     * The shipped context meter, re-drawn with the auto-compact threshold slider and a
     * manual `/compact` button inside the same popover.
     *
     * The shipped meter has no slot to extend, so this component replaces its spot in
     * `conversation.composer.dock` visually (the stylesheet hides the original) and
     * reads the same two Host projections: `contextPressure` and `contextBreakdown`.
     * Without projections it still shows the usage the Host route reports.
     * @param props - `sessionId`, framework `useProjection`, and the bound translator
     */
    function ContextMeterPlus(props) {
      const { sessionId, t } = props
      const useProjection =
        typeof props.useProjection === 'function' ? props.useProjection : () => undefined
      const pressure = useProjection('contextPressure')
      const breakdown = useProjection('contextBreakdown')

      const [open, setOpen] = React.useState(false)
      const [position, setPosition] = React.useState(null)
      const [remote, setRemote] = React.useState({
        threshold: 0.35,
        usedTokens: undefined,
        contextWindow: undefined,
        owner: 'dsh',
        compressAvailable: false
      })
      const [draft, setDraft] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [note, setNote] = React.useState(null)
      // null = 还没问过；false = Host 那半边不在（上下文压缩包被关掉了）→ 整个组件不渲染，
      // 官方计量器自然显示出来，不留下一个点了会报错的孤儿按钮。
      const [available, setAvailable] = React.useState(null)
      const rootRef = React.useRef(null)
      const panelRef = React.useRef(null)
      const saveTimer = React.useRef(null)
      // 本组件本次挂载是否已经确定「不再走备用面板」。一旦独立面板接管、或 Host
      // 路由第一次拒绝（独立安装时就是 404），就永久停掉轮询；渲染末尾的 return null
      // 拦不住已经排上的 effect / interval，所以必须在发请求之前看这个标记。
      const stoppedRef = React.useRef(false)

      /**
       * 向本包的 Host 路由问一次状态。
       * @returns {Promise<boolean>} 是否继续轮询（false = 面板不可用或主面板已接管）
       */
      const refresh = React.useCallback(async () => {
        // 独立包 dsh-compact-panel 的客户端立了旗子：它自己会读自己的 Host 路由，
        // 这里连一次都不能发。注意要放在 call() 之前——只在渲染末尾 return null
        // 的话，下面的 mount / 重试 / 打开弹窗三个 effect 仍会照常轮询。
        if (globalThis.__dshCompactPanelClient === true) {
          stoppedRef.current = true
          setAvailable(false)
          return false
        }
        // 只试一次：这不是可以靠重试恢复的暂时性错误（独立安装没有 /compact 路由，
        // 失败就是 404/405）。过去这里会在 12 秒里再试 6 次，每次都 404。
        if (stoppedRef.current) return false
        const payload = await call('compact/state', { sessionId })
        // 请求在飞的时候独立包客户端才挂上：丢弃结果并停表。
        if (globalThis.__dshCompactPanelClient === true) {
          stoppedRef.current = true
          setAvailable(false)
          return false
        }
        if (payload.ok !== true) {
          stoppedRef.current = true
          setAvailable(false)
          return false
        }
        setAvailable(true)
        setRemote({
          threshold: typeof payload.threshold === 'number' ? payload.threshold : 0.35,
          usedTokens: typeof payload.usedTokens === 'number' ? payload.usedTokens : undefined,
          contextWindow: typeof payload.contextWindow === 'number' ? payload.contextWindow : undefined,
          // bili 生效时压缩归它：面板不再提供 /compact 入口，只报状态。
          owner: payload.owner === 'bili' ? 'bili' : 'dsh',
          compressAvailable: payload.compressAvailable === true
        })
        return true
      }, [sessionId])

      React.useEffect(() => {
        void refresh()
      }, [refresh])

      // 新会话刚建好时 Host 那边还没有占用读数；退一步重试几次，拿不到就一直退回官方计量器。
      // 第一次失败后 refresh() 返回 false，立刻清掉 interval（不再发请求）。
      React.useEffect(() => {
        if (globalThis.__dshCompactPanelClient === true) return undefined
        let tries = 0
        const timer = setInterval(async () => {
          tries += 1
          const alive = await refresh()
          if (!alive || tries >= 6) clearInterval(timer)
        }, 2000)
        return () => clearInterval(timer)
      }, [refresh])

      const placePanel = React.useCallback(() => {
        const element = rootRef.current
        if (element === null || typeof window === 'undefined') return
        const rect = element.getBoundingClientRect()
        const width = Math.min(300, window.innerWidth - 24)
        const right = Math.max(12, Math.min(window.innerWidth - rect.right, window.innerWidth - width - 12))
        setPosition({ right, bottom: Math.max(12, window.innerHeight - rect.top + 8) })
      }, [])

      React.useEffect(() => {
        if (!open) return undefined
        // 打开弹窗后的轮询同样受 stoppedRef / 独立面板旗子约束；失败一次即停表。
        let timer = null
        const tick = async () => {
          const alive = await refresh()
          if (!alive && timer !== null) clearInterval(timer)
        }
        void tick()
        timer = setInterval(() => void tick(), 3000)
        placePanel()
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setOpen(false)
        }
        const onPointerDown = (event) => {
          const root = rootRef.current
          const panel = panelRef.current
          if (root !== null && root.contains(event.target)) return
          if (panel !== null && panel.contains(event.target)) return
          setOpen(false)
        }
        document.addEventListener('keydown', onKeyDown)
        document.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('resize', placePanel)
        window.addEventListener('scroll', placePanel, true)
        return () => {
          clearInterval(timer)
          document.removeEventListener('keydown', onKeyDown)
          document.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('resize', placePanel)
          window.removeEventListener('scroll', placePanel, true)
        }
      }, [open, refresh, placePanel])

      React.useEffect(
        () => () => {
          if (saveTimer.current !== null) clearTimeout(saveTimer.current)
        },
        []
      )

      const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens ?? remote.usedTokens
      const contextWindow = pressure?.contextWindow ?? remote.contextWindow
      const usagePercent =
        usedTokens === undefined || contextWindow === undefined
          ? undefined
          : Math.min(100, Math.round((usedTokens / contextWindow) * 100))

      const thresholdPercent = draft ?? Math.round(remote.threshold * 100)
      const thresholdTokens =
        contextWindow === undefined ? undefined : Math.round((thresholdPercent / 100) * contextWindow)
      // bili 接管时官方 /compact 那条命令被它的 gate 关掉了，滑条与按钮都没有意义。
      const biliOwns = remote.owner === 'bili'
      const biliLive = biliOwns && remote.compressAvailable === true

      const breakdownTotal =
        breakdown === undefined ? 0 : breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens
      const segments =
        usagePercent === undefined
          ? []
          : (breakdown === undefined || breakdownTotal === 0
              ? [{ key: 'total', tint: undefined, width: usagePercent }]
              : [
                  { key: 'systemTokens', tint: 'dcc-tintSystem', width: (usagePercent * breakdown.systemTokens) / breakdownTotal },
                  { key: 'toolsTokens', tint: 'dcc-tintTools', width: (usagePercent * breakdown.toolsTokens) / breakdownTotal },
                  {
                    key: 'messageTokens',
                    tint: 'dcc-tintMessages',
                    width: (usagePercent * breakdown.messageTokens) / breakdownTotal
                  }
                ]
            ).filter((segment) => segment.width > 0)

      const onSlide = (event) => {
        const next = Number(event.target.value)
        if (!Number.isFinite(next)) return
        setDraft(next)
        setNote(null)
        if (saveTimer.current !== null) clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(async () => {
          // sessionId **必须**带上：阈值是按预设分开存的，Host 要先拿这个会话
          // 认出它属于哪个预设（compact-control.js 的 threshold() 第一句就是
          // `agentOf(body?.sessionId)`）。少了它，那条路由只能回一句
          // 「拿不到这个会话……阈值没有保存」——而滑条看起来还能拖。
          //
          // 这里以前漏了这一项，只在「独立压缩面板的浏览器模块没挂上、由这条
          // 备用面板接管」时才暴露：主路径上 dsh-compact-panel 那边一直带着它，
          // 所以两头各自看都没毛病，只有联测才复现。
          const payload = await call('compact/threshold', { sessionId, threshold: next / 100 })
          if (payload.ok === true) {
            setRemote((current) => ({ ...current, threshold: payload.threshold }))
            setDraft(null)
            setNote({ kind: 'ok', text: t('savedThreshold') })
          } else {
            setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
          }
        }, 320)
      }

      const runNow = async () => {
        setBusy(true)
        setNote(null)
        try {
          const payload = await call('compact/run', { sessionId })
          if (payload.ok === true) setNote({ kind: 'ok', text: String(payload.text ?? '') || t('compactDone') })
          else setNote({ kind: 'error', text: `${t('failed')}${String(payload.message ?? '')}` })
          await refresh()
        } finally {
          setBusy(false)
        }
      }

      // 独立包 dsh-compact-panel 的客户端会立自己的旗子（它自带同一套面板）。
      // 旗子立着就不再渲染，免得两个圆环；它没被登记上的这一版，这里继续兜底。
      if (globalThis.__dshCompactPanelClient === true) return null
      if (available === false) return null
      if (usedTokens === undefined) return null

      const reading = usagePercent === undefined ? '' : `${usagePercent}%`
      const tooltip = usagePercent === undefined ? t('usageLine') : t('ctxUsed') + ' ' + reading

      const trigger = h(
        'button',
        {
          key: 'trigger',
          type: 'button',
          className: 'dcc-trigger dcc-live',
          'aria-label': tooltip,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: tooltip,
          onClick: () => setOpen((value) => !value)
        },
        h(
          'svg',
          { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': true },
          h('circle', { className: 'dcc-track', cx: 7, cy: 7, r: RING_RADIUS }),
          h('circle', {
            className: 'dcc-fill',
            cx: 7,
            cy: 7,
            r: RING_RADIUS,
            strokeDasharray: `${(RING_CIRCUMFERENCE * (usagePercent ?? 0)) / 100} ${RING_CIRCUMFERENCE}`,
            transform: 'rotate(-90 7 7)'
          })
        ),
        h('span', null, reading === '' ? t('usageLine') : reading)
      )

      const children = [h('style', { key: 'style' }, DOCK_CSS), h('div', { ref: rootRef, key: 'root' }, trigger)]

      if (open) {
        const rows = []
        rows.push(
          h(
            'div',
            { className: 'dcc-header', key: 'header' },
            h('span', { className: 'dcc-headline' }, t('ctxUsed')),
            reading === '' ? null : h('span', { className: 'dcc-percent' }, reading),
            h(
              'span',
              { className: 'dcc-figures' },
              contextWindow === undefined
                ? `~${shortTokens(usedTokens)}`
                : `~${shortTokens(usedTokens)} / ${shortTokens(contextWindow)}`
            )
          )
        )
        rows.push(
          h(
            'div',
            { className: 'dcc-bar', key: 'bar' },
            segments.map((segment) =>
              h('div', {
                key: segment.key,
                className: segment.tint === undefined ? 'dcc-segment' : `dcc-segment ${segment.tint}`,
                style: { width: `${segment.width}%` }
              })
            )
          )
        )
        if (breakdown !== undefined) {
          const legend = [
            { key: 'systemTokens', label: 'ctxSystem', tint: 'dcc-tintSystem' },
            { key: 'toolsTokens', label: 'ctxTools', tint: 'dcc-tintTools' },
            { key: 'messageTokens', label: 'ctxMessages', tint: 'dcc-tintMessages' }
          ]
          rows.push(
            h(
              'dl',
              { className: 'dcc-rows', key: 'rows' },
              legend.map((row) =>
                h(
                  'div',
                  { className: 'dcc-row', key: row.key },
                  h(
                    'dt',
                    null,
                    h('span', { className: `dcc-swatch ${row.tint}`, 'aria-hidden': true }),
                    t(row.label)
                  ),
                  h('dd', null, `~${shortTokens(breakdown[row.key])}`)
                )
              )
            )
          )
        }
        rows.push(h('div', { className: 'dcc-sep', key: 'sep' }))
        if (biliOwns) {
          // bili 接管：滑条与「立即压缩」都失效，只报一行状态。
          rows.push(
            h(
              'p',
              { className: `dcc-note ${biliLive ? 'dcc-note-ok' : 'dcc-note-error'}`, key: 'bili' },
              biliLive ? t('biliOwned') : t('biliMissing')
            )
          )
        } else {
          rows.push(
            h(
              'div',
              { className: 'dcc-row', key: 'threshold' },
              h('span', null, t('thresholdLabel')),
              h('span', { className: 'dcc-percent' }, `${thresholdPercent}%`)
            )
          )
          rows.push(
            h('input', {
              key: 'slider',
              className: 'dcc-slider',
              type: 'range',
              min: 1,
              max: 99,
              step: 1,
              value: thresholdPercent,
              'aria-label': t('thresholdLabel'),
              onChange: onSlide
            })
          )
          rows.push(
            h(
              'p',
              { className: 'dcc-hint', key: 'hint' },
              thresholdTokens === undefined
                ? t('thresholdHintNoTokens', { percent: thresholdPercent })
                : t('thresholdHint', { percent: thresholdPercent, tokens: shortTokens(thresholdTokens) })
            )
          )
        }
        rows.push(
          h(
            'div',
            { className: 'dcc-actions', key: 'actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'dcc-btn dcc-btn-primary',
                disabled: busy || biliOwns,
                onClick: runNow
              },
              busy ? t('compacting') : t('compactNow')
            ),
            note === null ? null : h('span', { className: `dcc-note dcc-note-${note.kind}` }, note.text)
          )
        )

        const panel = h(
          'div',
          {
            ref: panelRef,
            className: 'dcc-panel',
            role: 'dialog',
            'aria-label': t('ctxUsed'),
            style: position ?? { visibility: 'hidden', left: 0, top: 0 }
          },
          rows
        )
        children.push(
          createPortal !== null && typeof document !== 'undefined'
            ? createPortal(panel, document.body)
            : h('div', { key: 'panel' }, panel)
        )
      }

      return h('div', { className: 'dcc-root' }, children)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'coding-next-settings: copy dictionaries')
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: SECTION_ID,
              order: ORDER,
              label: () => t('nav'),
              locale: NS
            },
            () => h(CodingNextPromptsPage, { t })
          )
        )
        // 上下文占用：官方那个计量器没有槽位可扩展，这里顶替它的位置渲染同款，
        // 弹窗里多出阈值滑条与「立即压缩」。投影与翻译器由槽位框架注入。
        ctx.slots.inject('conversation.composer.dock', () =>
          ctx.slots.register(
            {
              name: 'conversation.composer.dock',
              id: 'coding-next-context',
              order: 0,
              locale: NS,
              inject: (sessionId) => ({ sessionId })
            },
            (props) => h(ContextMeterPlus, { ...props, sessionId: props?.sessionId, t })
          )
        )
      }
    }
  }
})
