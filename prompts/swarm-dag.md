---
description: Execute a multi-stage YAML DAG template via swarm_run_dag
---

Run `swarm_run_dag` for the request below. Choose the best built-in template (`build-verify-loop`, `research-synthesize`, `parallel-shards-merge`) or compose a custom inline YAML DAG with `depends_on`, `{stage_artifact.X}`, `loop_to`, and `loop_condition: not_boxed_correct`:

$@
