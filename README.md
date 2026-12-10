# pi-agy-swarm

Full Antigravity (`agy`) Swarm & Dynamic Workflow Orchestration replicated as a native Pi Coding Agent (`@earendil-works/pi-coding-agent` v1.9+) package.

---

## 核心能力（对标 AGY 原版 + 生产增强）

- **原生 `swarm` 工具**：`add`（`n` / `tasks` 分片、`fork` 分叉上下文、`workspace: inherit|share|branch`、`role`、`model`、`remote`、`tools`）、`status`、`models`（`all: true`）、`model`（通过 RPC `set_model` 运行时热换模型并保留对话）、`kill`、`title`、`post`、`read_board`、`blackboard`、`merge`、`backfill`、`remote`。
- **多阶段 YAML Stage DAG Conductor（`swarm_run_dag`）**：支持 `depends_on`、`loop_to`、`loop_condition`（`not_boxed_correct`、`verdict != Correct`、`contains:`、`regex:`）、`max_iterations`、`{stage_artifact.X}` 产物引用与 `\boxed{Correct}` verdict 门禁。
- **规模档位与持续补位**：`small` / `medium` / `large` 档位硬指令，支持目标 spawn 数、最大并发控制与 `backfill` 队列持续补位。
- **任务分类（Build / Artifact / Message）**：自动识别任务类型并决定默认 worktree 隔离策略与交付契约。
- **角色分工与黑板独占写锁**：内置 `coordinator`、`worker`、`updater`（`.swarm_blackboard_<id>.md` 独占写者）、`synthesizer`、`verifier`、`critic`、`narrator`、`monitor`。
- **Workspace 隔离**：`inherit`（共享目录）、`share`（detached git worktree）、`branch`（独立分支 git worktree，支持 `merge` 合并与 `kill` 自动清理）。
- **可视化面板**：
  - 编辑器上方实时状态 Widget
  - `/swarm board`（或快捷键 `Ctrl+Shift+S`）交互式 TUI 浮层（**Graph / Raw Board / Workers / Blackboard** 四标签页）
  - `/swarm web` 本地 HTTP + SSE Web Dashboard（**Graph SVG DAG / Raw Board / Blackboard & Artifacts / Custom `view.html`**）
- **Python 动态编排（`run_workflow`）**：顶层 `await`、`agent()`、多轮有状态 agent、`parallel()`、`pipeline()`、`phase()`、`log()`、`call_tool()`、`trajectory()`。
- **跨机 Remote Worker 与远程控制**：`--remote-agent` / `/swarm remote` 通过 SSH stdio 运行远程 `pi --mode rpc`（自动 `-R` 反向隧道连通消息板与黑板），支持 `--remote-control` Bearer Token HTTP API。
- **限流重试与崩溃恢复**：开启 Pi RPC `set_auto_retry` + 429/529 指数退避重试；持久化 `.pi-swarm/<id>/state.json` 与 worker 会话日志，支持异常自动重启与 `/swarm resume`。

---

## 一、安装

```bash
# 方式 1：直接从 GitHub 安装（推荐）
pi install git:github.com/monkeyerKong/pi-agy-swarm

# 方式 2：从本地克隆目录安装（方便本地开发调试）
git clone https://github.com/monkeyerKong/pi-agy-swarm.git ~/pi-agy-swarm
pi install ~/pi-agy-swarm

# 查看已安装扩展 / 更新 / 卸载
pi list
pi update --extensions
pi remove git:github.com/monkeyerKong/pi-agy-swarm
```

在 Pi 会话中修改本地代码后，执行 `/reload` 即可热重载。

---

## 二、日常使用方式（在 `pi` 终端内）

直接运行 `pi` 启动后，支持以下 4 种核心用法：

### 1. 一键启动 Swarm（自动分类 + 档位 + Web 面板）

```text
/swarm 实现 Redis 缓存层并补充单元测试 --tier medium --type build
```

- `--tier`：
  - `small`：目标 ≥ 4 次 spawn，最大 3 并发，至少 1 个 verifier
  - `medium`：目标 ≥ 10 次 spawn，最大 5 并发，启用 `updater` / `synthesizer` / `verifier` / `critic` / `monitor`
  - `large`：目标 ≥ 20 次 spawn，最大 8 并发，分片 worker squads + ≥ 2 个 verifier + `narrator`
- `--type`（可选，默认自动识别）：
  - `build`：代码开发/重构/修复，默认 `workspace: "branch"`（独立 git worktree）+ 独立验证 `\boxed{Correct}`
  - `artifact`：报告/方案/文档产物，默认 `synthesizer` 聚合 + `critic`/`verifier` 门禁
  - `message`：只读调研/问答，默认 `workspace: "inherit"`
- 启动后会自动拉起本地 Web 面板，并在编辑器上方显示实时 Swarm Widget。

### 2. 多阶段 YAML Stage DAG 流水线

```text
# 查看内置 DAG 模板
/swarm templates

# 直接运行内置模板
/swarm dag build-verify-loop 为接口增加限流中间件并跑通测试
/swarm dag research-synthesize 分析当前项目的性能瓶颈并输出优化方案
/swarm dag parallel-shards-merge 并行改造 auth、billing、notify 三个模块
```

内置模板位于 `templates/`：
- `templates/build-verify-loop.yaml`：Plan → Updater → Implement（branch worktree）→ Verifier（`\boxed{Correct}` 循环门禁）→ Critic → Synthesizer
- `templates/research-synthesize.yaml`：Parallel Recon → Updater → Synthesizer → Critic 循环门禁
- `templates/parallel-shards-merge.yaml`：Decompose → 3 分片并行 branch worktree → Integrate → Verifier 门禁

也可以在对话中让 Pi 直接调用 `swarm_run_dag` 传入自定义 YAML 路径或内联 YAML。

### 3. 实时可视化面板（TUI + Web + 自定义 `view.html`）

- **TUI 浮层**：输入 `/swarm board` 或随时按快捷键 **`Ctrl+Shift+S`**
  - `Tab` 或 `1`–`4` 切换：`Graph（DAG 与 Worker 拓扑）` / `Raw Board（消息板）` / `Workers（按 x 终止选中 worker）` / `Blackboard`
  - `↑`/`↓` 或 `j`/`k` 滚动，`w` 启动 Web UI，`Esc`/`q` 关闭
- **Web Dashboard**：输入 `/swarm web` 获取本地 `http://127.0.0.1:<port>` 地址，包含：
  - **Graph**：实时 SVG Stage DAG（实线 `depends_on` + 虚线 `loop_to`）与 Worker 卡片
  - **Raw Board**：实时消息流，支持直接从浏览器发送带 `@worker` / `@all` 的消息唤醒对应成员
  - **Blackboard & Artifacts**：实时查看 `.swarm_blackboard_<id>.md` 与各阶段产物
  - **Custom `view.html`**：将自定义 HTML 写入 `.pi-swarm/<swarmId>/view.html`（或项目根目录 `view.html`）即可自动渲染，页面可请求 `/api/state`、`/api/board`、`/api/blackboard`、`/api/artifacts/<name>` 及订阅 `/api/events`（SSE）

### 4. Python 动态编排（`run_workflow`）

在对话中让 Pi 调用 `run_workflow` 执行 Python 3.8+ 编排脚本（或用 `/skill:agy-workflow` 加载规范）：

```python
phase("Discover")
files = await agent(
    "List all .ts files under src/. Return paths only.",
    schema={"type": "array", "items": {"type": "string"}},
    role="Scout",
)

phase("Parallel Review")
reviews = await parallel(
    files,
    lambda f: agent(f"Review {f} for bugs and edge cases.", schema={"type": "string"}, role=f"Review {f}"),
)
for f, r in zip(files, reviews):
    log(f, "=>", r)
```

支持的原语：`log(*args)`、`phase(name)`、`agent(...)`（一次性 `await agent(...)` 及多轮有状态 `a = agent(...); await a(...)`）、`parallel(items, fn)`、`pipeline(items, fn)`、`call_tool(name, **kwargs)`、`trajectory(...)`。

---

## 三、进阶控制与常用命令

| 场景 | 命令 / 用法 |
|---|---|
| 查看 Swarm 全量状态 | `/swarm status` |
| 动态调整规模档位 | `/swarm tier small\|medium\|large` |
| 崩溃恢复 / 重启后继续 | `/swarm resume`（从最近 `.pi-swarm/<id>/state.json` 恢复，`@worker` 自动唤醒） |
| 停止并清理当前 Swarm | `/swarm stop` |
| 单 Worker 热换模型 | 对 Pi 说：`用 swarm 的 model 动作把 worker-1 换成 <provider/model>`（保留上下文并继续） |
| 合并 Worker Worktree 分支 | 对 Pi 说：`先用 swarm merge 合并 worker-1 的分支，再 kill`（注意 `kill` 会删除 worktree） |
| 跨机 SSH Remote Worker | 启动参数 `pi --remote-agent gpu1=ssh://user@host/remote/path`，或在会话内 `/swarm remote add gpu1=ssh://user@host/remote/path` |
| 远程 HTTP Control API | `pi --remote-control --swarm-web-port 8765`（自动生成 Bearer Token，调用 `POST /api/control`） |
| 快捷 Prompt 模板 | `/swarm-build <需求>`、`/swarm-dag <需求>` |
| 加载内置指南 Skill | `/skill:agy-swarm`、`/skill:agy-workflow` |

---

## 四、运行测试

```bash
node --test tests/swarm.test.mjs
```
