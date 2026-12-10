---
name: agy-swarm
description: "Antigravity-style multi-agent swarm orchestration inside Pi: scale tiers (small/medium/large), Build/Artifact/Message classification, git worktree isolation, exclusive-writer blackboard, YAML Stage DAG conductor with \\boxed{Correct} loop gates, worker model hot-swap, and custom view.html dashboards."
---

# Pi AGY Swarm Orchestration Guide

Use this skill whenever operating a `/swarm` session in Pi.

## 1. Task Classification (Build / Artifact / Message)

- **Build**: Code changes, refactoring, bugfixes, tests. Spawn editing workers with `workspace: "branch"` (or `"share"`), keep verifiers/critics on `workspace: "inherit"`, and always call `swarm{action:"merge", name:"<worker>"}` BEFORE `swarm{action:"kill"}`.
- **Artifact**: Reports, specs, designs, benchmarks. Use parallel workers + `updater` (blackboard) + `synthesizer` + `critic`/`verifier`.
- **Message**: Investigation or Q&A. Keep workers on `workspace: "inherit"` and return a crisp evidence-backed summary.

## 2. Scale Tiers & Continuous Backfill

- `small`: target >= 4 spawns, up to 3 concurrent, >= 1 verifier.
- `medium`: target >= 10 spawns, up to 5 concurrent, `updater` + `synthesizer` + `verifier` + `critic` + `monitor`.
- `large`: target >= 20 spawns, up to 8 concurrent, sharded squads (`n` / `tasks`), >= 2 verifiers, `narrator`.
- Use `swarm{action:"backfill", tasks:[...]}` to keep slots filled as workers finish.

## 3. Roles & Blackboard Ownership

- Spawn `role: "updater"` to own `.swarm_blackboard_<id>.md` exclusively. All other workers read the blackboard and send `@updater` proposals on the board.
- Spawn `role: "verifier"` and `role: "critic"` to independently validate outputs and emit `\boxed{Correct}` or `\boxed{Incorrect}`.
- Use `swarm{action:"model", name:"<worker>", model:"<provider/id>", reason:"..."}` to hot-swap a waiting worker's model without losing its conversation history.

## 4. Multi-Stage YAML DAG Conductor

Use `swarm_run_dag` with built-in templates (`build-verify-loop`, `research-synthesize`, `parallel-shards-merge`) or inline YAML supporting:
- `depends_on`: parallel DAG dependencies
- `{stage_artifact.X}`: pass upstream stage artifacts into prompts
- `loop_to` + `loop_condition` (e.g. `not_boxed_correct`, `verdict != Correct`) + `max_iterations`

## 5. Custom `view.html` Overview Panel

Write a custom HTML file to `.pi-swarm/<swarmId>/view.html` to populate the **Custom `view.html`** tab in `/swarm web`. It can query `/api/state`, `/api/board`, `/api/blackboard`, `/api/artifacts/<name>`, and subscribe to `/api/events` (SSE).
