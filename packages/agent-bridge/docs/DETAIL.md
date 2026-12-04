# Agent 协作桥

把任务派给你本机已配置的任意智能体（Codex、Kimi、Copilot、Claude Code、Gemini、DSH 智能体或自定义 CLI/HTTP 服务），常驻 Supervisor 监督长任务、纠偏并收集结果。 Leader 通过 `agent_models` 查看能力、可用性和统计，显式指定派单目标。

## 一键安装

在 DSH 插件页点 **添加** → 粘贴以下 tarball URL → **安装**。DSH 自动安装依赖并选择此 bundle，无需手动运行 pnpm。

```text
https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.4.0/cobax-dsh-agent-bridge-0.4.0.tgz
```

也可让 DSH 用 `plugin_manager` 的 `install_bundle` 安装，每次将一个 tarball URL 作为 `target`，设置 `enabled=true`。添加框也接受已发布到所用 registry 的 npm spec，例如 `@cobax/dsh-agent-bridge@0.4.0`。本版使用上方 Release 地址分发。终端安装请先退出 Desktop，再执行：

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.4.0/cobax-dsh-agent-bridge-0.4.0.tgz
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
- 展开 Aerial 面板或调用 `agent_models` 检查“可用/未配置”。检查范围为可执行文件与声明的环境变量；HTTP 服务连通性、账号登录及额度需实际请求确认。然后调用 `agent_run(agent="gemini", prompt="只回复 OK")`，按 `runId` 查看结果。
- `stats` 按每个 provider 最近结束的 20 条 run 计算。`count` 是终态条数，`successRate` 是完成比例，`averageDurationMs` 单位毫秒。`averageCostCredits` 仅平均实际报告的 `usage.aiCredits`，`costSamples` 是分母。没有样本时对应平均值为 `null`。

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

1. 在原 profile 收齐在途结果并确认报告，退出 DSH Host，再用旧版 `dsh-agent-bridge supervisor stop` 停止 daemon。备份整个桥数据目录和本机 DSH profile 配置。
2. 在同一 profile 用 `remove_bundle` 移除 v0.3.0，再用 `install_bundle` 安装本页 v0.4.0 tarball。保留原 `DSH_AGENT_BRIDGE_HOME` 和 `state.jsonl`；首次接入只需新增 `providers.json`。迁往其他本机 profile 时，保持原桥数据绝对路径（历史 run 引用绝对路径），在新 profile 配置相同环境变量，关闭旧 Host 后启动新 Host。
3. 用 `agent_models`、`agent_tree` 和 `supervisor_report` 核对 provider、历史记录与报告游标，提交短任务验证 wake。
4. 回滚时收齐 v0.4.0 结果，退出 Host，停止 daemon，另存本版数据。恢复升级前 profile 与数据备份，重新安装 [v0.3.0 tarball](https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.3.0/cobax-dsh-agent-bridge-0.3.0.tgz)，重启并核对历史。升级期间新增记录可在另存目录查阅。

daemon 异常退出时，运行中的 Host 自动拉起它。独立 CLI/MCP 在下一次工具请求时拉起。重启后检查在途 run 的 PID，并将失去管道的 run 记为 `failed`、`stale:true`。关联任务进入 blocked，避免重复产生副作用。存活的孤儿进程可能继续运行，复派前请核实。ACP 的内存对话上下文随原进程结束。

## English

In DSH Plugin Manager, choose **Add**, paste the release tarball URL above and install. Sign in to a supported local CLI, then ask DSH to delegate a self-contained task with `agent_run` and collect its output with `agent_wait`. For monitored work, use `supervisor_post` and read `supervisor_report`. Finish active jobs and stop the Supervisor before removing or upgrading the bundle.
