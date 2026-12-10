---
name: agy-workflow
description: "Write and execute Python 3.8+ dynamic workflow scripts using the run_workflow tool with agent, parallel, pipeline, phase, log, call_tool, and trajectory primitives."
---

# Dynamic Python Workflows (`run_workflow`)

Use `run_workflow` when orchestration logic is best expressed as Python code (loops, fan-out/aggregate, staged pipelines, conditional retries).

## Primitives

| Primitive | Description |
|---|---|
| `log(*args)` | Emit a log line to workflow output and UI |
| `phase(name)` | Start a named phase |
| `await agent(prompt, schema, role=None, workspace="inherit", model=None)` | One-shot agent returning JSON matching `schema` via `finish` |
| `a = agent(standing_prompt, role=...)`; `await a(prompt, schema)` | Stateful multi-turn agent preserving context (`a.conversation_id`) |
| `await parallel(items, fn)` | Concurrent fan-out returning results in item order (cancels peers on failure) |
| `await pipeline(items, fn)` | Sequential pipeline returning results in item order |
| `await call_tool(name, **kwargs)` | Invoke a Pi tool directly (raises `ToolError` on failure/denial) |
| `await trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)` | Inspect earlier conversation steps |

## Example

```python
phase("Discover")
files = await agent(
    "List TypeScript files in src/. Return paths only.",
    schema={"type": "array", "items": {"type": "string"}},
    role="File scout",
)

phase("Review")
reviews = await parallel(
    files,
    lambda f: agent(f"Review {f} for bugs. Reply concisely.", schema={"type": "string"}, role=f"Review {f}"),
)
for f, r in zip(files, reviews):
    log(f, "=>", r)
```
