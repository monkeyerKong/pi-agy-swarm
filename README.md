# pi-agy-swarm

Full Antigravity (`agy`) Swarm & Dynamic Workflow Orchestration replicated as a native Pi Coding Agent (`@earendil-works/pi-coding-agent` v1.9+) package.

## Capabilities (100% Parity with AGY + Production Hardening)

- **Native `swarm` Tool**: `add` (`n`, `tasks` sharding, `fork`, `workspace: inherit|share|branch`, `role`, `model`, `remote`, `tools`), `status`, `models` (`all: true`), `model` (runtime hot-swap preserving conversation via RPC `set_model`), `kill`, `title`, `post`, `read_board`, `blackboard`, `merge`, `backfill`, `remote`.
- **Multi-Stage YAML DAG Conductor (`swarm_run_dag`)**: `depends_on`, `loop_to`, `loop_condition` (`not_boxed_correct`, `verdict != Correct`, `contains:`, `regex:`), `max_iterations`, `{stage_artifact.X}` interpolation, and `\boxed{Correct}` verdict extraction.
- **Scale Tiers & Backfill**: `small` / `medium` / `large` tiers with hard coordinator prompt directives, target spawn counts, concurrency caps, and continuous backfill queue.
- **Task Classification**: `Build` / `Artifact` / `Message` automatic classification controlling default worktree isolation and delivery contract.
- **Role Division**: `coordinator`, `worker`, `updater` (exclusive blackboard writer), `synthesizer`, `verifier`, `critic`, `narrator`, `monitor`.
- **Blackboard Exclusive Write Lock**: `.swarm_blackboard_<id>.md` writable exclusively by the active `updater` worker (or coordinator when no updater exists).
- **Workspace Isolation**: `inherit`, `share` (detached git worktree), `branch` (dedicated git worktree branch + `merge` + cleanup on `kill`).
- **Visualization**:
  - Live compact TUI widget above editor
  - `/swarm board` (or `Ctrl+Shift+S`) interactive TUI overlay with **Graph / Raw / Workers / Blackboard** tabs
  - `/swarm web` local HTTP + SSE dashboard with **Graph (SVG DAG) / Raw Board / Blackboard & Artifacts / Custom `view.html`** tabs
- **Python `run_workflow` Tool**: Top-level `await`, `agent()`, stateful multi-turn agents, `parallel()`, `pipeline()`, `phase()`, `log()`, `call_tool()`, and `trajectory()`.
- **Cross-Machine Remote Workers**: `--remote-agent gpu1=ssh://user@host/path` & `/swarm remote add` running `pi --mode rpc` over SSH stdio with automatic `-R` bridge tunnel, plus optional `--remote-control` authenticated HTTP API.
- **Rate-Limit Retry & Crash Recovery**: Pi RPC `set_auto_retry(true)` + exponential backoff on 429/529/transient errors, persistent `.pi-swarm/<id>/state.json` journal, automatic session-preserving worker restarts, and `/swarm resume`.

## Installation

```bash
# From GitHub
pi install git:github.com/monkeyerKong/pi-agy-swarm

# Or from local checkout
pi install ~/pi-agy-swarm
```

## Quick Usage inside Pi

```text
/swarm Implement Redis cache layer with benchmarks --tier medium --type build
/swarm dag build-verify-loop Add rate-limiting middleware with unit tests
/swarm board
/swarm web
/swarm remote add gpu1=ssh://user@10.0.0.2/home/user/repo
/swarm resume
```
