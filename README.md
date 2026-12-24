# dsh-coding-next-preset —— 编码执行预设 `native-next coding`

`dsh-coding-next-preset`（v0.7.6）是 DeepSeek Harness 的一个组合包（bundle）。它提供一个专注按任务完成代码与文件调研的 Agent 预设：`native-next`，界面名 `native-next coding`，`order: 10`，适合作为子代理供 t3code 等外部编排器调用。

本版适配 **DSH 0.3.0-rc.1 起的 0.3.0 系列与 0.4.0-alpha.1**（`engines.dsh: ^0.3.0-rc.1 || ^0.4.0-alpha.1`）；在 0.4.0-alpha.1 桌面上已加载运行并通过真实模块冒烟，全部离线回归测试通过。从 0.2.x 升上来时用到的新 API 见「兼容性」一节。

这个模式把工具面收成一个 PTC 入口：唯一能直接调用的是 `run_code`，读、写、改、看图、glob/grep、终端与后台作业都在 `run_code` 生成的 SDK 里出现，背后是宿主原生的 `tool-fs`、`tool-fs-search`、`tool-pwsh` / `tool-bash` 与 `tool-jobs`。没有子代理、没有 goal、没有 workflow、不联网，也不会向用户提问。

装进去之后你会看到三处变化：

- 会话的 Agent 预设里多出「native-next coding」。
- 设置里多出「编码模式提示词」一页，可以改这个模式的两段提示词（persona 与编码偏好）。
- 这个模式的系统提示词里不再有英文身份行、部署级 persona 前缀、checkout 说明、GUI 说明与时间行；运行时快照通过官方 `suppressRuntimeContext()` 只保留 `required` 上下文（工作目录与子代理身份）。

## 它提供什么

| 组成 | 标识 | 作用 |
| --- | --- | --- |
| 预设 | `preset-native-next` → `id: native-next`，`name: native-next coding`，`order: 10` | 整个模式的定义：工具面、提示词、快照裁剪 |
| PTC 执行器 | `@deepseek-ai/dsh-tool-registry-ptc`（行 id `tool-registry-ptc`） | 提供唯一的直调入口 `run_code`；其余工具在生成的 SDK 里按当前可见工具出现。0.2.3-alpha.2 起该包由 `tool-executor-ptc` 改名而来，配置字段不变 |
| 文件工具 | `@deepseek-ai/dsh-tool-fs`（`read` / `write` / `edit` / `applyPatch` / `readImage` 均为 `true`） | 读、写、单点改、跨文件容错补丁（`apply_patch`）、看图 |
| 搜索工具 | `@deepseek-ai/dsh-tool-fs-search`（`sampleOverCapGlobResults: false`） | glob 搜路径、grep 搜内容 |
| 诊断与 LSP | `coding-diagnostics.js`（含 `lsp-client.js`、`fast-diagnostics.js`） | 懒启动本地/全局 LSP 提供 `lsp_diagnostics`/`lsp_definition`/`lsp_references`，说明段挂在 `lsp_diagnostics` 的 `guidance` 上（`tool:lsp`，宿主 `TOOL_LSP` 段位）；并在 `write`/`edit`/`apply_patch` 后自动快检（无报错零输出，有报错附简明提醒；无 LSP 时自动回退到 JSON/JS/Python/本地 tsc 快检） |
| 终端 | `@deepseek-ai/dsh-tool-pwsh`（Windows）/ `@deepseek-ai/dsh-tool-bash`（非 Windows） | 按平台挂载的终端 |
| 后台作业 | `@deepseek-ai/dsh-tool-jobs` | 长跑命令的后台作业 |
| 单条工具输出裁剪 | `@deepseek-ai/dsh-compaction-tool-result-pruner`（`thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`） | 只管「单条工具输出太长」，不是上下文压缩 |
| T3 Code 上下文压缩策略 | `t3code-compaction.js` | 仅在 T3 Code 经 ACP 调用时生效：上下文 ≥ 220k 强制压缩；每次上层新消息到来时，若增量 > 20k 或总上下文 ≥ 170k 则先压缩旧历史（复用宿主 `ctx.compaction` 与 `ctx.tokenMeter`；桌面端静默不触发） |
| 运行时快照裁剪 | `runtime-context-trim.js` | 调用 `ctx.systemPrompt.suppressRuntimeContext()` 抑制所有可选运行时上下文，仅保留 `required` 上下文（工作目录、子代理身份） |
| 呈现收敛 | `coding-surface.js` | 用空 section 遮蔽与编码无关的全局说明，并按白名单动态 deny 所有非编码全局工具（含第三方插件与动态 MCP 工具） |
| 提示词行（宿主层） | 行 id `coding-next-prompts` → `prompts.js` | 注册 `coding-next:persona`（order 0）与 `coding-next:coding-prefs`（order 10）两段 section，只对本模式的 agent 出字 |
| 设置页宿主半边 | 行 id `coding-next-settings` → `index.js` | 三条 `POST /api/coding-next/{read,save,reset}` 路由（仅同源环回） |
| 设置页浏览器半边 | `client.js` | 注册「编码模式提示词」这一节 |

## 怎么用

1. 安装并启用（见「装上」），然后在会话的 Agent 预设里选 **native-next coding**（或在外部编排器里指定预设 `native-next`）。
2. 打开 **设置 → 编码模式提示词**：
   - 「persona（身份）」与「编码偏好」是两个文本框，分别写进系统提示词的第一段与第二段。
   - 「保存」后从下一轮对话开始生效；「恢复默认」清掉覆盖层、回到内置文本；「重新读取」重新拉当前值。
3. 直接给任务。模型通过 `run_code` 调 SDK 里的 `read` / `write` / `edit` / `glob` / `grep` / `pwsh`（或 `bash`）/ `job_*` 绑定；这些调用会落成 PTC 子调用记录。

## 与官方预设的差异

对照内置的 `ptc`（`order: 2`）与 `minimal`（`order: 3`）：

**保留的官方行**：`agent-instructions`（`maxBytes: 65536`）、`tool-fs`、`tool-fs-search`、`tool-bash` / `tool-pwsh`、`tool-jobs`、`tool-registry-ptc`、`tool-result-pruner`。

**新增的**：

- `runtime-context-trim.js`：通过 `suppressRuntimeContext()` 仅保留 `required` 运行时上下文；`time-context` 整行不挂，所以没有时间行。
- `coding-surface.js`：遮蔽 `harness:identity`、`deployment:persona-prefix`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 五段 section，以及 `tool:web_search` / `tool:web_fetch` / `tool:goal` / `tool:schedule` / `tool:workflow` / `tool:subagent` 六段全局工具说明；并基于 `ALLOWED_TOOLS` 白名单监听 `tools/change` 动态 deny 掉所有非编码全局工具（避免 MCP 或新增全局插件泄漏进 SDK）。工具名单来自不带 scope 的 `ctx.tools.getAll()`（0.3.0 的全局根注册表，等价于旧的 `tools.definitions()`），读不到时退回内置静态名单，另有一个 `tools.guard` 兜底拒绝名单外的调用。
- 两段可编辑提示词（`persona` 与 `codingPrefs`）取代官方的 `persona` 行。

**去掉的**：`persona` 行、`time-context`、`tool-goal`、`command-goal`、`tool-schedule`、`skill-filesystem`、`tool-skill`、`planning`（`/plan` 与 `plan-mode`）、`compaction-basic`、`command-compact`、`delegation` 整组（`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`）、`tool-ask-user`、`tool-todo`、`tool-web`、`present`、`tool-office`、`tool-plugin-manager`、`tool-plugin-market`。

**压缩不在本包**：`compaction-basic` 与 `/compact` 都不挂，压缩引擎由 profile 层提供。本包只保留单条工具输出裁剪，并额外挂 `t3code-compaction.js`：仅在 T3 Code 经 ACP 调用时触发宿主的 `compactRegion`（桌面端静默不触发）。

## 配置

本包的可调配置只有一个：`coding-next-prompts` 这一行的 Config。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `persona` | `string` | `prompts.js` 的 `DEFAULT_PERSONA` | 身份段：你是谁、在什么环境里工作；系统提示词第一段 |
| `codingPrefs` | `string` | `prompts.js` 的 `DEFAULT_CODING_PREFS` | 编码偏好段：工作原则、无反问闭环与编排器交付格式 |

- 两个字段都可以写成空串（等于主动关掉那一段）；「恢复默认」走 `settings.replace` 清空覆盖层，再回到内置文本。
- 设置页通过三条同源路由读写这两段，不走生成的设置 RPC：`POST /api/coding-next/read`、`POST /api/coding-next/save`、`POST /api/coding-next/reset`，请求体上限 256 KiB，非环回或跨站 Origin 一律 403，非 POST 405，非法 JSON 400。

## 兼容性（DSH 0.3.0-rc.1 起）

`engines.dsh` 为 `^0.3.0-rc.1 || ^0.4.0-alpha.1`。相对 0.2.2，本包用到并已迁移的破坏性变更：

| 变更（升级指南条目） | 本包受影响处 | 迁移后写法 |
| --- | --- | --- |
| 工具执行器改为根注册表（`v0.2.3-alpha.2/tool-registry-roots`） | `cordis.patch.yml` 的 PTC 行 | 包名 `@deepseek-ai/dsh-tool-registry-ptc`，行 id `tool-registry-ptc` |
| 同上：`tools.definitions()` 被删除 | `coding-surface.js` 的全局工具盘点 | 不带 scope 的 `ctx.tools.getAll()`（全局根注册表）；读不到时用内置静态名单 |
| 同上：工具说明改由 `guidance` 随注册提供，`ctx.tools.get()` 在 PTC 根下只认 `run_code` | `coding-diagnostics.js` 的 `tool:lsp` 说明段 | 挂到 `lsp_diagnostics` 的 `guidance`（`section: 'tool:lsp'`，`order: 'TOOL_LSP'`） |
| 外层调用 token 改为对象（`v0.2.3-alpha.3/tool-call-parent`） | `coding-diagnostics.js` 只判断 `exec.parent !== undefined` | 行为不变，无需改 |
| WebServer 路由默认需要认证、`connection.requestRejection()` 移除（`v0.2.2-rc.2/connection-page-peer`） | `index.js` 的宿主准入 | 删掉已移除的调用，改由宿主 `webserver/authorize` 把关，本包保留环回+同源栅栏 |
| React 19 / slot 标准 props / list-slot 与 factory DOM 根（`v0.2.3-alpha.2`） | `client.js` | 只用函数组件与 `useState`/`useEffect`/`useRef`/`createPortal`，不手搓 slot props，无需改 |
| 三个 Client 包成为 `immediately` 动态插件包（`v0.2.3-alpha.2`） | `package.json` 的 `dsh.client` | 本包浏览器半边不 import ui-slots / ui-primitives / ui-dockkit，无需新增组合行 |

0.4.0-alpha.1 升级指南中与本包相关的变更：`ctx.on()` / `ctx.once()` 的第三个参数已全部是 `{ prepend: true }` 对象（没有布尔简写）；没有使用 `agentCarrier`、`parentAgentOptionsForDelegation`、auxiliary-model、workspace 或 job-registry 变更面。`connection.authentication` 这类关联服务键为兼容 0.3.0-rc.x 仍沿用 `.` 写法，0.4.0-alpha.1 的 Cordis 仍无告警兼容该写法（后续破坏性版本移除前再迁移）。

本地冒烟（用安装里的真实 0.3.0-rc.x / 0.4.0-alpha.1 模块，需 DSH 自带的 Electron 以 Node 模式运行）：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "C:\Users\mota\AppData\Local\Programs\DeepSeek Harness\DeepSeek Harness.exe" `
    "scripts\smoke-host.cjs"
```

它覆盖：patch 文件用真实 Loader 方言解析 + 真实 Include 语义应用、预设定义与行 config 通过真实 `Config` 校验、在真实 `system-prompt`/`tools`/native root 上组装一次系统提示词（persona、遮蔽段、LSP guidance、运行时上下文抑制、工具面 deny）、切到 PTC 根后 SDK 绑定仍只剩白名单工具、设置页三条路由的读写与拒绝路径。

## 已知限制

- **裁剪的代价**：`suppressRuntimeContext()` 会一并抑制 `sandbox:policy` 与 `approval:policy`，受限沙箱下模型需从工具失败返回里获知权限拒绝。
- **工具面的兜底口径**：全局工具名单读不到时（组合里没有全局根注册表）只能用静态名单；名单之外的动态工具仍由 `tools.guard` 在执行前拒绝，但它可能先出现在 SDK 列表里。
- **没有内置的完整上下文压缩**：本包不挂 `compaction-basic` / `/compact`，完整会话压缩由 profile 层提供；`t3code-compaction.js` 只是 T3 Code（ACP）下的触发策略，桌面端不触发。
- **JS 代码热重载限制**：`cordis.patch.yml` 与配置项修改会自动重载；`*.js` 代码改动需重启 DSH 主进程后在新会话生效。

## 装上

```bash
dsh plugin --profile <你的 profile> add github:monta-6969/dsh-coding-next-preset
```

## 许可

MIT
