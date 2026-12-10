---
description: Launch a Build-type AGY Swarm with branch worktree isolation, independent verifier (\boxed{Correct}), and critic review
---

Activate a Build-mode Pi AGY Swarm for the following engineering task:

$@

Follow this protocol:
1. Title the swarm with `swarm{action:"title"}`.
2. Either run `swarm_run_dag` with template `build-verify-loop` OR orchestrate workers directly with `swarm{action:"add", workspace:"branch"}` for implementers and `workspace:"inherit"` for `updater`, `verifier`, and `critic`.
3. Require the verifier to execute real tests and emit `\boxed{Correct}` before merging branches (`swarm{action:"merge"}`).
4. Only kill workers after their changes are cleanly merged and verified.
