#!/usr/bin/env python3
"""
Pi AGY Dynamic Workflow Python Runtime.

Executes a user/agent Python workflow script with top-level `await` support and
injects Antigravity's orchestration primitives:
  - log(*args)
  - phase(name)
  - agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None)
  - parallel(items, fn)
  - pipeline(items, fn)
  - call_tool(name, **kwargs)
  - trajectory(last=None, types=None, tools=None, min_index=None, max_index=None)
  - args, WORKSPACES, CONVERSATION_ID, STEP_INDEX, ToolError
"""

import ast
import asyncio
import inspect
import json
import os
import sys
import traceback
import urllib.error
import urllib.request
from typing import Any, Callable, Dict, Iterable, List, Optional


BRIDGE_URL = os.environ["PI_SWARM_BRIDGE_URL"]
BRIDGE_TOKEN = os.environ["PI_SWARM_BRIDGE_TOKEN"]
WORKFLOW_RUN_ID = os.environ["PI_WORKFLOW_RUN_ID"]


class ToolError(Exception):
    def __init__(self, tool: str, message: str, denied: bool = False):
        super().__init__(f"Tool '{tool}' failed: {message}")
        self.tool = tool
        self.message = message
        self.denied = denied


class Step(dict):
    """Dict with attribute access returning None for missing keys (matches agy Step)."""

    def __getattr__(self, key: str) -> Any:
        return self.get(key, None)


_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _bridge_post_sync(endpoint: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"{BRIDGE_URL}{endpoint}",
        data=data,
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {BRIDGE_TOKEN}",
        },
        method="POST",
    )
    try:
        with _NO_PROXY_OPENER.open(req, timeout=3600) as resp:
            raw = resp.read().decode("utf-8")
            parsed = json.loads(raw)
            if not parsed.get("ok"):
                raise RuntimeError(parsed.get("error", f"Bridge call {endpoint} failed"))
            return parsed.get("data", {})
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(body)
            msg = parsed.get("error", body)
        except Exception:
            msg = body
        raise RuntimeError(f"Bridge HTTP {e.code} on {endpoint}: {msg}") from None


async def _bridge_post(endpoint: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    return await asyncio.to_thread(_bridge_post_sync, endpoint, payload)


_ACTIVE_AGENTS: List["AgentHandle"] = []
_AGENT_SEQ = 0


def _next_agent_key() -> str:
    global _AGENT_SEQ
    _AGENT_SEQ += 1
    return f"{WORKFLOW_RUN_ID}-a{_AGENT_SEQ}"


def log(*args: Any) -> None:
    text = " ".join(str(a) for a in args)
    try:
        _bridge_post_sync("/workflow/log", {"runId": WORKFLOW_RUN_ID, "text": text})
    except Exception:
        print(f"[log] {text}", file=sys.stderr, flush=True)


def phase(name: str) -> None:
    try:
        _bridge_post_sync("/workflow/phase", {"runId": WORKFLOW_RUN_ID, "name": str(name)})
    except Exception:
        print(f"[phase] {name}", file=sys.stderr, flush=True)


class _LazyCoroutine:
    """Lazy awaitable returned by agent calls, parallel, pipeline, and call_tool."""

    def __init__(self, factory: Callable[[], Any]):
        self._factory = factory
        self._task: Optional[asyncio.Task] = None

    def _ensure_task(self) -> asyncio.Task:
        if self._task is None:
            self._task = asyncio.create_task(self._factory())
        return self._task

    def __await__(self):
        return self._ensure_task().__await__()


class AgentHandle:
    """
    Matches agy's `agent(...)` primitive:
      - `await agent(prompt, schema)` runs once and caches the result.
      - `a = agent(standing_prompt); await a(turn_prompt, schema)` keeps context across turns.
      - Exposes `.conversation_id`.
      - Cannot be both awaited directly and called across turns.
    """

    def __init__(
        self,
        prompt: Optional[str] = None,
        schema: Any = None,
        role: Optional[str] = None,
        type_name: str = "self",
        workspace: str = "inherit",
        model: Optional[str] = None,
    ):
        self._standing_prompt = prompt
        self._default_schema = schema
        self._role = role
        self._type_name = type_name
        self._workspace = workspace
        self._model = model
        self._agent_key = _next_agent_key()
        self._mode: Optional[str] = None  # "oneshot" | "stateful"
        self._oneshot_task: Optional[asyncio.Task] = None
        self._turn_lock = asyncio.Lock()
        self._first_turn = True
        self._closed = False
        self.conversation_id: Optional[str] = None
        _ACTIVE_AGENTS.append(self)

    def _normalize_schema(self, schema: Any) -> Dict[str, Any]:
        s = schema if schema is not None else self._default_schema
        if s is None:
            raise ValueError("agent() requires a JSON `schema` (e.g. {'type': 'string'})")
        if isinstance(s, str):
            return json.loads(s)
        if isinstance(s, dict):
            return s
        raise TypeError("schema must be a dict or JSON schema string")

    async def _run_turn(self, prompt_text: str, schema: Any, keep_alive: bool) -> Any:
        if self._closed:
            raise RuntimeError("Agent has been closed")
        normalized_schema = self._normalize_schema(schema)
        async with self._turn_lock:
            standing = self._standing_prompt if (keep_alive and self._first_turn) else None
            self._first_turn = False
            data = await _bridge_post(
                "/workflow/agent_turn",
                {
                    "runId": WORKFLOW_RUN_ID,
                    "agentKey": self._agent_key,
                    "prompt": prompt_text,
                    "standingPrompt": standing,
                    "schema": normalized_schema,
                    "role": self._role,
                    "typeName": self._type_name,
                    "workspace": self._workspace,
                    "model": self._model,
                    "keepAlive": keep_alive,
                },
            )
            if data.get("conversationId"):
                self.conversation_id = data["conversationId"]
            return data.get("result")

    def __await__(self):
        if self._mode == "stateful":
            raise RuntimeError("An agent handle cannot be both called and awaited directly.")
        self._mode = "oneshot"
        if self._oneshot_task is None:
            if not self._standing_prompt:
                raise ValueError("Awaiting agent() directly requires `prompt` to be set.")
            self._oneshot_task = asyncio.create_task(
                self._run_turn(self._standing_prompt, self._default_schema, keep_alive=False)
            )
        return self._oneshot_task.__await__()

    def __call__(self, prompt: str, schema: Any = None):
        if self._mode == "oneshot":
            raise RuntimeError("An agent handle cannot be both awaited directly and called.")
        self._mode = "stateful"
        return _LazyCoroutine(lambda: self._run_turn(prompt, schema, keep_alive=True))

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            await _bridge_post("/workflow/agent_close", {"runId": WORKFLOW_RUN_ID, "agentKey": self._agent_key})
        except Exception:
            pass

    def __del__(self):
        if not self._closed and self._mode == "stateful":
            self._closed = True
            try:
                _bridge_post_sync("/workflow/agent_close", {"runId": WORKFLOW_RUN_ID, "agentKey": self._agent_key})
            except Exception:
                pass


def agent(
    prompt: Optional[str] = None,
    schema: Any = None,
    role: Optional[str] = None,
    type_name: str = "self",
    workspace: str = "inherit",
    model: Optional[str] = None,
) -> AgentHandle:
    return AgentHandle(
        prompt=prompt,
        schema=schema,
        role=role,
        type_name=type_name,
        workspace=workspace,
        model=model,
    )


def parallel(items: Iterable[Any], fn: Callable[[Any], Any]) -> _LazyCoroutine:
    items_list = list(items)

    async def _run() -> List[Any]:
        if not items_list:
            return []

        async def _eval_one(item: Any) -> Any:
            val = fn(item)
            if inspect.isawaitable(val):
                return await val
            raise TypeError("parallel() fn(item) must return an awaitable (agent(), parallel(), pipeline(), or coroutine)")

        tasks = [asyncio.create_task(_eval_one(it)) for it in items_list]
        try:
            return await asyncio.gather(*tasks)
        except BaseException:
            for t in tasks:
                if not t.done():
                    t.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            raise

    return _LazyCoroutine(_run)


def pipeline(items: Iterable[Any], fn: Callable[[Any], Any]) -> _LazyCoroutine:
    items_list = list(items)

    async def _run() -> List[Any]:
        results: List[Any] = []
        for item in items_list:
            val = fn(item)
            if inspect.isawaitable(val):
                results.append(await val)
            else:
                raise TypeError("pipeline() fn(item) must return an awaitable")
        return results

    return _LazyCoroutine(_run)


def call_tool(name: str, **kwargs: Any) -> _LazyCoroutine:
    async def _run() -> str:
        data = await _bridge_post(
            "/workflow/call_tool",
            {"runId": WORKFLOW_RUN_ID, "name": name, "args": kwargs},
        )
        if data.get("isError"):
            raise ToolError(
                tool=name,
                message=str(data.get("error") or data.get("output") or "Tool error"),
                denied=bool(data.get("denied", False)),
            )
        return str(data.get("output", ""))

    return _LazyCoroutine(_run)


def trajectory(
    last: Optional[int] = None,
    types: Optional[List[str]] = None,
    tools: Optional[List[str]] = None,
    min_index: Optional[int] = None,
    max_index: Optional[int] = None,
) -> _LazyCoroutine:
    async def _run() -> List[Step]:
        data = await _bridge_post(
            "/workflow/trajectory",
            {
                "runId": WORKFLOW_RUN_ID,
                "last": last,
                "types": types,
                "tools": tools,
                "minIndex": min_index,
                "maxIndex": max_index,
            },
        )
        return [Step(s) for s in data.get("steps", [])]

    return _LazyCoroutine(_run)


def _compile_top_level_async(source: str, filename: str):
    """Wrap script body inside `async def __workflow_main__()` preserving line numbers & trailing expr repr."""
    tree = ast.parse(source, filename=filename, mode="exec")
    body = list(tree.body)
    if body and isinstance(body[-1], ast.Expr):
        last_expr = body[-1]
        body[-1] = ast.Return(value=last_expr.value)
        ast.copy_location(body[-1], last_expr)
    else:
        body.append(ast.Return(value=ast.Constant(value=None)))

    func_def = ast.AsyncFunctionDef(
        name="__workflow_main__",
        args=ast.arguments(
            posonlyargs=[],
            args=[],
            vararg=None,
            kwonlyargs=[],
            kw_defaults=[],
            kwarg=None,
            defaults=[],
        ),
        body=body,
        decorator_list=[],
        returns=None,
        type_comment=None,
    )
    ast.fix_missing_locations(func_def)
    mod = ast.Module(body=[func_def], type_ignores=[])
    ast.fix_missing_locations(mod)
    return compile(mod, filename, "exec")


async def _main() -> int:
    script_path = sys.argv[1]
    with open(script_path, "r", encoding="utf-8") as f:
        source = f.read()

    args_val = json.loads(os.environ.get("PI_WORKFLOW_ARGS", "{}"))
    workspaces_val = tuple(json.loads(os.environ.get("PI_WORKFLOW_WORKSPACES", "[]")))
    conversation_id = os.environ.get("PI_WORKFLOW_CONVERSATION_ID", "")
    step_index = int(os.environ.get("PI_WORKFLOW_STEP_INDEX", "0"))

    ns: Dict[str, Any] = {
        "__name__": "__main__",
        "__file__": script_path,
        "log": log,
        "phase": phase,
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
        "call_tool": call_tool,
        "trajectory": trajectory,
        "ToolError": ToolError,
        "Step": Step,
        "args": args_val,
        "WORKSPACES": workspaces_val,
        "CONVERSATION_ID": conversation_id,
        "STEP_INDEX": step_index,
    }

    try:
        code = _compile_top_level_async(source, script_path)
        exec(code, ns, ns)
        result = await ns["__workflow_main__"]()
        if result is not None:
            print(repr(result), flush=True)
        return 0
    except BaseException:
        traceback.print_exc()
        return 1
    finally:
        for h in list(_ACTIVE_AGENTS):
            await h.close()


if __name__ == "__main__":
    raise SystemExit(asyncio.run(_main()))
