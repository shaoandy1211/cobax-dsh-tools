# Agent 协作桥

在 DSH 对话中把任务派给本机的 Codex、Kimi 或 Copilot，由常驻 Supervisor 跟踪长任务、纠正偏离并收集结果。v0.1.1 将派单工具、运行面板、CLI、worker、Supervisor 和系统提示词策略装入同一个插件。

## 安装 v0.1.1

在 DSH 插件页点 **添加** → 粘贴下方 tarball URL → **安装**。DSH 自动安装依赖并选择 bundle，无需手动运行 pnpm。插件没有必需的第三方 npm 运行时依赖。使用前请先安装并登录至少一个代理 CLI。

```text
https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.1/cobax-dsh-agent-bridge-0.1.1.tgz
```

也可以让 DSH 调用 `plugin_manager`，每次提交一个 tarball：

```json
{"action":"install_bundle","target":"https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.1/cobax-dsh-agent-bridge-0.1.1.tgz","enabled":true}
```

使用终端时先退出 Desktop，再执行以下命令并重新打开。插件页、管理工具和 CLI 也接受 npm spec（例如 `@cobax/dsh-agent-bridge@0.1.1`），前提是所用 registry 已发布该版本。本次公开分发使用 GitHub Release tarball。

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.1/cobax-dsh-agent-bridge-0.1.1.tgz
```

安装后可在对话中说：“用 Codex 概括当前目录的 README，限三条，不改文件，完成后把结果发给我。” 用 `agent_run` 获取运行 ID，用 `agent_wait` 读取结果。长任务可用 `supervisor_post` 提交。[完整工具与首次使用指引](packages/agent-bridge/docs/DETAIL.md)

## 升级与卸载

先结束任务并收集结果，运行已安装的 `dsh-agent-bridge supervisor stop`。在 DSH 中调用 `remove_bundle` 移除旧包，再用 `install_bundle` 安装新版；仅卸载时，到移除旧包为止。若 Desktop 提示重启，重启后检查 `list_bundles` 和 `list_plugins`。从旧版或开发链接迁移时按已安装的包名逐个移除。运行记录保存在 `~/.dsh-agent-bridge`。

## 从源码验证

在仓库根目录使用 Node.js 22 或以上版本，将 tarball 安装到 workspace 外的新目录。将下方占位符换成绝对路径。

```sh
mkdir dist
npm pack ./packages/agent-bridge --pack-destination dist --ignore-scripts
npm install --prefix <consumer> --offline --ignore-scripts --no-audit --no-fund <tarball>
node scripts/smoke-packed.mjs <consumer>
```

MIT License.
