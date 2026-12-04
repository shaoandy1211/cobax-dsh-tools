# Agent bridge

Delegates DSH work to other agents on this machine and keeps one legible run tree of what happened.

## What it adds

Core delegation tools:

- `agent_models` — lists every delegate-able agent and its models. Copilot models are discovered live
  from the local Copilot CLI over ACP, including each model's premium-request multiplier.
- `agent_run` — sends one self-contained task to `copilot`, `codex`, `kimi` or `opencode` in an isolated
  run. Async by default: it returns a run id immediately.
- `agent_wait` — waits for one run and returns its terminal record plus the child's result text.
- `agent_status` — reads one run record.
- `agent_tree` — Aerial-style overview: roots with nested children, live statuses, models, credit summary.
- `agent_stop` — stops a running run.

## How to use it

1. Call `agent_models` when a model choice matters.
2. Call `agent_run` with a complete brief: the child sees only `prompt`. Pass `parentId` so the run tree
   keeps the delegation chain.
3. Fan out independent tasks in parallel; wait once per run, then check `agent_tree`.
4. Read the result text, not just the completion status.

## Routing that works well

- Heavy engineering and tests: `codex`, default model, `xhigh` only for hard tasks.
- UI, Chinese copy, long-document compression: `kimi` or `copilot` with `kimi-k3`.
- English writing and general one-shot analysis: `copilot` with a 1x Gemini 4 or Claude Sonnet model.
- Read-only audit slices: `opencode` with `mode: "plan"`.
- Expensive Copilot models (Claude Opus/Fable are 15x) only when the task explicitly needs them.

## Architecture

Two layers:

1. The bundled `bridge/` directory: channel discovery, ACP model
   discovery, run records and the run tree. It also exposes a CLI and an MCP stdio server, so agents
   outside DSH can delegate through the same bridge.
2. This plugin: thin DSH host tools that call layer 1.

Run records live under `~/.dsh-agent-bridge/runs/<runId>/` (`record.json`, `prompt.md`, `output.log`,
`result.md`). The run tree is derived from those records.

## Limitations

- Async runs execute in detached worker processes, so they survive a DSH restart but cannot stream live
  progress into the chat; poll `agent_wait` when a result is needed.
- Delegated agents receive text only: no attachments and no access to the parent conversation.
- Copilot runs consume the Copilot subscription's premium requests; check `agent_models` multipliers.
- The child's working directory is whatever `cwd` names; pass an absolute path for project work.
