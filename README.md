# dsh-coding-next-preset —— 长程编码预设 `native-next coding`

`dsh-coding-next-preset`（v0.7.0）是 DeepSeek Harness 的一个组合包（bundle）。它只提供一个 Agent 预设：`native-next`，界面名 `native-next coding`，`order: 10`，预设描述是「长程编码。文件、终端、goal 与后台作业经 run_code 调用；无子代理、无联网。」

这个模式把工具面收成一个 PTC 入口：唯一能直接调用的是 `run_code`，读、写、改、看图、glob/grep 与终端都在 `run_code` 生成的 SDK 里出现，背后是宿主原生的 `tool-fs`、`tool-fs-search`、`tool-pwsh`。没有子代理、没有 workflow、不联网，也不会向你提问。

装进去之后你会看到三处变化：

- 会话的 Agent 预设里多出「native-next coding」。
- 设置里多出「编码模式提示词」一页，可以改这个模式的两段提示词（persona 与编码偏好）。
- 这个模式的系统提示词里不再有英文身份行、部署级 persona 前缀、checkout 说明、GUI 说明与时间行；运行时快照里只保留工作目录那一行。

## 它提供什么

| 组成 | 标识 | 作用 |
| --- | --- | --- |
| 预设 | `preset-native-next` → `id: native-next`，`name: native-next coding`，`order: 10` | 整个模式的定义：工具面、提示词、快照裁剪 |
| PTC 执行器 | `@deepseek-ai/dsh-tool-executor-ptc` | 提供唯一的直调入口 `run_code`；其余工具在生成的 SDK 里按当前可见工具出现 |
| 文件工具 | `@deepseek-ai/dsh-tool-fs`（`read` / `write` / `edit` / `readImage` 为 `true`，`applyPatch: false`） | 读、写、改、看图 |
| 搜索工具 | `@deepseek-ai/dsh-tool-fs-search`（`sampleOverCapGlobResults: false`） | glob 搜路径、grep 搜内容 |
| 终端 | `@deepseek-ai/dsh-tool-pwsh` | pwsh 终端 |
| 后台作业 | `@deepseek-ai/dsh-tool-jobs` | 长跑命令的后台作业 |
| goal | `@deepseek-ai/dsh-tool-goal`（`blockedAfterConsecutiveRounds: 1`）、`@deepseek-ai/dsh-command-goal` | goal 工具与 `/goal` 命令；阻塞判定从官方默认的 3 轮放开到第 1 轮 |
| 单条工具输出裁剪 | `@deepseek-ai/dsh-compaction-tool-result-pruner`（`thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`） | 只管「单条工具输出太长」，不是上下文压缩 |
| 运行时快照裁剪 | `runtime-context-trim.js` | 在 preset 作用域用同名空文本 context 遮蔽 `sandbox:policy`、`approval:policy`、`harness:source`、`app:web-surface`，保留 `working-directory:current` |
| 呈现收敛 | `coding-surface.js` | 用空 section 遮蔽与编码无关的全局说明，并在 preset 作用域 deny 掉本模式不提供的宿主工具 |
| 提示词行（宿主层） | 行 id `coding-next-prompts` → `prompts.js` | 注册 `coding-next:persona`（order 0）、`coding-next:coding-prefs`（order 10）、`coding-next:blocked-guidance`（order 2450）三段 section，只对本模式的 agent 出字 |
| 设置页宿主半边 | 行 id `coding-next-settings` → `index.js` | 三条 `POST /api/coding-next/{read,save,reset}` 路由（仅同源环回） |
| 设置页浏览器半边 | `client.js` | 注册「编码模式提示词」这一节 |

## 怎么用

1. 安装并启用（见「装上」），然后在会话的 Agent 预设里选 **native-next coding**。
2. 打开 **设置 → 编码模式提示词**：
   - 「persona（身份）」与「编码偏好」是两个文本框，分别写进系统提示词的第一段与第二段。
   - 「保存」后从下一轮对话开始生效；「恢复默认」清掉覆盖层、回到内置文本；「重新读取」重新拉当前值。
   - 收尾规则（`update_goal` 的 `complete` / `blocked` 两种结束情形）是机制性文字，固定在 `prompts.js` 里，不在设置页，也不能改。
3. 直接给任务。模型通过 `run_code` 调 SDK 里的 `read` / `write` / `edit` / `glob` / `grep` / `pwsh` 等绑定；这些调用会落成 PTC 子调用记录。

## 与官方预设的差异

对照内置的 `ptc`（`order: 2`）与 `standard`（`order: 1`）：

**保留的官方行**：`agent-instructions`（`maxBytes: 65536`）、`tool-fs`、`tool-fs-search`、`tool-pwsh`、`tool-jobs`、`tool-goal`、`command-goal`、`tool-executor-ptc`、`tool-result-pruner`。

**新增的**：

- `runtime-context-trim.js`：快照只留工作目录；`time-context` 整行不挂，所以没有时间行。
- `coding-surface.js`：遮蔽 `harness:identity`、`deployment:persona-prefix`、`ui:deliverable-file-references`、`harness:source`、`app:web-surface` 五段 section，以及 `tool:web_search` / `tool:web_fetch` / `tool:workflow` / `tool:subagent` 四段工具说明；并 deny 掉 `working_directory`、`load_workspace_dependencies`、`skill`、`workflow`、`todo_write`、`present`、`plugin_manager`、`schedule_*`、`team_task_*`、`cordis_inspect_*`、`pwsh7_*`、MCP 资源类、`acp_*`、`decompress`、`search_context`，以及 `ask_user_question`、`web_fetch`、`web_search`、`subagent`、`subagent_fork`、`interrupt_agent`、`list_agents`、`send_message`、`wait_agent`。
- 两段可编辑提示词（`persona` 与 `codingPrefs`）取代官方的 `persona` 行（`dsh-persona` 的 `prefix`）。

**去掉的**：`persona` 行、`time-context`、`tool-schedule`、`skill-filesystem`、`tool-skill`、`planning`（`/plan` 与 `plan-mode`）、`compaction-basic`、`command-compact`、`delegation` 整组（`tool-subagent-control`、`tool-subagent`、`tool-subagent-fork`、`workflow-ptc`、`tool-workflow`）、`tool-ask-user`、`tool-todo`、`tool-web`、`present`、`tool-office`、`tool-plugin-manager`、`tool-plugin-market`。

**参数差异**：`tool-goal.blockedAfterConsecutiveRounds` 由官方默认的 3 改成 1；本包不挂 `tool-bash`（官方 `ptc` 在非 Windows 上会挂），终端只有 `tool-pwsh`。

**压缩不在本包**：`compaction-basic` 与 `/compact` 都不挂。压缩由独立的 `dsh-compact-panel` 在 profile 层提供；本包只保留单条工具输出裁剪。

## 配置

本包的可调配置只有一个：`coding-next-prompts` 这一行的 Config。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `persona` | `string` | `prompts.js` 的 `DEFAULT_PERSONA` | 身份段：你是谁、在什么环境里工作；系统提示词第一段 |
| `codingPrefs` | `string` | `prompts.js` 的 `DEFAULT_CODING_PREFS` | 编码偏好段：先读后改、改完要跑、最小改动、沿用项目做法 |

- 两个字段都可以写成空串（等于主动关掉那一段）；「恢复默认」走 `settings.replace` 清空覆盖层，再回到内置文本。
- 设置页通过三条同源路由读写这两段，不走生成的设置 RPC：`POST /api/coding-next/read`、`POST /api/coding-next/save`、`POST /api/coding-next/reset`，请求体上限 256 KiB，非环回或跨站 Origin 一律 403，非 POST 405，非法 JSON 400。
- 边车文件：无。
- 其余数值都写死在 `cordis.patch.yml` 里（`agent-instructions.maxBytes`、`tool-result-pruner` 的三个字符数、`tool-goal.blockedAfterConsecutiveRounds`）。

## 已知限制

- **依赖官方包**：`@deepseek-ai/dsh-agent-instructions`、`dsh-tool-fs`、`dsh-tool-fs-search`、`dsh-tool-pwsh`、`dsh-tool-jobs`、`dsh-tool-goal`、`dsh-command-goal`、`dsh-tool-executor-ptc`、`dsh-compaction-tool-result-pruner`。宿主平面把这些行 disabled 了（`dsh-web-app` 的 patch），所以由本预设自己挂回来。
- **会改动什么**：在 profile 层插入 `coding-next-prompts`、`coding-next-settings` 与 `preset-native-next` 三行；在 preset 作用域遮蔽五段全局 section、四段工具说明、四个运行时 context，并 deny 一批宿主工具。只影响使用 `native-next` 预设的会话。
- **裁剪的代价**：`sandbox:policy` 与 `approval:policy` 被遮蔽后，模型不再事先知道「本会话可写、审批会被自动拒绝」，只能从工具返回的拒绝或升级提示里得知。这是刻意的取舍。
- **没有压缩**：本包不含上下文压缩。想压缩需要另外装 `dsh-compact-panel`。
- **面板兜底不独立工作**：`client.js` 里还带一份「上下文已用」面板的实现；但它读取的 `/api/coding-next/compact/state` 等路由由 `dsh-compact-panel` 的 Host 半边挂载。没有那个包时请求失败，组件不渲染，官方计量器照旧显示。
- **终端只有 pwsh**：没有挂 `tool-bash`，目标环境需要有 PowerShell。
- **deny 名单靠工具名**：`coding-surface.js` 按名字 deny，宿主改名时会在日志里报 `required tool not available: …`（`working_directory` 是必需项，其余缺了只记一条信息日志），不会让预设挂载失败。

## 装上

```bash
dsh plugin --profile <你的 profile> add github:monta-6969/dsh-coding-next-preset
```

安装完成后：

1. 组合包 `dsh-coding-next-preset` 会出现在侧边栏的**插件**页；安装新组合包默认启用，需要时在那里开关。
2. 会话的 Agent 预设里选 **native-next coding**。本包不改默认预设，默认值仍由 `agent-preset-registry` 的 `default` / `selectedDefault` 决定。
3. 到 **设置 → 编码模式提示词** 按需改文本，保存后从下一轮生效。

## 许可

MIT
