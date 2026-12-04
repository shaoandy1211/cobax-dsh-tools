# Delegation policy

A system-prompt plugin for this DSH profile.

## What it does

Injects a fixed "Delegation policy" section (`order: 900`, name `delegation:policy`) into the system prompt
of every agent turn. The policy instructs the Lead agent to:

- triage every task first and delegate bulk work instead of doing it locally;
- route by strength: Codex for heavy engineering/tests/builds/CI analysis, Kimi for Chinese writing and
  long-document digestion, Copilot (1x models) for English writing, research and second opinions;
- keep its own context small (briefs in, summaries out, never paste raw agent output);
- run long work asynchronously and collect results with `agent_run` / `agent_wait` / `agent_tree`;
- keep user-facing replies short because the Lead runs on metered API tokens.

## Why

The Lead conversation is billed per token (DeepSeek API), while the Codex, Kimi and Copilot subscriptions are
flat-rate or already paid. Without a persistent rule the Lead tends to do everything itself, wasting paid
subscription capacity and adding API cost.

## Scope and limitations

- It is advisory prompt text, not an enforced capability gate: it changes what the model is told, not what it
  can do. Enforcement still relies on the agent following the instruction.
- The injected text avoids prompt variables and internal markers, so it is safe for every assembly.
- Removing the plugin (or disabling its row) removes the section; no session state is stored.
