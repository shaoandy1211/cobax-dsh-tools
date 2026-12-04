# 安装与运维 · v0.6.0

## 新电脑安装

准备 DSH Desktop、Node.js 22+，并安装和登录至少一个模型 CLI，或准备一个兼容的 HTTP 服务。退出 Desktop 后执行下面的一条命令，再重新打开 Desktop。

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.6.0/cobax-dsh-agent-bridge-0.6.0.tgz
```

Windows Desktop 0.2.2-rc.5 随附启动器位于安装目录的 `resources/runtime/cli/bin/dsh.cmd`。如果 PATH 中没有 `dsh`，用该启动器的完整路径替代命令名，或者在已打开的 Desktop 用 `plugin_manager` 调用：

```json
{"action":"install_bundle","target":"https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.6.0/cobax-dsh-agent-bridge-0.6.0.tgz","enabled":true}
```

启用插件，用 `agent_models` 查看目录。选一个可用目标执行 `agent_run(agent="<provider-id>", prompt="只回复 OK", async=false)`，核对状态和结果。

## 配置 provider 和偏好

默认数据目录为 `~/.dsh-agent-bridge`。可在启动 Host、daemon、CLI 与 MCP 前统一设置 `DSH_AGENT_BRIDGE_HOME`。每个并行使用的 DSH profile 应有独立的数据目录。将[完整配置示例](../packages/agent-bridge/providers.example.json)复制到该目录并命名为 `providers.json`。tarball 根目录也含该示例。按本机实际命令、服务地址与模型名修改，保留需要的条目。

```json
{"providers":[
  {"id":"claude-code","type":"generic-cli","command":"claude","args":["-p","--","{prompt}"]},
  {"id":"local-http","type":"generic-http","baseUrl":"http://127.0.0.1:8000/v1","protocol":"openai-chat","models":["local-model"],"apiKeyEnv":"SERVICE_TOKEN","env":{"SERVICE_TOKEN":"${LOCAL_MODEL_KEY}"}},
  {"id":"dsh-native","type":"dsh-native","command":"dsh","profile":"acp","apiKeyEnv":"DEEPSEEK_API_KEY","env":{"DEEPSEEK_API_KEY":"${DEEPSEEK_API_KEY}"}}
]}
```

- `env` 左侧是目标变量，`${NAME}` 从 daemon 的启动环境读取。CLI 与 native 将其传给子进程。HTTP 在请求内解析 `apiKeyEnv` 对应的变量，作为 Bearer 凭据；仅发送所选凭据。未声明映射时，三个适配器都按 `apiKeyEnv` 同名读取。缺少声明的环境变量会令 provider 显示 unavailable。无认证的本机 HTTP 服务可以省略认证字段，远程认证服务使用 HTTPS。
- provider 文件在查询和派单时重新读取。修改父进程环境后，需要退出 Host、停止 daemon，再从新环境启动。把密钥保存在账号管理器、通过安全方式注入的环境变量或仅当前用户可读写的私有凭据文件（Unix 权限 0600，Windows 使用当前用户专属 ACL）。配置、命令参数、任务说明和诊断输出只使用引用。
- 在同一目录创建可选 `preferences.json`，例如 `{"prefer":["kimi","claude-code"],"avoid":[],"budget":"low"}`。在 `providers.json` 条目上可加 `modelMeta`。Lead 根据目录和偏好显式派单。
- 内置 CLI 的自动发现面向 Windows 常见安装位置。其他安装布局可在 daemon 环境设置 `CODEX_BIN`、`KIMI_BIN`、`OPENCODE_BIN` 指向对应可执行文件，或用 `COPILOT_LOADER` 指向 Copilot 的 Node 启动脚本。通用 CLI 支持 PATH 中的命令或可执行文件的绝对路径。

### DSH 原生凭据

Desktop 0.2.2-rc.5 的 `dsh --profile acp` 启动 stdio ACP 服务。桥通过 initialize、session/new、可选的模型切换和 session/prompt 执行任务。路径选择有两种：

1. **官方 API key**。默认路由 `deepseek-official`、模型 `deepseek-flash` 使用 `DEEPSEEK_API_KEY`。上例适合启动环境注入。DSH 也支持在自己的 credential store（默认 `$DSH_HOME/.credentials.yaml`，DSH_HOME 缺省为 `~/.dsh`）管理引用。如果凭据由该文件提供，请在桥配置中省略 `apiKeyEnv` 和相应的 env 映射，让 DSH 解析。DSH 的本地凭据服务优先检查自身文件，再检查继承环境。设置子进程的 `env.DSH_HOME` 可指定已有私有配置根目录。
2. **桌面账号**。Desktop 登录后，让 ACP 使用同一 DSH_HOME，在 provider 上设置 `"model":"[\"deepseek-account\",\"deepseek-flash\"]"`，省略 API key 字段。该字符串是此版本 ACP 的模型选项值。账号凭据由 DSH 读取；桥只传递模型选择。更换模型时选取该账号路由提供的选项。

Windows 的 Desktop 专用 `dsh.cmd` 包装 Electron。配置 native provider 时，将 `command` 设为安装目录内 `DeepSeek Harness.exe` 的绝对路径，将 `args` 设为 `["--expose-internals","<安装目录>/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js"]`，并在 `env` 增加 `"ELECTRON_RUN_AS_NODE":"1"`。其他能直接执行 `dsh` 的安装可沿用上例。用 `agent_run(agent="dsh-native", prompt="只回复 JADE", async=false)` 检查返回文本与 `end_turn`。

## 升级与回滚

1. 收齐在途 run、任务报告及 wake。退出 DSH Host，用当前版本的 `dsh-agent-bridge supervisor stop` 停止 daemon。若返回 draining，等 `dsh-agent-bridge status` 显示 offline。
2. 私下备份完整桥数据目录和 DSH profile。在同一个 profile 重新执行顶部安装命令，重开 Desktop。v0.5.0 的 `state.jsonl` 可直接重放。旧 run 的独立摘要取决于历史记录中已有的信息。历史记录引用绝对路径，换电脑时建议新建数据目录，仅迁移 provider 引用和偏好并在新机登录。
3. 用 `agent_models`、`supervisor_status` 和 `supervisor_report` 核对目录与历史，派一次固定词任务检查完成唤醒。
4. 回滚前同样收口并停止 Host 和 daemon，另存升级期间的数据。恢复升级前的 profile 和数据备份，用顶部命令替换为 [v0.5.0 tarball](https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.5.0/cobax-dsh-agent-bridge-0.5.0.tgz)，重开并检查状态。

## CLI 与 MCP 反向接入

在希望使用 CLI 的环境中安装同一 Release 的 tarball，例如 `npm install --global <tarball-URL>`。也可以用 Node 直接执行已安装包的 `bridge/cli.mjs`。所有进程使用同一用户和数据目录。

```sh
dsh-agent-bridge models --json
dsh-agent-bridge run --agent kimi --prompt "Reply only OK" --sync
dsh-agent-bridge supervisor post task.json
dsh-agent-bridge supervisor progress <task-id>
dsh-agent-bridge supervisor report
```

其他 MCP 客户端可注册 stdio 服务。下面是采用 mcpServers 格式的客户端配置；Windows 客户端若不能直接执行 npm shim，使用 `node` 作为 command，并将已安装包的 `bridge/cli.mjs` 绝对路径放在 args 的第一项。

```json
{"mcpServers":{"agent-bridge":{"command":"dsh-agent-bridge","args":["mcp"]}}}
```

通过 tools/list 查看可用工具，以 tools/call 调用 `agent_run`、`agent_wait`、`supervisor_post` 或 `supervisor_report`。Host 派单记录来源会话，终态后向其投递。独立 CLI/MCP 派单默认由发起方收取结果。

## 故障排查

| 现象 | 检查与处理 |
|---|---|
| daemon offline 或 dock 离线 | 用 `dsh-agent-bridge status` 检查发现端点，再用 `supervisor start` 启动。确认 Host、CLI 使用同一数据目录，Host 能监听 dock 所用的回环端口 39520。旧 daemon 仍在运行时，先收口再按升级流程重启。 |
| 完成后没有唤醒 | 核对派单是否来自 Lead、Host 是否在线、Host 和 daemon 是否共享数据目录。在 run 记录或任务账本查看 wake 状态与尝试次数。用 `agent_inbox` 或 `supervisor_report` 收取回退通知。 |
| provider unavailable 或推理失败 | 用 `models --json` 查看 reason、configError，检查命令及环境变量名。确认可以在 Host 启动环境中直接运行 CLI。native 需同时确认 ACP 模型路由、账号登录或 key；HTTP 检查地址、认证和模型。 |
| 查证输出或恢复状态 | 数据目录包含 `state.jsonl`、`runs/<runId>/output.log`、`runs/<runId>/result.md` 和复合任务的 `supervisor/task-<id>.report.txt`。可用 `agent_tail` 查看近期输出。端点文件包含私有令牌；排查时仅分享脱敏后的必要片段。 |
