# Agent 协作桥

把任务派给你本机已配置的任意智能体（Codex、Kimi、Copilot、Claude Code、Gemini、DSH 智能体或自定义 CLI/HTTP 服务），常驻 Supervisor 监督长任务、纠偏并收集结果。 Leader 通过 `agent_models` 查看能力、可用性和统计，显式指定派单目标。

[多机安装、升级回滚、凭据与 MCP 接入指南](https://github.com/shaoandy1211/cobax-dsh-tools/blob/v0.8.0/docs/INSTALL.md)

## 跨会话控制与 Agent Teams 只读同步

同一桥数据目录下，所有 Lead 共享 daemon。用 `bridge_whoami` 查看当前会话及其发起的任务，用 `supervisor_status` 查看全局任务，用 `agent_tree` 查看 run。桥条目包含 `source`、`originSessionId`、`ownerSessionId`。通过 `supervisor_claim({taskId})` 或 `supervisor_claim({runId})` 接管。接管保留原始发起者和创建时的通知策略。停止整项任务使用 `agent_stop({runId:"task:<id>"})`。暂停和恢复默认影响全局调度，也可传入 `taskId` 暂停或恢复该任务后续派发。

`supervisor_report` 默认返回所有会话的未确认报告。`scope:"session"` 选择当前发起会话，也可显式传 `sessionId`。操作记录显示 `actorSessionId`，可分别用 `since` 和 `controlSince` 延续报告与操作游标。批量 ack 按全局报告游标生效，处理单个报告可按 `taskId` 确认。

在 `supervisor_post` 或 `agent_run` 设置 `wakeTarget`。默认 `"origin"`，`"active"` 根据 Host 已挂载 Lead 的最近用户消息时间选择目标（无消息时取创建时间），`"all"` 投递至所有已挂载 Lead，也可传会话 ID 数组。共享桥目录的在线 Host 分别登记端点，跨 Host 合并活跃会话。指定 ID 支持 Host 冷恢复。收件人按完成时状态确定，广播按收件人去重、限速，每个任务发送一条汇总。投递失败可从 `agent_inbox` 查看。

Host 探测可选的 `agentTeams` 服务。对已挂载根 Agent 调用 `listTasks`，随后消费 `team/task` 和 `team/mode`。全局状态保留来源字段，看板按任务状态展示，Team 条目用 `(sessionId,id)` 标识，保留负责人、阻塞依赖与 revision。删除项从视图移除，历史镜像在 daemon 重启后恢复。团队任务的修改仍由 DSH 团队板处理。

## 一键安装

在 DSH 插件页点 **添加** → 粘贴以下 tarball URL → **安装**。DSH 自动安装依赖并选择此 bundle，无需手动运行 pnpm。

```text
https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.8.0/cobax-dsh-agent-bridge-0.8.0.tgz
```

也可让 DSH 用 `plugin_manager` 的 `install_bundle` 安装，每次将一个 tarball URL 作为 `target`，设置 `enabled=true`。添加框也接受已发布到所用 registry 的 npm spec，例如 `@cobax/dsh-agent-bridge@0.8.0`。本版使用上方 Release 地址分发。终端安装请先退出 Desktop，再执行：

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.8.0/cobax-dsh-agent-bridge-0.8.0.tgz
```

## 第一次派单

1. 安装并登录要使用的代理 CLI，确认它能在本机独立运行。重新打开 DSH，在插件页确认“Agent 协作桥”已启用。在对话中让 DSH 用 `agent_models` 查看通道和模型，用 `agent_usage` 查询可用的额度信息。
2. 独立 CLI 通过 `dsh-agent-bridge run --agent <id> --prompt <text>` 显式指定 provider。旧脚本若省略了 `--agent`，升级时补上原先使用的 `--agent copilot`。
3. 在项目对话中说：“把当前项目的绝对路径作为工作目录，让 Codex 阅读 README，用三条中文要点总结，不改文件。” DSH 用 `agent_run` 提交 `agent`、`cwd` 和完整的 `prompt`，返回 `runId`。子任务只收到委托说明，需在其中写清目标、范围和交付物。
4. 让 DSH 用 `agent_wait` 带上这个 `runId` 取回结果正文。用 `agent_tree` 查看任务树，或直接在输入框下方查看运行状态。

## 如何接入一个新智能体

在 `~/.dsh-agent-bridge/providers.json` 保存以下 JSON。设置了 `DSH_AGENT_BRIDGE_HOME` 时，将文件放在该目录。每次查询目录和派单都会重读文件，已启动的 run 使用派单时的配置。可先写临时文件再重命名，避免读取到半份配置。

```json
{"providers":[
  {"id":"gemini","type":"generic-cli","command":"gemini","args":["-p","{prompt}","-m","{model}"],"models":["gemini-3-pro"],"output":"text","defaults":{"effort":"medium"},"env":{"GEMINI_API_KEY":"${GEMINI_API_KEY}"},"capabilities":{"streaming":false,"cancelable":true,"authType":"apikey"}},
  {"id":"local-http","type":"generic-http","baseUrl":"http://127.0.0.1:11434/v1","protocol":"openai-chat","apiKeyEnv":"LOCAL_KEY","models":["qwen3-coder"]}
]}
```

- `id` 区分大小写，以小写字母开头，最长 80 字符，可含小写字母、数字、下划线和连字符。内置 ID 与配置 ID 唯一。模型可省略，通用 provider 默认取 `models[0]`，空列表使用服务自身默认值（如服务要求模型，派单时需指定）。
- CLI 的 `command` 使用绝对路径或 PATH 中的命令。Windows 支持原生可执行文件和标准 Node npm 命令 shim，自定义脚本可用解释器加脚本路径。每个 `args` 元素独立替换 `{prompt}`、`{cwd}`、`{model}`、`{effort}`，缺省模型替换为空串。将密钥保存在 daemon 的环境里，用 `${NAME}` 引用。修改父进程环境后需重新启动 Host 与 daemon。
- `output` 默认 `text`，stdout 构成结果。`jsonl` 按 UTF-8 行读取 `{"type":"delta","text":"片段"}`、`{"type":"result","text":"最终文本"}`、`{"type":"usage","usage":{"totalTokens":20,"aiCredits":1}}`。最终文本优先，只有 delta 时拼接。非零退出或无效事件记为失败。
- HTTP 直接请求 `baseUrl/chat/completions`，默认解析 SSE 的文本与 usage。无认证服务可省略 `apiKeyEnv`。CLI 和 HTTP 均支持取消。能力字段包括 `streaming/resumable/steerable/cancelable/usage/authType`，通用驱动当前为一次性运行，支持停止后重新派单。HTTP 的 `streaming:false` 使用普通 JSON 响应。
- 调用 `agent_models` 检查“可用/未配置”。检查范围为可执行文件与声明的环境变量；HTTP 服务连通性、账号登录及额度需实际请求确认。然后调用 `agent_run(agent="gemini", prompt="只回复 OK")`，按 `runId` 查看结果。
- `stats` 按每个 provider 最近结束的 20 条 run 计算。`count` 是终态条数，`successRate` 是完成比例，`averageDurationMs` 单位毫秒。`averageCostCredits` 仅平均实际报告的 `usage.aiCredits`，`costSamples` 是分母。没有样本时对应平均值为 `null`。

## 模型信息与用户偏好

在 `providers.json` 的 provider 条目上加 `modelMeta`。键是模型 ID，值中的字段均可省略。下面示例的数值由配置者填写，表示千 token 的上下文长度、每百万输入／输出 token 的单价、工具支持、擅长任务及档位。比较价格时请使用相同币种。

```json
{"providers":[
  {"id":"claude-code","type":"generic-cli","command":"claude","args":["-p","--model","{model}","--","{prompt}"],"models":["sonnet"],
   "modelMeta":{"sonnet":{"contextK":200,"costInPerM":3,"costOutPerM":15,"tools":true,"strengths":["code","long-context"],"tier":"mid"}}},
  {"id":"kimi","modelMeta":{"kimi-code/k3":{"tools":true}}}
]}
```

内置 provider 可用仅含 `id` 与 `modelMeta` 的条目补充元数据。在同一数据目录创建可选的 `preferences.json`，例如 `{"budget":"low","prefer":["kimi","claude-code"],"avoid":[]}`。Host、MCP 的 `agent_models` 及 CLI 的 `models --json` 返回顶层 `preferences`，缺省为 `null`。每个 provider 仍包含 `available`、`models`、`capabilities`、`stats`，并增加原样的 `modelMeta`。Leader 自行解读这些字段并明确指定目标及顺序。

## 四种执行模式

以下每行是一份完整的 `supervisor_post` 入参示例。将 `cwd` 换为已有目录，保存其中一行到 `task.json`，用 `dsh-agent-bridge supervisor post task.json` 提交。命令行也支持 `--mode` 覆盖文件中的模式。Host 和 stdio MCP 使用相同的任务字段。

```jsonl
{"id":"draft","title":"起草","cwd":"<absolute-workspace>","prompt":"概括 README","mode":"single","agent":"codex"}
{"id":"review","title":"复核摘要","cwd":"<absolute-workspace>","prompt":"为 README 写两句摘要","mode":"chain","steps":[{"role":"作者","agent":"claude-code"},{"role":"审稿人","agent":"codex","prompt":"核对上一步摘要并返回修订稿"}]}
{"id":"compare","title":"独立检查","cwd":"<absolute-workspace>","prompt":"给出 README 中的安装命令","mode":"parallel","targets":[{"agent":"kimi"},{"agent":"claude-code","model":"sonnet"}]}
{"id":"accept","title":"验收","cwd":"<absolute-workspace>","prompt":"读 README 并返回以 INSTALL 开头的安装说明","mode":"escalate","gate":{"regex":"^INSTALL"},"targets":[{"agent":"kimi"},{"agent":"codex"}]}
```

| 模式 | 执行与收口 |
|---|---|
| `single`（默认） | 沿用单 run 监督、接管、纠偏和重试。直接 `agent_run` 的 `mode` 仍为 `agent/plan`。 |
| `chain` | 1–5 步。每步收到任务说明、角色及本步说明，从第二步起附上前一步完整最终输出。首个失败终止链，任务为 `failed`。任务 gate 检查最后一步。 |
| `parallel` | 1–4 个独立 run 共用任务说明和工作目录。逐个验收，收齐结果后报告。普通失败保留其他结果，任一失败则任务为 `failed`。 |
| `escalate` | 依次尝试 1–4 个目标。每次检查 run 终态与 gate，首次通过即收口，全部失败进入 `blocked`。 |

复合任务按所列顺序选择目标，默认每个目标尝试一次。预算按已启动 run 求和。优先使用报告的 token／credit，用量缺失时沿用 v0.4 的字节估算及预估 credits。并发输出可能在两次检查间超过预算；发现超额后停止在途 run 并阻塞任务。停滞、越界、禁止动作及重启失去管道也会阻塞任务。并行写文件时请在任务说明中划定各自的文件范围，或使用只读任务。命令 gate 可在恢复时再次执行，请使用可重复的验收命令。

`supervisor_status` 的 `children` 列出目标、runId、耗时（毫秒）、终态、简短摘要及适用的 gate 结果，`spent` 为累计预算用量。每个已启动 run 均可用 `agent_wait` 或 CLI `status <runId>` 查证。跳过或未获准启动的目标没有 runId。终态事件立即通知 Supervisor，由任务向发单的 Lead 发出一次汇总唤醒；完整逐项报告见 `supervisor_report` 和数据目录的 `supervisor/task-<id>.report.txt`。

点击输入框下方 Aerial 的「任务看板 ▸」打开全宽看板。五列按排队、运行中、待审查、已完成、失败排列，阻塞并入失败。每个 supervisor 任务或独立 run 占一张卡，来源会话显示在角标，Team 卡标记只读。「只看需我处理」显示待审查和失败列的任务。运行中任务默认展开前四个子步骤，每列每页最多 50 张卡。

按 Esc、点击遮罩或右上角 × 关闭看板。看板实时跟随 DSH 的浅色、深色或系统外观，同一窗口内记住筛选和步骤展开状态。打开时每 2.5 秒刷新，关闭后停止轮询。单行 dock 保留最近一次的任务计数，窗口重新获得焦点或当前 Lead 开始、结束运行时刷新。成本单位为桥记录的 credits（cr），缺失值显示「—」。日志入口显示摘要及可供 agent_tail 查询的 run ID。审查进入来源会话，重试提示在来源会话或 CLI 中重新派发。

### 嵌套任务

将下例与任务的 `id`、`title`、`prompt`、绝对路径 `cwd` 一起提交给 `supervisor_post`。CLI 从同一份 JSON 读取，例如 `dsh-agent-bridge supervisor post task.json`。

```json
{"mode":"chain","steps":[
  {"role":"plan","agent":"kimi"},
  {"role":"implement","mode":"parallel","targets":[{"agent":"codex"},{"agent":"claude-code"}]},
  {"role":"review","agent":"kimi"},
  {"role":"fix","mode":"escalate","targets":[{"agent":"codex"},{"agent":"codex","model":"gpt-6.2-astra"}]}
]}
```

- 根与一层子组均可使用三种组合模式。第三层组合节点在提交时返回错误。整树最多 8 个叶子，超过上限的任务直接进入 `blocked`。重试也占用整树的 8 次启动额度。
- 并行目标共用输入，完整结果按声明顺序附上目标标签后合并。chain 输出最后一步结果，escalate 输出首个通过 gate 的结果。父链将子组的完整输出传给下一步。并行分支普通失败时仍收齐其他分支。
- 每个节点可指定 `timeoutMs`、`maxRetries` 和 `gate`。子节点继承最近的超时与重试设置，运行受祖先本次尝试的截止时间约束。组任务默认重试 0 次。组重试会重新执行该组。顶层 single 保留原有重试和纠偏行为。
- chain 的 gate 检查最后一步，parallel 的 gate 分别检查目标，escalate 的 gate 检查每一档。并行子组作为父节点的验收目标时，父 gate 检查其汇总输出。
- 根预算 `budget.maxTokens` 和 `budget.maxCredits` 累计所有在途、已完成、失败及重试 run 的用量。启动前和运行中检查，超限停止整树并进入 `blocked`。未提供实际用量的通道沿用估算值，实际计费可能晚于停止。
- CLI 用 `dsh-agent-bridge supervisor stop <taskId>` 停止整树。MCP 或桌面工具使用 `agent_stop({"runId":"task:<taskId>"})`。无参数的 `supervisor stop` 仍用于排空并关闭 daemon。
- `/state`、`/progress` 的任务行包含 `tree`。组合节点用 `nodeId` 定位，`runId` 仅对应实际启动的叶子。报告记录节点状态、耗时及摘要；任务唤醒包含根状态与失败节点，即使后续换档成功也保留失败证据。

## DSH 原生子进程

在 `providers.json` 的 `providers` 中加入以下条目。命令可用时，每个 run 通过独立的 ACP stdio 子进程执行。

```json
{"id":"dsh-local","type":"dsh-native","command":"dsh","profile":"acp"}
```

`args` 是原样传递的启动参数。适配器追加 `--profile <profile>`，默认 `acp`；所选 profile 需提供 ACP stdio。可选 `model` 设置默认模型，派单时的 `model` 优先。适配器依次执行 `initialize`、`session/new` 和 `session/prompt`，需要时通过 ACP 切换模型。文本分片写入输出日志，`end_turn` 表示成功，usage 保存服务实际返回的值。每个 run 结束后回收进程；需要交互授权的工具请求返回取消。

在 Desktop 0.2.2-rc.5 上，官方路由读取 `DEEPSEEK_API_KEY`，桌面登录使用独立的 `deepseek-account` 模型选项。Windows 启动器参数、环境变量映射和固定词验证见[多机安装、升级回滚、凭据与 MCP 接入指南](https://github.com/shaoandy1211/cobax-dsh-tools/blob/v0.8.0/docs/INSTALL.md)。运行谱系由 daemon 根据已记录的 parentId 检查，根深度为 0，DSH 最大深度为 2。祖先包含同一 provider ID 或无法验证时拒绝启动。桥启动的 DSH 子进程通过环境携带父 run ID。

## 多任务调度

daemon 启动时读取桥数据目录中的 `config.json`（默认 `~/.dsh-agent-bridge/config.json`）。例如 `{"maxTasks":4,"maxProviderRuns":2,"providerLimits":{"codex":1},"queueTimeoutMs":300000}`。所有限制均为正整数。全局默认分别为 4 个任务、每个 provider 2 个 run、等待 300000 ms。环境变量 `DSH_AGENT_BRIDGE_MAX_TASKS`、`DSH_AGENT_BRIDGE_MAX_PROVIDER_RUNS`、`DSH_AGENT_BRIDGE_QUEUE_TIMEOUT_MS` 可覆盖全局值，`providerLimits` 对指定 provider 优先。

任务在依赖满足后占用一个槽位直到报告落盘。每个 provider 在已就绪的等待者中优先选择提交最早的任务，同一任务按叶子入队顺序启动。独立 run 按自身提交顺序参与竞争。显式 ACP 会话继续使用已有会话池。Supervisor 叶子使用独立上下文。不同任务对同一工作目录的文件修改仍共享，需隔离文件时请分别指定 cwd。

`/state` 与 `/progress` 按任务 ID 展示执行树，顶层或叶子等待容量时显示 `queued`。provider 排队受队列超时与节点剩余时间共同约束。结果报告列出排队 run 的等待时长、状态及 ID。重启时按日志恢复待派发 run 的 ID、顺序和截止时间；已启动但失去进程管道的 run 沿用 stale 处理。缩小任务限额时，已接纳的任务先收口，再接纳新任务。

## 监督与纠偏

- 要持续监督的任务，用 `supervisor_post` 提交任务 ID、标题、说明、通道和工作目录。Supervisor 在后台跟踪运行，可按任务约束检测停滞、重复错误和越界修改。用 `supervisor_progress` 查看证据，用 `supervisor_report` 收集增量报告，处理后用 `supervisor_ack` 确认。
- 对已运行的任务，用 `agent_tail` 查看最近输出，再用 `agent_nudge` 给出具体纠偏指令。支持持续会话的通道可以保留上下文，一次性进程需要重启任务。`agent_steer` 会停止旧运行并返回新的运行 ID，请用新 ID 收集结果。
- 运行结束后可用 `agent_inbox` 查看通知。确认结果已经处理后再确认通知。

## 本机要求与数据

需要 Node.js 22 或以上版本。代理 CLI 需要在启动 DSH 的环境中可用，OpenCode 也是可选通道。安装插件不会代为登录，派单使用所选服务的账号与额度。任务提示、日志、结果及 Supervisor 状态保存在 `~/.dsh-agent-bridge`。可以在启动 DSH 和 CLI 前统一设置 `DSH_AGENT_BRIDGE_HOME`。任务面板通过本机回环端口 39520 读取状态。

## 完成即唤醒

Lead 通过 `agent_run` 异步派单或 `supervisor_post` 发单后可以结束当前回合。直接 run 到达终态、受监管任务通过验收或最终阻塞时，协作桥向原会话发送 run ID、结果摘要和文件路径。空闲会话立即开新回合，忙碌会话排入下一回合。用 `agent_inbox` 或 `supervisor_report` 收集并确认结果。

Host 在 `127.0.0.1` 随机端口提供 `POST /wake`。同一用户的 Host 与 daemon 共用私有数据目录。并行运行多个 profile 时应分别设置 `DSH_AGENT_BRIDGE_HOME`。发现文件 `wake.endpoint` 含端口、随机 Bearer token、PID 和启动时间，请勿分享。桌面端自己的 launch token 只通过 IPC 传递，不落盘。

Host 使用 session v4 的专属消息来源 `dsh-agent-bridge`。请求包含 `text`、可选 `sessionId` 和可选 `meta.eventId`。成功返回 `{ok:true,sessionId}`。派发记录中的 `wakeRequested` 和 `originSessionId` 标记来源。缺少会话 ID 时，在已加载的非子智能体会话中按最后事件时间选择，空会话使用创建时间，同分按会话 ID 排序。指定的冷会话由 Host 恢复。

Supervisor 的内部重试和纠偏由任务统一收口。独立 CLI/MCP 派单默认只入队。run record 或任务账本中的 `wake` 记载状态和尝试次数。关闭 DSH、缺少宿主服务或持久化确认失败时，首次请求加两次重试后保留通知队列。Host 在注入前持久化事件占位，重复请求复用回执。注入过程中崩溃的未确认事件留给收件箱处理。

## 两层架构与升级

```text
DSH 宿主 ─ 插件（工具、Aerial dock、Host /wake）
              ↕ 127.0.0.1 HTTP + 私有端点令牌
           daemon ─ CLI 子进程 / 可复用的 ACP 子进程
```

daemon 直接消费 stdout/stderr 和 ACP 更新。每 1.5 秒检查队列、预算、停滞与 gate，运行结束时立即收集。所有 run、任务、进度、报告、通知、确认及 wake 回执写入同一个追加日志 `state.jsonl`。dock 的 `/state` 和 `/progress` 读取折叠状态，`/list` 保留兼容。兼容字段 `pid` 和 `workerPid` 在子进程启动后指向实际 CLI 或 ACP 进程。提示、原始输出、结果、模型缓存与含令牌的端点文件单独保存。请保护整个数据目录。

升级前收齐任务并停止旧 daemon，保留桥数据目录的备份。具体命令见[多机安装、升级回滚、凭据与 MCP 接入指南](https://github.com/shaoandy1211/cobax-dsh-tools/blob/v0.8.0/docs/INSTALL.md)。

daemon 异常退出时，运行中的 Host 自动拉起它。独立 CLI/MCP 在下一次工具请求时拉起。重启后检查在途 run 的 PID，并将失去管道的 run 记为 `failed`、`stale:true`。关联任务进入 blocked，避免重复产生副作用。存活的孤儿进程可能继续运行，复派前请核实。ACP 的内存对话上下文随原进程结束。

## English

In DSH Plugin Manager, choose **Add**, paste the release tarball URL above and install. Sign in to a supported local CLI, then ask DSH to delegate a self-contained task with `agent_run` and collect its output with `agent_wait`. For monitored work, use `supervisor_post` and read `supervisor_report`. Finish active jobs and stop the Supervisor before removing or upgrading the bundle.

## 周期清理与任务看板

daemon 在启动恢复和运行期间共用 stale 检查。扫描间隔默认 45000 ms，可在 `config.json` 设置 `staleScanMs`，或用 `DSH_AGENT_BRIDGE_STALE_SCAN_MS` 覆盖。在下一个到期的 daemon tick 上，失去 worker 的 running 记录写入 failed、stale 和终态时间。任务树记录失败叶子，向原会话发送原有粒度的 wake。HTTP run、尚未取得 PID 的启动过程和队列继续由原有超时管理。重启时失去管道但仍存活的旧 PID 保留其 provider 槽位，直至退出。

扫描周期独立于 `stallMs`。监督任务沿用停滞期限（默认 5 分钟）及支持的纠偏策略，检查最近输出和日志修改时间。独立 CLI 同时核对 PID、输出时间和日志 mtime。保持连接时连续静默 15 分钟按 stall 失败，两条输出管道均已关闭且持续静默 5 分钟按 stale 失败。复用的 ACP 会话允许等待同一会话的前序轮次。普通 CLI 已回报的非零退出码仍按执行错误处理。

`/state` 的每个任务包含 `elapsedMs`、`progress.completed/total` 及以根节点为首项的 `tree` 数组。进度统计已收口的直接步骤，包含失败或跳过。节点的 `children` 保留嵌套关系，待启动节点的 `runId` 为 null。`/progress` 保留原有的单根树对象。看板保留已收口的子步骤，可按任务展开。
