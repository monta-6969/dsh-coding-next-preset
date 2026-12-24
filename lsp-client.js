/**
 * 极简零依赖 LSP（Language Server Protocol）JSON-RPC 2.0 Stdio 客户端与生命周期管理器（3B）。
 *
 * 设计要点：
 * - 懒启动：按 `(serverId, rootDir)` 在首次查询或改后诊断时才拉起对应 Language Server；
 *   机器或项目未安装语言服务器时零开销、直接降级，不报错打断流程。
 * - 自动发现本地与全局可执行文件：优先项目内 `node_modules/.bin` / `.venv`，其次全局 `PATH`。
 * - 完整处理多字节 UTF-8 `Content-Length` 帧、服务端反向请求（避免严格 LSP 挂起）、
 *   文档增量同步（`didOpen`/`didChange`/`didSave`）、`publishDiagnostics` 推送缓存、
 *   以及空闲回收与插件卸载时的优雅停机（无孤儿进程）。
 */

import { spawn } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { cmdShimInvocation, findLocalBinary, findNearestRoot } from './fast-diagnostics.js'

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii')
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_DIAGNOSTICS_WAIT_MS = 2_000
const DEFAULT_DIAGNOSTICS_SETTLE_MS = 250
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000
const MISSING_CACHE_TTL_MS = 60_000

const SEVERITY_MAP = {
  1: 'error',
  2: 'warning',
  3: 'information',
  4: 'hint',
}

/**
 * 内置语言服务器目录（按常见编程语言覆盖）。
 * 每项声明：扩展名集合、根目录标记、候选二进制与参数、生态查找方式。
 */
export const BUILTIN_SERVERS = [
  {
    id: 'typescript',
    extensions: new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']),
    rootMarkers: ['tsconfig.json', 'jsconfig.json', 'package.json', '.git'],
    ecosystem: 'node',
    candidates: [
      { bin: 'typescript-language-server', args: ['--stdio'] },
    ],
  },
  {
    id: 'python',
    extensions: new Set(['.py', '.pyi']),
    rootMarkers: ['pyproject.toml', 'pyrightconfig.json', 'setup.py', 'requirements.txt', '.git'],
    ecosystem: 'python',
    candidates: [
      { bin: 'basedpyright-langserver', args: ['--stdio'] },
      { bin: 'pyright-langserver', args: ['--stdio'] },
      { bin: 'pylsp', args: [] },
    ],
  },
  {
    id: 'rust',
    extensions: new Set(['.rs']),
    rootMarkers: ['Cargo.toml', '.git'],
    ecosystem: 'global',
    candidates: [
      { bin: 'rust-analyzer', args: [] },
    ],
  },
  {
    id: 'go',
    extensions: new Set(['.go']),
    rootMarkers: ['go.mod', 'go.work', '.git'],
    ecosystem: 'global',
    candidates: [
      { bin: 'gopls', args: [] },
    ],
  },
  {
    id: 'clangd',
    extensions: new Set(['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx']),
    rootMarkers: ['compile_commands.json', 'CMakeLists.txt', '.clangd', '.git'],
    ecosystem: 'global',
    candidates: [
      { bin: 'clangd', args: ['--background-index=false'] },
    ],
  },
]

const LANGUAGE_IDS = {
  '.ts': 'typescript',
  '.tsx': 'typescriptreact',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascriptreact',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.py': 'python',
  '.pyi': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.c': 'c',
  '.h': 'c',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
  '.hxx': 'cpp',
}

/** @param {string} filePath */
export function languageIdForPath(filePath) {
  return LANGUAGE_IDS[path.extname(filePath).toLowerCase()] ?? 'plaintext'
}

/** @param {string} filePath */
export function toFileUri(filePath) {
  return pathToFileURL(path.resolve(filePath)).href
}

/** @param {string} uri */
export function fromFileUri(uri) {
  try {
    return fileURLToPath(uri)
  } catch {
    return uri
  }
}

/**
 * 归一化 URI 作为 Map key（Windows 盘符大小写不敏感）。
 * @param {string} uri
 */
function normalizeUriKey(uri) {
  if (process.platform !== 'win32') return uri
  try {
    return path.resolve(fileURLToPath(uri)).toLowerCase()
  } catch {
    return uri.toLowerCase()
  }
}

/** @param {string} targetPath */
async function fileExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

/**
 * 在 PATH 中查找可执行文件（避免启动不存在的进程再捕获错误）。
 * @param {string} binName
 * @returns {Promise<string | undefined>}
 */
async function findInPath(binName) {
  const envPath = process.env.PATH || process.env.Path || ''
  if (!envPath) return undefined
  const isWin = process.platform === 'win32'
  const pathext = isWin
    ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : ['']
  const dirs = envPath.split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of pathext) {
      const candidate = path.join(dir, isWin && !path.extname(binName) ? `${binName}${ext}` : binName)
      if (await fileExists(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * 编码单条 LSP JSON-RPC 消息（按 UTF-8 字节长度计算 Content-Length）。
 * @param {object} payload
 * @returns {Buffer}
 */
export function encodeLspMessage(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii')
  return Buffer.concat([header, body])
}

/**
 * 增量 LSP JSON-RPC 帧解析器。
 */
export class LspMessageParser {
  #buffer = Buffer.alloc(0)
  #onMessage

  /** @param {(message: any) => void} onMessage */
  constructor(onMessage) {
    this.#onMessage = onMessage
  }

  /** @param {Buffer} chunk */
  push(chunk) {
    this.#buffer = this.#buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.#buffer, chunk])
    while (true) {
      const headerEnd = this.#buffer.indexOf(HEADER_DELIMITER)
      if (headerEnd === -1) return
      const headerText = this.#buffer.subarray(0, headerEnd).toString('ascii')
      const match = headerText.match(/Content-Length:\s*(\d+)/i)
      if (!match) {
        // 跳过损坏头，防止死循环
        this.#buffer = this.#buffer.subarray(headerEnd + HEADER_DELIMITER.length)
        continue
      }
      const contentLength = Number(match[1])
      const bodyStart = headerEnd + HEADER_DELIMITER.length
      const frameEnd = bodyStart + contentLength
      if (this.#buffer.length < frameEnd) return
      const bodyText = this.#buffer.subarray(bodyStart, frameEnd).toString('utf8')
      this.#buffer = this.#buffer.subarray(frameEnd)
      try {
        this.#onMessage(JSON.parse(bodyText))
      } catch {
        // 忽略非法 JSON 帧
      }
    }
  }
}

/**
 * 单个 Language Server 子进程会话。
 */
export class LspClient {
  #serverId
  #rootDir
  #command
  #args
  #proc = null
  #nextId = 1
  #pending = new Map()
  #docs = new Map()
  #diagnostics = new Map()
  #diagnosticsRevision = 0
  #diagWaiters = new Map()
  #initPromise = null
  #closed = false
  #lastUsedAt = Date.now()
  #logger
  #capabilities = {}

  /**
   * @param {{ serverId: string, rootDir: string, command: string, args: string[], logger?: any }} options
   */
  constructor({ serverId, rootDir, command, args, logger }) {
    this.#serverId = serverId
    this.#rootDir = path.resolve(rootDir)
    this.#command = command
    this.#args = args
    this.#logger = logger
  }

  get serverId() { return this.#serverId }
  get rootDir() { return this.#rootDir }
  get lastUsedAt() { return this.#lastUsedAt }
  get closed() { return this.#closed }

  /** 确保进程已启动并完成 LSP initialize / initialized 握手。 */
  async start(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    if (this.#closed) throw new Error(`LSP client ${this.#serverId} is closed`)
    if (this.#initPromise) return this.#initPromise
    this.#initPromise = this.#doStart(timeoutMs).catch((error) => {
      this.#initPromise = null
      this.dispose().catch(() => {})
      throw error
    })
    return this.#initPromise
  }

  async #doStart(timeoutMs) {
    const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.#command)
    const spec = isWinCmd
      ? cmdShimInvocation(this.#command, this.#args)
      : { file: this.#command, argv: this.#args }

    const proc = spawn(spec.file, spec.argv, {
      cwd: this.#rootDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
    })
    this.#proc = proc

    const parser = new LspMessageParser((message) => this.#handleMessage(message))
    proc.stdout.on('data', (chunk) => parser.push(chunk))
    // 消费 stderr 避免管道满阻塞子进程
    proc.stderr.on('data', () => {})

    const onExit = (reason) => {
      this.#closed = true
      for (const [, entry] of this.#pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error(`LSP ${this.#serverId} exited (${reason})`))
      }
      this.#pending.clear()
      for (const [, waiters] of this.#diagWaiters) {
        for (const waiter of waiters) waiter.resolve()
      }
      this.#diagWaiters.clear()
    }

    proc.on('error', (err) => onExit(err.message))
    proc.on('exit', (code, signal) => onExit(`code=${code}, signal=${signal}`))

    const rootUri = toFileUri(this.#rootDir)
    const initResult = await this.request('initialize', {
      processId: process.pid,
      rootPath: this.#rootDir,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.#rootDir) }],
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
        },
        textDocument: {
          synchronization: { didSave: true },
          publishDiagnostics: { relatedInformation: true },
          definition: { linkSupport: true },
          references: {},
          hover: { contentFormat: ['plaintext', 'markdown'] },
        },
      },
    }, timeoutMs)

    this.#capabilities = initResult?.capabilities ?? {}
    this.notify('initialized', {})
  }

  #handleMessage(message) {
    // 响应我们发出的请求
    if (message.id !== undefined && !message.method) {
      const entry = this.#pending.get(message.id)
      if (!entry) return
      this.#pending.delete(message.id)
      clearTimeout(entry.timer)
      if (message.error) {
        entry.reject(new Error(message.error.message || `LSP error ${message.error.code}`))
      } else {
        entry.resolve(message.result)
      }
      return
    }

    // 服务端反向请求：必须按各方法的返回契约回复，否则部分 LSP（pyright/tsserver/rust-analyzer）
    // 会卡住。过去除 workspace/configuration 外一律回 result:null —— 对要求
    // `{applied}` / `{success}` 的请求这是不合法的成功响应，对未知方法则应是
    // JSON-RPC MethodNotFound，而不是假装成功。见 #answerServerRequest。
    if (message.id !== undefined && message.method) {
      this.#send({ jsonrpc: '2.0', id: message.id, ...this.#answerServerRequest(message.method, message.params) })
      return
    }

    // 服务端通知
    if (message.method === 'textDocument/publishDiagnostics') {
      const uri = message.params?.uri
      if (typeof uri !== 'string') return
      const key = normalizeUriKey(uri)
      const list = Array.isArray(message.params?.diagnostics) ? message.params.diagnostics : []
      this.#diagnostics.set(key, {
        uri,
        version: message.params?.version,
        receivedAt: Date.now(),
        revision: ++this.#diagnosticsRevision,
        diagnostics: list.map(normalizeLspDiagnostic),
      })
      const waiters = this.#diagWaiters.get(key)
      if (waiters) {
        for (const waiter of waiters) waiter.onUpdate()
      }
    }
  }

  /**
   * 计算一条服务端反向请求的 JSON-RPC 响应体（不含 id）。
   * 不能把“没实现”当成 result:null 的成功响应：LSP 不同方法的返回形状不同
   * （`workspace/applyEdit` 要 `{applied}`、`window/showDocument` 要 `{success}`、
   * `workspace/workspaceFolders` 要文件夹数组或 null），而未知方法按 JSON-RPC 2.0
   * 必须回 `-32601 MethodNotFound`。
   * @param {string} method
   * @param {any} params
   * @returns {{ result: any } | { error: { code: number, message: string } }}
   */
  #answerServerRequest(method, params) {
    switch (method) {
      case 'workspace/configuration': {
        const items = Array.isArray(params?.items) ? params.items : []
        return { result: items.map(() => ({})) }
      }
      case 'workspace/workspaceFolders':
        // initialize 时已经声明并上报了同一个 workspace folder；null 表示“没有打开文件夹”。
        return { result: [{ uri: toFileUri(this.#rootDir), name: path.basename(this.#rootDir) }] }
      case 'workspace/applyEdit':
        // 本客户端没有编辑入口（也未声明 workspaceEdit.applyEdit 能力）；如实回复未应用。
        return {
          result: {
            applied: false,
            failureReason: 'coding-next LSP client does not apply workspace edits',
          },
        }
      case 'window/showDocument':
        return { result: { success: false } }
      case 'window/showMessageRequest':
        // null 是规范允许的“用户未选择任何操作”。
        return { result: null }
      case 'client/registerCapability':
      case 'client/unregisterCapability':
      case 'window/workDoneProgress/create':
      case 'workspace/semanticTokens/refresh':
      case 'workspace/codeLens/refresh':
      case 'workspace/inlayHint/refresh':
      case 'workspace/diagnostic/refresh':
        // 这些请求的合法成功结果就是 null；确认收到即可。
        return { result: null }
      default:
        return { error: { code: -32601, message: `Method not found: ${method}` } }
    }
  }

  #send(payload) {
    if (this.#closed || !this.#proc?.stdin?.writable) return false
    try {
      this.#proc.stdin.write(encodeLspMessage(payload))
      return true
    } catch {
      return false
    }
  }

  /**
   * 发送 JSON-RPC 请求并等待响应。
   * @param {string} method
   * @param {any} params
   * @param {number} [timeoutMs]
   * @param {AbortSignal} [signal]
   */
  request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS, signal) {
    this.#lastUsedAt = Date.now()
    if (this.#closed || !this.#proc?.stdin?.writable) {
      return Promise.reject(new Error(`LSP ${this.#serverId} is not running`))
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`LSP request ${method} aborted`))
    }
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        if (!this.#pending.delete(id)) return
        cleanup()
        this.notify('$/cancelRequest', { id })
        reject(new Error(`LSP request ${method} aborted`))
      }
      const timer = setTimeout(() => {
        if (!this.#pending.delete(id)) return
        cleanup()
        this.notify('$/cancelRequest', { id })
        reject(new Error(`LSP request ${method} timed out after ${timeoutMs}ms`))
      }, timeoutMs)

      signal?.addEventListener('abort', onAbort, { once: true })
      this.#pending.set(id, {
        timer,
        resolve: (value) => { cleanup(); resolve(value) },
        reject: (err) => { cleanup(); reject(err) },
      })

      if (!this.#send({ jsonrpc: '2.0', id, method, params })) {
        this.#pending.delete(id)
        cleanup()
        reject(new Error(`Failed to write LSP request ${method}`))
      }
    })
  }

  /** @param {string} method @param {any} params */
  notify(method, params) {
    this.#lastUsedAt = Date.now()
    this.#send({ jsonrpc: '2.0', method, params })
  }

  /**
   * 同步磁盘上的最新文件内容到 LSP（首次 didOpen，后续内容变化则 didChange + didSave）。
   * @param {string} filePath
   * @returns {Promise<{ uri: string, key: string, changed: boolean }>}
   */
  async syncDocument(filePath) {
    this.#lastUsedAt = Date.now()
    const resolved = path.resolve(filePath)
    const uri = toFileUri(resolved)
    const key = normalizeUriKey(uri)
    const text = await readFile(resolved, 'utf8')
    const existing = this.#docs.get(key)
    if (!existing) {
      const languageId = languageIdForPath(resolved)
      this.#docs.set(key, { uri, version: 1, text, languageId })
      this.notify('textDocument/didOpen', {
        textDocument: { uri, languageId, version: 1, text },
      })
      return { uri, key, changed: true }
    }
    if (existing.text !== text) {
      existing.version += 1
      existing.text = text
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text }],
      })
      this.notify('textDocument/didSave', {
        textDocument: { uri },
        text,
      })
      return { uri, key, changed: true }
    }
    return { uri, key, changed: false }
  }

  /**
   * 获取指定文件的最新 LSP 诊断。
   * 同步文件后，若支持 pull diagnostic 则优先拉取，否则等待 publishDiagnostics 推送。
   * @param {string} filePath
   * @param {{ waitMs?: number, settleMs?: number, signal?: AbortSignal }} [options]
   */
  async getDiagnostics(filePath, options = {}) {
    await this.start()
    const waitMs = options.waitMs ?? DEFAULT_DIAGNOSTICS_WAIT_MS
    const settleMs = options.settleMs ?? DEFAULT_DIAGNOSTICS_SETTLE_MS
    // 单调递增代号，判断“本次同步之后是否收到过新结果”。不用毫秒时间戳：
    // 同一毫秒内先收到旧推送、再同步并拉取失败时，receivedAt >= beforeSync 会把旧缓存误当新鲜。
    const beforeSyncRevision = this.#diagnosticsRevision
    const { uri, key, changed } = await this.syncDocument(filePath)
    const signal = options.signal

    // 若服务端声明支持 LSP 3.17 textDocument/diagnostic pull，直接拉取最可靠
    if (this.#capabilities?.diagnosticProvider) {
      let pullError
      try {
        const report = await this.request('textDocument/diagnostic', {
          textDocument: { uri },
        }, waitMs, signal)
        if (report?.kind === 'full' && Array.isArray(report.items)) {
          const diagnostics = report.items.map(normalizeLspDiagnostic)
          this.#diagnostics.set(key, {
            uri,
            receivedAt: Date.now(),
            revision: ++this.#diagnosticsRevision,
            diagnostics,
          })
          return diagnostics
        }
        pullError = new Error(`LSP ${this.#serverId} returned no usable full diagnostic report`)
      } catch (error) {
        pullError = error
      }

      // 拉取失败（超时 / 中止 / 报告格式异常）绝不能拿编辑前的缓存冒充最新结果：
      // 已修好的旧错误会被反复报出来，新引入的错误则会被掩盖。中止直接抛出。
      if (signal?.aborted) throw pullError
      const cached = this.#diagnostics.get(key)
      // 文档内容没变时，旧缓存仍对应同一份内容，可以复用。
      if (!changed && cached) return cached.diagnostics
      // 少数服务器同时支持 pull 与 publish：若拉取失败期间已收到本次同步后的推送，
      // 这份推送是新鲜的，可以兜底；否则等一次推送（有些服务器拉取超时后仍会推）。
      if (!(cached && cached.revision > beforeSyncRevision)) {
        await this.#waitForDiagnostics(key, waitMs, settleMs, signal)
      }
      if (signal?.aborted) throw pullError
      const fresh = this.#diagnostics.get(key)
      if (fresh && fresh.revision > beforeSyncRevision) return fresh.diagnostics
      throw pullError
    }

    const cached = this.#diagnostics.get(key)
    if (!changed && cached) return cached.diagnostics

    // 若在 syncDocument 期间已经收到新推送，无需再傻等满 waitMs
    if (!(cached && cached.revision > beforeSyncRevision)) {
      await this.#waitForDiagnostics(key, waitMs, settleMs, signal)
    }
    const fresh = this.#diagnostics.get(key)
    if (fresh && fresh.revision > beforeSyncRevision) return fresh.diagnostics
    // 内容已变却没有等到新推送：同样不能返回上一版内容的缓存（旧错误/旧“无错”都会误导）。
    // 首次打开且从未有过缓存时保留原来的 []（best-effort）；有旧缓存则明确失败，
    // 让 diagnoseFile 走快速检查回退，而不是拿旧结果冒充新结果。
    if (cached) {
      throw new Error(`LSP ${this.#serverId} did not publish fresh diagnostics for ${uri} within ${waitMs}ms`)
    }
    return []
  }

  #waitForDiagnostics(key, waitMs, settleMs, signal) {
    if (signal?.aborted || this.#closed) return Promise.resolve()
    return new Promise((resolve) => {
      let settleTimer = null
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(maxTimer)
        if (settleTimer) clearTimeout(settleTimer)
        signal?.removeEventListener('abort', finish)
        const set = this.#diagWaiters.get(key)
        if (set) {
          set.delete(waiter)
          if (set.size === 0) this.#diagWaiters.delete(key)
        }
        resolve()
      }
      const waiter = {
        resolve: finish,
        onUpdate: () => {
          if (settleTimer) clearTimeout(settleTimer)
          settleTimer = setTimeout(finish, settleMs)
        },
      }
      let set = this.#diagWaiters.get(key)
      if (!set) this.#diagWaiters.set(key, set = new Set())
      set.add(waiter)
      const maxTimer = setTimeout(finish, waitMs)
      signal?.addEventListener('abort', finish, { once: true })
    })
  }

  /**
   * 跳转到符号定义（输入 1-based line/character）。
   * @param {string} filePath
   * @param {number} line1
   * @param {number} char1
   * @param {{ timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async definition(filePath, line1, char1, options = {}) {
    await this.start()
    const { uri } = await this.syncDocument(filePath)
    const raw = await this.request('textDocument/definition', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char1 - 1) },
    }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, options.signal)
    return normalizeLocations(raw)
  }

  /**
   * 查找符号全部引用（输入 1-based line/character）。
   * @param {string} filePath
   * @param {number} line1
   * @param {number} char1
   * @param {{ includeDeclaration?: boolean, timeoutMs?: number, signal?: AbortSignal }} [options]
   */
  async references(filePath, line1, char1, options = {}) {
    await this.start()
    const { uri } = await this.syncDocument(filePath)
    const raw = await this.request('textDocument/references', {
      textDocument: { uri },
      position: { line: Math.max(0, line1 - 1), character: Math.max(0, char1 - 1) },
      context: { includeDeclaration: options.includeDeclaration ?? true },
    }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, options.signal)
    return normalizeLocations(raw)
  }

  /** 优雅停机并等待子进程退出释放句柄（避免 Windows cwd 句柄残留与孤儿进程）。 */
  async dispose() {
    if (this.#closed && !this.#proc) return
    const proc = this.#proc
    const waitForExit = (child, timeoutMs) => new Promise((resolve) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) {
        resolve(true)
        return
      }
      let settled = false
      const done = (exited) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.off('exit', onExit)
        resolve(exited)
      }
      const onExit = () => done(true)
      const timer = setTimeout(() => done(false), timeoutMs)
      child.once('exit', onExit)
    })

    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        await this.request('shutdown', null, 1500)
        this.notify('exit', null)
      } catch {
        // 忽略关闭握手失败，下面强制清理
      }
    }
    this.#closed = true
    for (const [, entry] of this.#pending) {
      clearTimeout(entry.timer)
      entry.reject(new Error(`LSP ${this.#serverId} disposed`))
    }
    this.#pending.clear()
    if (proc && proc.exitCode === null) {
      const exitedGracefully = await waitForExit(proc, 500)
      if (!exitedGracefully && proc.exitCode === null) {
        try {
          proc.kill()
        } catch {
          // ignore
        }
        await waitForExit(proc, 1000)
      }
    }
    this.#proc = null
  }
}

/** @param {any} item */
function normalizeLspDiagnostic(item) {
  const start = item?.range?.start ?? {}
  const severity = SEVERITY_MAP[item?.severity] ?? 'error'
  const result = {
    line: Number(start.line ?? 0) + 1,
    column: Number(start.character ?? 0) + 1,
    severity,
    message: String(item?.message ?? '').trim() || 'Diagnostic error',
  }
  if (item?.code !== undefined && item?.code !== null) result.code = String(item.code)
  if (typeof item?.source === 'string' && item.source.length > 0) result.source = item.source
  return result
}

/**
 * 统一解析 LSP Location / Location[] / LocationLink[]。
 * @param {any} raw
 */
async function normalizeLocations(raw) {
  if (!raw) return []
  const list = Array.isArray(raw) ? raw : [raw]
  const out = []
  const lineCache = new Map()

  for (const item of list) {
    const uri = item?.uri ?? item?.targetUri
    const range = item?.range ?? item?.targetSelectionRange ?? item?.targetRange
    if (typeof uri !== 'string' || !range?.start) continue
    const filePath = fromFileUri(uri)
    const line = Number(range.start.line ?? 0) + 1
    const column = Number(range.start.character ?? 0) + 1
    let preview = ''
    try {
      let fileLines = lineCache.get(filePath)
      if (!fileLines) {
        const text = await readFile(filePath, 'utf8')
        fileLines = text.split(/\r?\n/)
        lineCache.set(filePath, fileLines)
      }
      preview = (fileLines[line - 1] ?? '').trim().slice(0, 160)
    } catch {
      preview = ''
    }
    out.push({ path: filePath, line, column, preview })
  }
  return out
}

/**
 * 管理当前预设作用域下按需拉起的全部 Language Server 实例。
 */
export class LspManager {
  #clients = new Map()
  #missingCache = new Map()
  #servers
  #idleTtlMs
  #reaperTimer = null
  #logger
  #disposed = false

  /**
   * @param {{ servers?: typeof BUILTIN_SERVERS, idleTtlMs?: number, logger?: any }} [options]
   */
  constructor(options = {}) {
    this.#servers = options.servers ?? BUILTIN_SERVERS
    this.#idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
    this.#logger = options.logger
    if (this.#idleTtlMs > 0) {
      this.#reaperTimer = setInterval(() => {
        void this.#reapIdle()
      }, Math.min(60_000, Math.max(5_000, Math.floor(this.#idleTtlMs / 2))))
      this.#reaperTimer.unref?.()
    }
  }

  /**
   * 按文件后缀匹配服务器定义并解析可用二进制 + 项目根。
   * @param {string} filePath
   * @returns {Promise<{ serverId: string, rootDir: string, command: string, args: string[] } | undefined>}
   */
  async resolveServerForFile(filePath) {
    const resolved = path.resolve(filePath)
    const ext = path.extname(resolved).toLowerCase()
    const spec = this.#servers.find((entry) => entry.extensions.has(ext))
    if (!spec) return undefined

    const rootDir = (await findNearestRoot(resolved, spec.rootMarkers)) ?? path.dirname(resolved)
    const cacheKey = `${spec.id}::${process.platform === 'win32' ? rootDir.toLowerCase() : rootDir}`
    const missingUntil = this.#missingCache.get(cacheKey)
    if (missingUntil && Date.now() < missingUntil) return undefined

    const startDir = path.dirname(resolved)
    for (const candidate of spec.candidates) {
      let command
      if (path.isAbsolute(candidate.bin) && await fileExists(candidate.bin)) {
        command = candidate.bin
      } else if (spec.ecosystem === 'node' || spec.ecosystem === 'python') {
        command = (await findLocalBinary(startDir, candidate.bin, spec.ecosystem))
          ?? (await findInPath(candidate.bin))
      } else {
        command = await findInPath(candidate.bin)
      }
      if (command) {
        return { serverId: spec.id, rootDir, command, args: candidate.args ?? [] }
      }
    }

    this.#missingCache.set(cacheKey, Date.now() + MISSING_CACHE_TTL_MS)
    return undefined
  }

  /**
   * 获取或懒启动对应文件的 LspClient；无可用服务器时返回 undefined。
   * @param {string} filePath
   * @returns {Promise<LspClient | undefined>}
   */
  async clientForFile(filePath) {
    if (this.#disposed) return undefined
    const target = await this.resolveServerForFile(filePath)
    if (!target) return undefined

    const key = `${target.serverId}::${process.platform === 'win32' ? target.rootDir.toLowerCase() : target.rootDir}`
    let client = this.#clients.get(key)
    if (client && !client.closed) return client

    client = new LspClient({
      serverId: target.serverId,
      rootDir: target.rootDir,
      command: target.command,
      args: target.args,
      logger: this.#logger,
    })
    this.#clients.set(key, client)
    try {
      await client.start()
      return client
    } catch (error) {
      this.#clients.delete(key)
      this.#missingCache.set(key, Date.now() + MISSING_CACHE_TTL_MS)
      this.#logger?.warn?.(`coding-next lsp: failed to start ${target.serverId}: ${error?.message ?? error}`)
      return undefined
    }
  }

  async #reapIdle() {
    const now = Date.now()
    for (const [key, client] of this.#clients) {
      if (client.closed || now - client.lastUsedAt > this.#idleTtlMs) {
        this.#clients.delete(key)
        await client.dispose().catch(() => {})
      }
    }
  }

  /** 关闭全部语言服务器并停止空闲清理定时器。 */
  async dispose() {
    this.#disposed = true
    if (this.#reaperTimer) {
      clearInterval(this.#reaperTimer)
      this.#reaperTimer = null
    }
    const clients = [...this.#clients.values()]
    this.#clients.clear()
    await Promise.allSettled(clients.map((c) => c.dispose()))
  }
}
