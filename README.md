# Agent 协作桥 · v0.8.0

把任务派给本机已配置的任意智能体，由常驻 Supervisor 监督执行，任务完成或阻塞时可通知发起会话、最近活跃会话或指定收件人。

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.8.0/cobax-dsh-agent-bridge-0.8.0.tgz
```

退出 Desktop 后执行命令，再重新打开。也可以在插件管理器中粘贴同一 tarball URL。首次运行、Windows 启动器、账号配置、升级与故障排查见[多机安装指南](docs/INSTALL.md)。

## 跨会话控制与 Agent Teams 只读同步

同一桥数据目录下，所有 Lead 共享 daemon。用 `bridge_whoami` 查看当前会话及其发起的任务，用 `supervisor_status` 查看全局任务，用 `agent_tree` 查看 run。桥条目包含 `source`、`originSessionId`、`ownerSessionId`。通过 `supervisor_claim({taskId})` 或 `supervisor_claim({runId})` 接管。接管保留原始发起者和创建时的通知策略。停止整项任务使用 `agent_stop({runId:"task:<id>"})`。暂停和恢复默认影响全局调度，也可传入 `taskId` 暂停或恢复该任务后续派发。

`supervisor_report` 默认返回所有会话的未确认报告。`scope:"session"` 选择当前发起会话，也可显式传 `sessionId`。操作记录显示 `actorSessionId`，可分别用 `since` 和 `controlSince` 延续报告与操作游标。批量 ack 按全局报告游标生效，处理单个报告可按 `taskId` 确认。

在 `supervisor_post` 或 `agent_run` 设置 `wakeTarget`。默认 `"origin"`，`"active"` 根据 Host 已挂载 Lead 的最近用户消息时间选择目标（无消息时取创建时间），`"all"` 投递至所有已挂载 Lead，也可传会话 ID 数组。共享桥目录的在线 Host 分别登记端点，跨 Host 合并活跃会话。指定 ID 支持 Host 冷恢复。收件人按完成时状态确定，广播按收件人去重、限速，每个任务发送一条汇总。投递失败可从 `agent_inbox` 查看。

Host 探测可选的 `agentTeams` 服务。对已挂载根 Agent 调用 `listTasks`，随后消费 `team/task` 和 `team/mode`。全局状态保留来源字段，看板按任务状态展示，Team 条目用 `(sessionId,id)` 标识，保留负责人、阻塞依赖与 revision。删除项从视图移除，历史镜像在 daemon 重启后恢复。团队任务的修改仍由 DSH 团队板处理。

## 能力矩阵

| 入口或适配器 | 可做什么 | 配置位置 |
|---|---|---|
| 内置 Codex、Kimi、GitHub Copilot、OpenCode | 在指定工作目录派单、读取结果、停止运行。Kimi、Copilot、OpenCode 支持显式复用 ACP 会话 | 各代理自身的 CLI 和登录配置 |
| `generic-cli` | 接入 Claude Code、Gemini 等本机命令，读取纯文本或 JSONL | `providers.json` 的 command、args、env |
| `generic-http` | 请求 OpenAI 兼容的 Chat Completions 接口，读取 SSE 或普通 JSON | baseUrl、model 列表、可选 apiKeyEnv |
| `dsh-native` | 为每个 run 启动独立 DSH ACP 进程，支持模型选择、流式文本和取消 | command、profile、可选 model、env |
| 常驻 Supervisor | 检查依赖、预算、停滞及验收条件，保存报告，向原会话投递完成通知 | `supervisor_post` 的任务说明及约束 |
| Aerial dock | 显示任务计数，打开全宽任务看板查看进度与结果 | 对话输入框下方的「任务看板 ▸」 |
| CLI / stdio MCP | 从终端或其他智能体派单、等待、收集报告，共用同一 daemon | `dsh-agent-bridge` / `dsh-agent-bridge mcp` |

先用 `agent_models` 检查 provider，再用 `agent_run` 派一件小任务，用 `agent_wait` 取回结果。模型元数据和 preferences 供 Lead 选择目标。额度、模型可访问性以真实请求为准。

## 四种执行模式

下表给出应加入 `supervisor_post` 的字段。每次另提供唯一的 `id`、`title`、`prompt` 和已存在的绝对工作目录 `cwd`。

| 模式 | 派单示例 | 验收方式 |
|---|---|---|
| single | `{"mode":"single","agent":"codex"}` | 单个目标，可按配置纠偏或重试 |
| chain | `{"mode":"chain","steps":[{"role":"作者","agent":"kimi"},{"role":"复核","agent":"codex"}]}` | 逐步传递完整结果，失败时停止，最后一步检查 gate |
| parallel | `{"mode":"parallel","targets":[{"agent":"kimi"},{"agent":"claude-code"}]}` | 同一说明独立执行，等待每个目标收口 |
| escalate | `{"mode":"escalate","targets":[{"agent":"kimi"},{"agent":"codex"}],"gate":{"regex":"^PASS"}}` | 按序尝试，首个通过的结果结束任务 |

chain、parallel 和 escalate 可再嵌套一层，整树最多启动 8 个叶子 run。展开看板卡片子步骤可查看各层节点。分数表示已收口的步骤数（含跳过）与总数；当前步骤可同时有多个。完整结果仍可按 run ID 读取。工具字段、预算与 wake 交付语义见[插件详情](packages/agent-bridge/docs/DETAIL.md)。

## 并发配置

默认最多同时执行 4 个顶层任务，每个 provider 同时执行 2 个 run。同一 provider 优先启动较早提交任务的就绪 run，同一任务内按入队顺序启动。可在 `~/.dsh-agent-bridge/config.json` 中配置，重启 daemon 生效。

```json
{"maxTasks":4,"maxProviderRuns":2,"providerLimits":{"kimi":1},"queueTimeoutMs":300000}
```

环境变量 `DSH_AGENT_BRIDGE_MAX_TASKS`、`DSH_AGENT_BRIDGE_MAX_PROVIDER_RUNS`、`DSH_AGENT_BRIDGE_QUEUE_TIMEOUT_MS` 分别覆盖同名含义的全局值。单个 provider 的显式上限优先。排队时间计入节点超时，任务报告列出等过槽位的 run ID 和等待时长。用 `task:<id>` 停止指定任务。

daemon 默认每 45 秒检查运行中的 worker。已消失的进程写入 failed/stale 终态，并沿用原有的任务或 run 唤醒机制。可通过 `config.json` 的 `staleScanMs` 或环境变量 `DSH_AGENT_BRIDGE_STALE_SCAN_MS` 设置扫描间隔（毫秒）。监督任务沿用停滞纠偏规则。独立 CLI 会核对日志修改时间，保持连接时允许连续静默 15 分钟。

## 任务看板

点击输入框下方 Aerial 的「任务看板 ▸」打开全宽看板。五列按排队、运行中、待审查、已完成、失败排列，阻塞并入失败。每个 supervisor 任务或独立 run 占一张卡，来源会话显示在角标，Team 卡标记只读。「只看需我处理」显示待审查和失败列的任务。运行中任务默认展开前四个子步骤，每列每页最多 50 张卡。

按 Esc、点击遮罩或右上角 × 关闭看板。看板实时跟随 DSH 的浅色、深色或系统外观，同一窗口内记住筛选和步骤展开状态。打开时每 2.5 秒刷新，关闭后停止轮询。单行 dock 保留最近一次的任务计数，窗口重新获得焦点或当前 Lead 开始、结束运行时刷新。成本单位为桥记录的 credits（cr），缺失值显示「—」。日志入口显示摘要及可供 agent_tail 查询的 run ID。审查进入来源会话，重试提示在来源会话或 CLI 中重新派发。

## 从源码验证

```sh
npm pack ./packages/agent-bridge --ignore-scripts
npm install --prefix ./consumer --offline --ignore-scripts --no-audit --no-fund ./cobax-dsh-agent-bridge-0.8.0.tgz
node scripts/smoke-packed.mjs ./consumer
```

使用 Node.js 22 或更高版本。发布记录见 [CHANGELOG](CHANGELOG.md)。项目采用 MIT 许可证。
