# dsh-coding-next-preset —— 编码执行预设 `native-next coding`

`dsh-coding-next-preset`（v0.7.4）是 DeepSeek Harness 的一个组合包（bundle）。它提供一个专注按任务完成代码与文件调研的 Agent 预设：`native-next`，界面名 `native-next coding`，`order: 10`，适合作为子代理供 t3code 等外部编排器调用。

这个模式把工具面收成一个 PTC 入口：唯一能直接调用的是 `run_code`，读、写、改、看图、glob/grep、终端与后台作业都在 `run_code` 生成的 SDK 里出现，背后是宿主原生的 `tool-fs`、`tool-fs-search`、`tool-pwsh` / `tool-bash` 与 `tool-jobs`。没有子代理、没有 goal、没有 workflow、不联网，也不会向用户提问。

装进去之后你会看到三处变化：

- 会话的 Agent 预设里多出「native-next coding」。
- 设置里多出「编码模式提示词」一页，可以改这个模式的两段提示词（persona 与编码偏好）。
- 这个模式的系统提示词里不再有英文身份行、部署级 persona 前缀、checkout 说明、GUI 说明与时间行；运行时快照通过官方 `suppressRuntimeContext()` 只保留 `required` 上下文（工作目录与子代理身份）。

## 它提供什么

| 组成 | 标识 | 作用 |
| --- | --- | --- |
| 预设 | `preset-native-next` → `id: native-next`，`name: native-next coding`，`order: 10` | 整个模式的定义：工具面、提示词、快照裁剪 |
| PTC 执行器 | `@deepseek-ai/dsh-tool-executor-ptc` | 提供唯一的直调入口 `run_code`；其余工具在生成的 SDK 里按当前可见工具出现 |
| 文件工具 | `@deepseek-ai/dsh-tool-fs`（`read` / `write` / `edit` / `applyPatch` / `readImage` 均为 `true`） | 读、写、单点改、跨文件容错补丁（`apply_patch`）、看图 |
| 搜索工具 | `@deepseek-ai/dsh-tool-fs-search`（`sampleOverCapGlobResults: false`） | glob 搜路径、grep 搜内容 |
| 诊断与 LSP | `coding-diagnostics.js`（含 `lsp-client.js`、`fast-diagnostics.js`） | 懒启动本地/全局 LSP 提供 `lsp_diagnostics`/`lsp_definition`/`lsp_references`，并在 `write`/`edit`/`apply_patch` 后自动快检（无报错零输出，有报错附简明提醒；无 LSP 时自动回退到 JSON/JS/Python/本地 tsc 快检） |
| 终端 | `@deepseek-ai/dsh-tool-pwsh`（Windows）/ `@deepseek-ai/dsh-tool-bash`（非 Windows） | 按平台挂载的终端 |
| 后台作业 | `@deepseek-ai/dsh-tool-jobs` | 长跑命令的后台作业 |
| 单条工具输出裁剪 | `@deepseek-ai/dsh-compaction-tool-result-pruner`（`thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`） | 只管「单条工具输出太长」，不是上下文压缩 |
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

**保留的官方行**：`agent-instructions`（`maxBytes: 65536`）、`tool-fs`、`tool-fs-search`、`tool-bash` / `tool-pwsh`、`tool-jobs`、`tool-executor-ptc`、`tool-result-pruner`。

**新增的**：

- `runtime-context-trim.js`：通过 `suppressRuntimeContext()` 仅保留 `required` 运行时上下文；`time-context` 整行不挂，所以没有时间行。
- `coding-surface.js`：遮蔽 `harness:identity`、`deployment:persona-prefix`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 五段 section，以及 `tool:web_search` / `tool:web_fetch` / `tool:goal` / `tool:schedule` / `tool:workflow` / `tool:subagent` 六段全局工具说明；并基于 `ALLOWED_TOOLS` 白名单监听 `tools/change` 动态 deny 掉所有非编码全局工具（避免 MCP 或新增全局插件泄漏进 SDK）。
- 两段可编辑提示词（`persona` 与 `codingPrefs`）取代官方的 `persona` 行。

**去掉的**：`persona` 行、`time-context`、`tool-goal`、`command-goal`、`tool-schedule`、`skill-filesystem`、`tool-skill`、`planning`（`/plan` 与 `plan-mode`）、`compaction-basic`、`command-compact`、`delegation` 整组（`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`）、`tool-ask-user`、`tool-todo`、`tool-web`、`present`、`tool-office`、`tool-plugin-manager`、`tool-plugin-market`。

**压缩不在本包**：`compaction-basic` 与 `/compact` 都不挂。上下文压缩由 profile 层自行决定；本包只保留单条工具输出裁剪。

## 配置

本包的可调配置只有一个：`coding-next-prompts` 这一行的 Config。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `persona` | `string` | `prompts.js` 的 `DEFAULT_PERSONA` | 身份段：你是谁、在什么环境里工作；系统提示词第一段 |
| `codingPrefs` | `string` | `prompts.js` 的 `DEFAULT_CODING_PREFS` | 编码偏好段：工作原则、无反问闭环与编排器交付格式 |

- 两个字段都可以写成空串（等于主动关掉那一段）；「恢复默认」走 `settings.replace` 清空覆盖层，再回到内置文本。
- 设置页通过三条同源路由读写这两段，不走生成的设置 RPC：`POST /api/coding-next/read`、`POST /api/coding-next/save`、`POST /api/coding-next/reset`，请求体上限 256 KiB，非环回或跨站 Origin 一律 403，非 POST 405，非法 JSON 400。

## 已知限制

- **裁剪的代价**：`suppressRuntimeContext()` 会一并抑制 `sandbox:policy` 与 `approval:policy`，受限沙箱下模型需从工具失败返回里获知权限拒绝。
- **没有内置上下文压缩**：本包只保留 `tool-result-pruner`，完整会话压缩需由 profile 层另行挂载。
- **JS 代码热重载限制**：`cordis.patch.yml` 与配置项修改会自动重载；`*.js` 代码改动需重启 DSH 主进程后在新会话生效。

## 装上

```bash
dsh plugin --profile <你的 profile> add github:monta-6969/dsh-coding-next-preset
```

## 许可

MIT
