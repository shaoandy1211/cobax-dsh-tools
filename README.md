# Agent 协作桥

在 DSH 对话中把任务派给本机的 Codex、Kimi 或 Copilot，由常驻 Supervisor 跟踪长任务、纠正偏离并收集结果。任务结束时自动唤醒派单的 Lead 会话。

## 安装 v0.3.0

在 DSH 插件页点 **添加** → 粘贴下方 tarball URL → **安装**。DSH 自动安装依赖并选择 bundle，无需手动运行 pnpm。插件没有必需的第三方 npm 运行时依赖。使用前请先安装并登录至少一个代理 CLI。

```text
https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.3.0/cobax-dsh-agent-bridge-0.3.0.tgz
```

也可以让 DSH 调用 `plugin_manager`，每次提交一个 tarball：

```json
{"action":"install_bundle","target":"https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.3.0/cobax-dsh-agent-bridge-0.3.0.tgz","enabled":true}
```

使用终端时先退出 Desktop，再执行以下命令并重新打开。插件页、管理工具和 CLI 也接受 npm spec（例如 `@cobax/dsh-agent-bridge@0.3.0`），前提是所用 registry 已发布该版本。本次公开分发使用 GitHub Release tarball。

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.3.0/cobax-dsh-agent-bridge-0.3.0.tgz
```

安装后可在对话中说：“用 Codex 概括当前目录的 README，限三条，不改文件，完成后把结果发给我。” 用 `agent_run` 获取运行 ID，用 `agent_wait` 读取结果。长任务可用 `supervisor_post` 提交。[完整工具与首次使用指引](packages/agent-bridge/docs/DETAIL.md)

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

1. 从 v0.2.0 升级前，收集并确认在途任务，运行旧版 `dsh-agent-bridge supervisor stop`。备份整个 `DSH_AGENT_BRIDGE_HOME`（默认 `~/.dsh-agent-bridge`）。
2. 用 `remove_bundle` 移除旧包，再用 `install_bundle` 安装本页 v0.3.0 tarball。重启 DSH；也可运行新版 `dsh-agent-bridge supervisor start`。首次启动从旧文件导入，保留报告游标和已读状态。用 `supervisor status`、`tree` 和 `notifications list` 核对。
3. 回滚时先收集 v0.3.0 结果，停止 daemon、关闭 Host，另存当前数据目录。恢复升级前备份，移除 v0.3.0 并重新安装 [v0.2.0 发布包](https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.2.0/cobax-dsh-agent-bridge-0.2.0.tgz)，重启 Host 和旧 Supervisor。v0.3.0 期间新增记录保留在另存目录中。

daemon 异常退出时，运行中的 Host 自动拉起它。独立 CLI/MCP 在下一次工具请求时拉起。重启后检查在途 run 的 PID，并将失去管道的 run 记为 `failed`、`stale:true`。关联任务进入 blocked，避免重复产生副作用。存活的孤儿进程可能继续运行，复派前请核实。ACP 的内存对话上下文随原进程结束。

## 从源码验证

在仓库根目录使用 Node.js 22 或以上版本，将 tarball 安装到 workspace 外的新目录。将下方占位符换成绝对路径。

```sh
mkdir dist
npm pack ./packages/agent-bridge --pack-destination dist --ignore-scripts
npm install --prefix <consumer> --offline --ignore-scripts --no-audit --no-fund <tarball>
node scripts/smoke-packed.mjs <consumer>
```

MIT License.
