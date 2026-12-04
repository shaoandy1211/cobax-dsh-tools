# Cobax DSH tools

Install two DeepSeek Harness bundles from their versioned GitHub Release tarballs. Both use Node.js 22 or later and have zero required third-party npm runtime dependencies.

| Package | Provides |
| --- | --- |
| `@cobax/dsh-agent-bridge` | DSH delegation tools, composer dock, CLI, local workers, ACP sessions and the supervisor |
| `@cobax/dsh-plugin-delegation-policy` | Optional system-prompt rules for routing work to subscription-backed agents |

## Install on a new computer

**Inside DSH**, send the following instruction as one message. The plugin manager accepts one spec per call and applies each bundle to the active profile.

```text
Use plugin_manager with action install_bundle and enabled=true for each of these two targets: https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.0/cobax-dsh-agent-bridge-0.1.0.tgz and https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.0/cobax-dsh-plugin-delegation-policy-0.1.0.tgz
```

**From a terminal**, open DeepSeek Harness Desktop once to initialize its profile, then fully quit it. With the DSH CLI on PATH, install both bundles in one command and reopen Desktop.

```sh
dsh plugin --profile desktop add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.0/cobax-dsh-agent-bridge-0.1.0.tgz https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.0/cobax-dsh-plugin-delegation-policy-0.1.0.tgz
```

The bridge can also be installed on its own. For offline installation, download both Release assets first and pass their local tarball paths to the same command. The plugin manager also accepts an absolute path to a tarball or to an extracted `package/` directory. Directory installs need to retain their source directory.

On a machine without DSH, install the standalone bridge in a Node project with `pnpm add https://github.com/shaoandy1211/cobax-dsh-tools/releases/download/v0.1.0/cobax-dsh-agent-bridge-0.1.0.tgz` and run `pnpm exec dsh-agent-bridge status`.

## Configure and verify

The bundle patches register the plugins, and the bridge resolves its modules relative to its installed entry point. The DSH host provides tool registration, system prompts, slots and the browser React runtime. Install and authenticate only the external agent CLIs you intend to use. Executable discovery is primarily Windows-oriented. Set `CODEX_BIN`, `KIMI_BIN`, `OPENCODE_BIN`, `COPILOT_LOADER` (Copilot's npm loader JS) or `GH_BIN` when a channel lives elsewhere.

Runs, logs, model cache, session endpoints and supervisor state live in `~/.dsh-agent-bridge`. To override this location, set `DSH_AGENT_BRIDGE_HOME` in the environment of both DSH and the CLI before launch. The legacy `AGENT_BRIDGE_DATA_DIR` remains a fallback. Use the same absolute data directory across processes.

Check for both packages with the DSH `plugin_manager` action `list_bundles`. For a standalone install or from the profile directory:

```sh
pnpm exec dsh-agent-bridge status
pnpm exec dsh-agent-bridge supervisor start
pnpm exec dsh-agent-bridge status
pnpm exec dsh-agent-bridge supervisor stop
```

An idle installation returns `{"online":false}`. After startup, status includes the daemon PID. Supply a run ID to read its record. The dock connects to port 39520 on loopback. Its read-only HTTP API exposes run summaries and usage with permissive CORS. Use it on a trusted desktop.

## Upgrade or migrate

Finish active jobs, then stop the supervisor from the old install. In DSH, use `remove_bundle` with each installed package name and repeat `install_bundle` with the new versioned asset URLs. For the CLI, quit Desktop, run the following removal command, then repeat the installation command with the new URLs and reopen Desktop. The bridge data directory persists across package upgrades.

```sh
dsh plugin --profile desktop remove @cobax/dsh-agent-bridge @cobax/dsh-plugin-delegation-policy
```

For a migration from the development links, use `@local/dsh-plugin-agent-bridge` and `@local/dsh-plugin-delegation-policy` as the removal targets. Remove any manually added old plugin entries or overrides for `bridgePath` and `usageModule` before enabling the new bundles. Install the new bundles into the same profile.

### After npm registry publication

Use `plugin_manager` action `install_bundle` with target `@cobax/dsh-agent-bridge@0.1.0` or `@cobax/dsh-plugin-delegation-policy@0.1.0`. The CLI syntax on Desktop 0.2.2-rc.5 is:

```sh
dsh plugin --profile desktop add @cobax/dsh-agent-bridge@0.1.0 @cobax/dsh-plugin-delegation-policy@0.1.0
```

On a different host that documents the shorter `install` alias, the bridge command is `dsh plugin install @cobax/dsh-agent-bridge@0.1.0`. Check that host's help before using it. Version 0.1.0 is distributed here as tarballs.

## Troubleshooting

- **CLI syntax or missing profile** — run `dsh plugin --help` and check the target profile name. On Desktop 0.2.2-rc.5 the CLI forwards pnpm arguments and requires `--profile`.
- **Dock unavailable** — check `http://127.0.0.1:39520/health` and close any older instance occupying the port. The bundled client uses port 39520.
- **Channel unavailable** — run `pnpm exec dsh-agent-bridge agents`, check the corresponding executable and authenticate that provider on this machine.
- **Supervisor appears offline** — use `supervisor start`, then check that DSH and the shell share a writable data directory. An offline supervisor is normal before first use.

## Verify packed artifacts from source

Run these commands at the repository root. For the last two lines, replace `<consumer>` with a newly created Node project outside the workspace. Give pnpm the absolute paths of both locally packed tarballs.

```sh
mkdir dist
npm pack ./packages/agent-bridge ./packages/delegation-policy --pack-destination dist --ignore-scripts
pnpm --dir <consumer> add --offline --ignore-scripts <bridge.tgz> <policy.tgz>
node scripts/smoke-packed.mjs <consumer>
```

The smoke test uses a temporary data directory and a local Node process as the provider fixture. It starts the real supervisor from an asynchronous worker, verifies that the worker exits while the daemon remains responsive, then stops the daemon.

MIT licensed.
