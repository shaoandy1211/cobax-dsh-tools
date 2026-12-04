# Changelog

## 0.1.0 (2026-12-04)

- Package the DSH tools, composer dock, CLI, workers and supervisor together. Ship the delegation policy as an independently installable bundle.
- Resolve worker and plugin entry points from the installed package. Support `DSH_AGENT_BRIDGE_HOME` for run records, logs, sessions and supervisor state.
- Expose read-only supervisor availability through `dsh-agent-bridge status`. A run ID still selects a single run.
- Cover detached supervisor startup from an installed worker with a regression smoke test.
