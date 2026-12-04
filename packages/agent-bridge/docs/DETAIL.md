# Agent 协作桥

把 DSH 对话中的任务交给本机已登录的 Codex、Kimi 或 Copilot，交由常驻 Supervisor 监督长任务，在跑偏时纠正，并把结果带回对话。插件同时提供派单策略、工具和输入框下方的任务面板。

## 一键安装

在 DSH 插件页点 **添加** → 粘贴以下 tarball URL → **安装**。DSH 自动安装依赖并选择此 bundle，无需手动运行 pnpm。

```text
https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.2.0/cobax-dsh-agent-bridge-0.2.0.tgz
```

也可让 DSH 用 `plugin_manager` 的 `install_bundle` 安装，每次将一个 tarball URL 作为 `target`，设置 `enabled=true`。添加框也接受已发布到所用 registry 的 npm spec，例如 `@cobax/dsh-agent-bridge@0.2.0`。本版使用上方 Release 地址分发。终端安装请先退出 Desktop，再执行：

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.2.0/cobax-dsh-agent-bridge-0.2.0.tgz
```

## 第一次派单

1. 安装并登录要使用的代理 CLI，确认它能在本机独立运行。重新打开 DSH，在插件页确认“Agent 协作桥”已启用。在对话中让 DSH 用 `agent_models` 查看通道和模型，用 `agent_usage` 查询可用的额度信息。
2. 在项目对话中说：“把当前项目的绝对路径作为工作目录，让 Codex 阅读 README，用三条中文要点总结，不改文件。” DSH 用 `agent_run` 提交 `agent`、`cwd` 和完整的 `prompt`，返回 `runId`。子任务只收到委托说明，需在其中写清目标、范围和交付物。
3. 让 DSH 用 `agent_wait` 带上这个 `runId` 取回结果正文。用 `agent_tree` 查看任务树，或直接在输入框下方查看运行状态。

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

## 升级与卸载

先结束任务并收集结果，运行旧安装提供的 `dsh-agent-bridge supervisor stop`。用 `plugin_manager` 的 `remove_bundle` 按包名移除旧版，再用 `install_bundle` 安装新版 tarball。从双包版迁移时逐个移除旧包；如需卸载，到移除步骤为止。按宿主提示重启，通过 `list_bundles` 和 `list_plugins` 确认只列出一个协作桥。运行记录保留在本机数据目录。

## English

In DSH Plugin Manager, choose **Add**, paste the release tarball URL above and install. Sign in to a supported local CLI, then ask DSH to delegate a self-contained task with `agent_run` and collect its output with `agent_wait`. For monitored work, use `supervisor_post` and read `supervisor_report`. Finish active jobs and stop the Supervisor before removing or upgrading the bundle.
