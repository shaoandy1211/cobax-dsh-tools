# Changelog

## 0.8.0 (2026-12-07)

- 单行 Aerial 打开按任务状态分列的全宽看板，支持来源会话、Team 只读标记、步骤展开、需处理筛选及 DSH 外观跟随。

## 0.7.1 (2026-12-07)

- Aerial 单独展开运行与排队任务，完成记录由 `done N` 独立展开。Dock 移除了 provider 可用性文字。

## 0.7.0 (2026-12-07)

- 跨会话任务接管与操作审计、可选 wake 收件人、Agent Teams 只读任务镜像和 Dock 来源分组。

## 0.6.2 (2026-12-07)

- Recover vanished workers during daemon ticks, release their slots and persist a single terminal event.
- Show concurrent task trees, elapsed time and per-node evidence in the Aerial dock.

## 0.6.1 (2026-12-04)

- Limit concurrent supervisor tasks and provider runs independently. Persist FIFO waits, deadlines and task-specific reports across daemon restarts.
- Show concurrent task count, active nodes and elapsed time in the dock.

## 0.6.0 (2026-12-04)

- Execute nested chain, parallel and escalation tasks with two composite levels, up to eight leaf runs, per-node retries and deadlines, and a shared task budget.
- Expose the execution tree in progress, dock and reports. Stop a whole task by ID and receive one completion notification with failed-node summaries.

## 0.5.1 (2026-12-04)

- Resolve provider environment references at the CLI, HTTP and native ACP transport boundaries. Document the Desktop account and official API-key routes.
- Show Supervisor mode, current steps, durations and short results in the Aerial dock. Both state and progress endpoints expose the same task projection.
- Add portable provider examples and installation, upgrade, rollback and MCP instructions.

## 0.5.0 (2026-12-04)

- Expose operator-supplied model metadata and profile preferences alongside provider availability and recent observations.
- Execute explicit single, chain, parallel and escalate tasks through the daemon. Journal child runs, account for aggregate usage and deliver one task report to the originating Lead.
- Add an isolated DSH ACP subprocess provider with parent-chain validation and a depth limit of two.

## 0.4.0 (2026-12-04)

- Register local CLI and OpenAI-compatible HTTP providers through a hot-reloaded profile file. Surface capabilities, readiness and recent run statistics to the Leader. Explicit dispatch uses the existing Supervisor, journal and wake flow.

## 0.3.0 (2026-12-04)

- Run CLI children, pooled ACP turns and supervision in one daemon. Replay run, task, report, inbox and wake state from a single journal. Retain the v0.2 tool, CLI, MCP and Host follow-up interfaces.

## 0.2.0 (2026-12-04)

- Wake the originating DSH Lead turn when a delegated run or supervised task finishes. Retain the notification inbox when the Host is offline.

## 0.1.1 (2026-12-04)

- Install the bridge, workers, Supervisor and delegation prompt in a single DSH bundle.
- Show the localized plugin name, Cobax orbit icon and bilingual getting-started guide in Plugin Manager.

## 0.1.0 (2026-12-04)

- Package the DSH tools, composer dock, CLI, workers and supervisor together. Ship the delegation policy as an independently installable bundle.
- Resolve worker and plugin entry points from the installed package. Support `DSH_AGENT_BRIDGE_HOME` for run records, logs, sessions and supervisor state.
- Expose read-only supervisor availability through `dsh-agent-bridge status`. A run ID still selects a single run.
- Cover detached supervisor startup from an installed worker with a regression smoke test.
