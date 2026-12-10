/**
 * Pi AGY Swarm — Main Extension Entrypoint
 *
 * Replicates Antigravity (agy)'s full Swarm + YAML Stage DAG Conductor +
 * Python `run_workflow` orchestration + TUI/Web `view.html` visualization +
 * cross-machine SSH remote workers inside Pi Coding Agent.
 */

import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type AutocompleteItem, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { classifyTask, getTierConfig } from "../src/core/classifier.ts";
import { type AvailableModelDescriptor, SwarmManager } from "../src/core/manager.ts";
import { SwarmStateStore } from "../src/core/store.ts";
import { DagConductor, listBuiltinTemplates, loadDagTemplate } from "../src/dag/conductor.ts";
import type { SwarmTier, TaskCategory, WorkerRole, WorkspaceMode } from "../src/types.ts";
import { renderSwarmWidgetLines, SwarmBoardOverlay } from "../src/ui/tui-board.ts";
import { SwarmWebServer } from "../src/ui/web-server.ts";
import { WorkflowRunner } from "../src/workflow/runner.ts";

export default function (pi: ExtensionAPI) {
	// Workers spawned by SwarmManager or run_workflow load `extensions/worker-bridge.ts` instead.
	if (process.env.PI_SWARM_WORKER_NAME || process.env.PI_SWARM_WORKFLOW_FINISH === "1") {
		return;
	}

	let manager: SwarmManager | null = null;
	let webServer: SwarmWebServer | null = null;
	let workflowRunner: WorkflowRunner | null = null;
	let swarmActive = false;
	let lastCtx: ExtensionContext | null = null;

	// =========================================================================
	// CLI Flags (matches agy's --remote-agent & Remote Control)
	// =========================================================================
	pi.registerFlag("remote-agent", {
		description: "Comma-separated SSH remote Pi worker specs (e.g. gpu1=ssh://user@host/path)",
		type: "string",
		default: "",
	});
	pi.registerFlag("swarm-web-port", {
		description: "Optional port for the Pi AGY Swarm web dashboard",
		type: "string",
		default: "",
	});
	pi.registerFlag("remote-control", {
		description: "Enable authenticated HTTP Remote Control API on the swarm web server",
		type: "boolean",
		default: false,
	});

	// =========================================================================
	// Helpers
	// =========================================================================
	function getModelsFromCtx(ctx: ExtensionContext | null, all: boolean): AvailableModelDescriptor[] {
		if (!ctx) return [];
		if (!all && ctx.scopedModels.length > 0) {
			return ctx.scopedModels.map((entry) => ({
				provider: entry.model.provider,
				id: entry.model.id,
				name: entry.model.name,
				reasoning: entry.model.reasoning,
				recommended: true,
			}));
		}
		const available = ctx.modelRegistry.getAvailable();
		const list = available.map((m) => ({
			provider: m.provider,
			id: m.id,
			name: m.name,
			reasoning: m.reasoning,
		}));
		return all ? list : list.slice(0, 12);
	}

	function resolveTierModel(ctx: ExtensionContext | null, tier?: string): { provider?: string; id: string } | null {
		if (!tier || tier === "inherit") {
			if (ctx?.model) return { provider: ctx.model.provider, id: ctx.model.id };
			return null;
		}
		const all = getModelsFromCtx(ctx, true);
		const lower = tier.toLowerCase();
		if (lower === "flash_lite" || lower === "flash" || lower === "pro") {
			const match =
				all.find((m) => m.id.toLowerCase().includes(lower.replace("_", "-"))) ??
				all.find((m) => m.id.toLowerCase().includes(lower.split("_")[0]));
			if (match) return { provider: match.provider, id: match.id };
		}
		const exact = all.find(
			(m) => `${m.provider}/${m.id}`.toLowerCase() === lower || m.id.toLowerCase() === lower,
		);
		if (exact) return { provider: exact.provider, id: exact.id };
		if (tier.includes("/")) {
			const i = tier.indexOf("/");
			return { provider: tier.slice(0, i), id: tier.slice(i + 1) };
		}
		return { id: tier };
	}

	function refreshUi(ctx: ExtensionContext | null): void {
		if (!ctx || !ctx.hasUI || !manager || !swarmActive) return;
		const snap = manager.getSnapshot();
		const workers = Object.values(snap.workers);
		const working = workers.filter((w) => w.state === "working").length;
		ctx.ui.setStatus(
			"agy-swarm",
			`🐝 ${snap.title} (${working}w/${workers.length} · ${snap.totalSpawned}/${snap.targetSpawns})`,
		);
		if (ctx.mode === "tui") {
			ctx.ui.setWidget("agy-swarm", renderSwarmWidgetLines(manager, ctx.ui.theme, webServer?.url));
		}
	}

	async function ensureManager(
		ctx: ExtensionContext,
		options?: { swarmId?: string; restore?: boolean; goal?: string; tier?: SwarmTier; taskType?: TaskCategory },
	): Promise<SwarmManager> {
		lastCtx = ctx;
		if (!manager) {
			manager = new SwarmManager({
				rootCwd: ctx.cwd,
				swarmId: options?.swarmId,
				hooks: {
					getDefaultModel: () => (lastCtx?.model ? `${lastCtx.model.provider}/${lastCtx.model.id}` : undefined),
					getAvailableModels: (all) => getModelsFromCtx(lastCtx, all),
					setCoordinatorModel: async (provider, modelId) => {
						if (!lastCtx) return false;
						const m = lastCtx.modelRegistry.find(provider, modelId);
						if (!m) return false;
						return pi.setModel(m);
					},
					getCoordinatorSessionFile: () => lastCtx?.sessionManager.getSessionFile(),
					notifyCoordinator: (message, details, triggerTurn = true) => {
						pi.sendMessage(
							{
								customType: "swarm-event",
								content: message,
								display: true,
								details,
							},
							{ triggerTurn, deliverAs: "followUp" },
						);
					},
					recordUsage: (workerName, modelStr, usage) => {
						if (usage.input === 0 && usage.output === 0) return;
						const slash = modelStr.indexOf("/");
						const provider = slash > 0 ? modelStr.slice(0, slash) : lastCtx?.model?.provider || "unknown";
						const model = slash > 0 ? modelStr.slice(slash + 1) : modelStr;
						try {
							pi.appendUsage({
								kind: "swarm-worker",
								provider,
								model,
								usage: {
									input: usage.input,
									output: usage.output,
									cacheRead: usage.cacheRead,
									cacheWrite: usage.cacheWrite,
									totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
									cost: {
										input: 0,
										output: 0,
										cacheRead: 0,
										cacheWrite: 0,
										total: usage.cost,
									},
								},
								note: workerName,
							});
						} catch {
							// ignore usage accounting edge cases
						}
					},
				},
			});

			await manager.init(options);

			// Load --remote-agent specs from CLI flag
			const remoteFlag = String(pi.getFlag("remote-agent") || "").trim();
			if (remoteFlag) {
				for (const item of remoteFlag.split(",").map((s) => s.trim()).filter(Boolean)) {
					manager.registerRemote(item);
				}
			}

			manager.onEvent(() => {
				refreshUi(lastCtx);
			});

			workflowRunner = new WorkflowRunner(manager.bridge, {
				resolveTierModel: (tier) => resolveTierModel(lastCtx, tier),
			});
		}
		return manager;
	}

	async function ensureWebServer(ctx: ExtensionContext): Promise<string> {
		const mgr = await ensureManager(ctx);
		if (!webServer) {
			const rawPort = String(pi.getFlag("swarm-web-port") || "").trim();
			const port = rawPort ? Number(rawPort) : 0;
			const remoteControl = Boolean(pi.getFlag("remote-control"));
			webServer = new SwarmWebServer(mgr, { port: Number.isFinite(port) ? port : 0, remoteControl });
		}
		const url = await webServer.start();
		refreshUi(ctx);
		return url;
	}

	// =========================================================================
	// Custom Message Renderer for Swarm Board Wakeup Events
	// =========================================================================
	pi.registerMessageRenderer("swarm-event", (message, options, theme) => {
		const content = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
		const firstLine = content.split("\n")[0] || "Swarm update";
		let text = theme.fg("accent", "🐝 ") + theme.bold(firstLine);
		if (options.expanded) {
			text += "\n" + theme.fg("muted", content.split("\n").slice(1).join("\n"));
		} else {
			text += theme.fg("dim", ` (${options.keyHint("app.tools.expand", "to expand")})`);
		}
		return new Text(text, options.outputPad, 0);
	});

	// =========================================================================
	// Lifecycle Hooks
	// =========================================================================
	pi.on("session_start", async (_event, ctx) => {
		lastCtx = ctx;
	});

	pi.on("before_agent_start", async (event, ctx) => {
		lastCtx = ctx;
		if (!swarmActive || !manager) return;
		const snap = manager.getSnapshot();
		const tierCfg = getTierConfig(snap.tier, {
			targetSpawns: snap.targetSpawns,
			maxConcurrency: snap.maxConcurrency,
		});
		const cls = classifyTask(snap.goal || snap.title, snap.taskType);

		const directive = [
			"",
			"## Active Pi AGY Swarm Context",
			`- Swarm: ${snap.title} (${snap.swarmId})`,
			`- Task Classification: **${cls.category}** (${cls.reason})`,
			`- Delivery Contract: ${cls.deliveryContract}`,
			`- ${tierCfg.promptDirective}`,
			`- Current Spawns: ${snap.totalSpawned}/${snap.targetSpawns} (maxConcurrency=${snap.maxConcurrency})`,
			`- Blackboard: \`${snap.blackboardPath}\` (exclusive writer: \`@${snap.blackboardOwner}\`)`,
			`- Custom Dashboard: write \`${path.join(snap.swarmDir, "view.html")}\` to customize the Swarm Web UI \`view.html\` tab.`,
			"- Remember: land/merge worker branches (`swarm{action:'merge'}`) BEFORE `swarm{action:'kill'}` because killing deletes isolated worktrees.",
		].join("\n");

		return { systemPrompt: `${event.systemPrompt}\n${directive}` };
	});

	pi.on("session_shutdown", async () => {
		await webServer?.stop().catch(() => {});
		webServer = null;
		await manager?.shutdown().catch(() => {});
		manager = null;
		swarmActive = false;
	});

	// =========================================================================
	// Tool 1: `swarm` (Exact parity with agy's native swarm tool + board/blackboard/merge/backfill/remote)
	// =========================================================================
	pi.registerTool({
		name: "swarm",
		label: "Swarm",
		description:
			"Manage the swarm of Pi RPC workers on the shared message board. Actions: " +
			"`add` (spawn worker or sharded `<name>-1..k` via `n` or `tasks`, with `workspace: inherit|share|branch`, `fork`, `role`, `model`, `remote`, `tools`), " +
			"`status` (list roster, states, models, DAG, blackboard), " +
			"`models` (list available models; `all:true` for full catalog), " +
			"`model` (hot-switch a waiting worker or coordinator to another model keeping conversation), " +
			"`kill` (permanently end worker & delete its worktree), " +
			"`title` (name the swarm), " +
			"`post` (post to shared board with @mentions waking waiting/stopped workers), " +
			"`read_board` (read recent board messages), " +
			"`blackboard` (read or updater-exclusive write to `.swarm_blackboard_*.md`), " +
			"`merge` (merge a worker's branch worktree into main repo), " +
			"`backfill` (queue tasks to continuously backfill up to targetSpawns), " +
			"`remote` (register/list/remove SSH remote hosts).",
		promptSnippet: "Orchestrate parallel swarm workers on a shared board with worktree isolation, blackboard, model hot-swap, and remote SSH workers",
		promptGuidelines: [
			"Use swarm only when the user invokes /swarm or explicitly asks for multi-agent swarm orchestration.",
			"Use workspace='branch' or 'share' for authors editing code in parallel, and 'inherit' for readers/verifiers.",
			"Always merge or inspect a worker's branch with swarm{action:'merge'} BEFORE calling swarm{action:'kill'}.",
		],
		parameters: Type.Object({
			action: StringEnum([
				"status",
				"models",
				"add",
				"model",
				"kill",
				"title",
				"post",
				"read_board",
				"blackboard",
				"merge",
				"backfill",
				"remote",
			] as const),
			name: Type.Optional(Type.String({ description: "Worker roster name (or base name with n/tasks), or remote id" })),
			brief: Type.Optional(Type.String({ description: "Worker assignment (for add) or message content (for post/blackboard)" })),
			role: Type.Optional(
				StringEnum(["worker", "updater", "synthesizer", "verifier", "critic", "narrator", "monitor"] as const),
			),
			model: Type.Optional(Type.String({ description: "Model ID or provider/modelId (for add/model)" })),
			workspace: Type.Optional(StringEnum(["inherit", "share", "branch"] as const)),
			fork: Type.Optional(Type.String({ description: "Roster name or 'coordinator' to fork conversation history from" })),
			n: Type.Optional(Type.Integer({ minimum: 1, maximum: 16, description: "Spawn n copies (<name>-1..n)" })),
			tasks: Type.Optional(Type.Array(Type.String(), { description: "Per-worker slice targets (<name>-1..k)" })),
			tools: Type.Optional(Type.Array(Type.String(), { description: "Optional tool allowlist for the worker" })),
			remote: Type.Optional(Type.String({ description: "Registered remote host ID or ssh://user@host/path spec" })),
			title: Type.Optional(Type.String({ description: "Short title for the swarm (for title)" })),
			reason: Type.Optional(Type.String({ description: "Reason for model switch (for model)" })),
			all: Type.Optional(Type.Boolean({ description: "For models: list full model catalog" })),
			channel: Type.Optional(Type.String({ description: "Board channel name (for post/read_board)" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: "Max board messages (for read_board)" })),
			mode: Type.Optional(StringEnum(["read", "write", "append", "add", "list", "remove"] as const)),
			content: Type.Optional(Type.String({ description: "Content for post or blackboard write/append" })),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const mgr = await ensureManager(ctx);
			swarmActive = true;

			switch (params.action) {
				case "title": {
					if (!params.title) throw new Error("`title` is required for action='title'");
					mgr.setTitle(params.title);
					refreshUi(ctx);
					return {
						content: [{ type: "text", text: `Swarm titled: ${params.title}` }],
						details: { snapshot: mgr.getSnapshot() },
					};
				}

				case "status": {
					refreshUi(ctx);
					return {
						content: [{ type: "text", text: mgr.formatStatusText() }],
						details: { snapshot: mgr.getSnapshot() },
					};
				}

				case "models": {
					const models = mgr.listModels(Boolean(params.all));
					const formatted =
						models.length === 0
							? "(No configured models found)"
							: models
									.map((m) => `- ${m.provider}/${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}${m.reasoning ? " [reasoning]" : ""}`)
									.join("\n");
					return {
						content: [{ type: "text", text: `Available models (${models.length}):\n${formatted}` }],
						details: { models },
					};
				}

				case "add": {
					if (!params.name) throw new Error("`name` is required for action='add'");
					if (!params.brief) throw new Error("`brief` is required for action='add'");
					const created = await mgr.addWorkers({
						name: params.name,
						brief: params.brief,
						role: params.role as WorkerRole | undefined,
						workspace: params.workspace as WorkspaceMode | undefined,
						model: params.model,
						fork: params.fork,
						n: params.n,
						tasks: params.tasks,
						remote: params.remote,
						tools: params.tools,
						channel: params.channel,
					});
					refreshUi(ctx);
					const summary = created
						.map(
							(w) =>
								`@${w.name} [role=${w.role}, model=${w.model}, ws=${w.workspaceMode}${w.branchName ? `, branch=${w.branchName}` : ""}${w.remoteId ? `, remote=${w.remoteId}` : ""}]`,
						)
						.join("\n");
					return {
						content: [{ type: "text", text: `Spawned ${created.length} worker(s):\n${summary}` }],
						details: { workers: created },
					};
				}

				case "model": {
					if (!params.model) throw new Error("`model` is required for action='model'");
					const msg = await mgr.switchModel({
						name: params.name,
						model: params.model,
						reason: params.reason,
						actor: "coordinator",
					});
					refreshUi(ctx);
					return {
						content: [{ type: "text", text: msg }],
						details: { snapshot: mgr.getSnapshot() },
					};
				}

				case "kill": {
					if (!params.name) throw new Error("`name` is required for action='kill'");
					const msg = await mgr.killWorker(params.name, "coordinator");
					refreshUi(ctx);
					return {
						content: [{ type: "text", text: msg }],
						details: { snapshot: mgr.getSnapshot() },
					};
				}

				case "post": {
					const text = params.content ?? params.brief;
					if (!text) throw new Error("`content` (or `brief`) is required for action='post'");
					const posted = await mgr.board.post({
						from: "coordinator",
						role: "coordinator",
						channel: params.channel ?? "general",
						content: text,
					});
					return {
						content: [
							{
								type: "text",
								text: `Posted #${posted.seq} to #${posted.channel}${posted.mentions.length > 0 ? ` (notified: ${posted.mentions.map((m) => `@${m}`).join(", ")})` : ""}.`,
							},
						],
						details: { message: posted },
					};
				}

				case "read_board": {
					const formatted = mgr.board.formatRecent(params.limit ?? 30, params.channel);
					return {
						content: [{ type: "text", text: formatted }],
						details: { count: mgr.board.count },
					};
				}

				case "blackboard": {
					const mode = params.mode ?? "read";
					if (mode === "read") {
						const content = await mgr.blackboard.read();
						return {
							content: [
								{
									type: "text",
									text: `Blackboard (${mgr.blackboard.filePath}, exclusive writer: @${mgr.blackboard.currentOwner}):\n\n${content}`,
								},
							],
							details: { path: mgr.blackboard.filePath, owner: mgr.blackboard.currentOwner },
						};
					}
					const text = params.content ?? params.brief ?? "";
					const res = await mgr.blackboard.write({
						actor: "coordinator",
						role: "coordinator",
						content: text,
						mode: mode === "append" ? "append" : "replace",
					});
					if (!res.ok) {
						return {
							content: [{ type: "text", text: res.error || "Blackboard write rejected" }],
							details: res,
							isError: true,
						};
					}
					return {
						content: [{ type: "text", text: `Blackboard updated (v${res.version}).` }],
						details: res,
					};
				}

				case "merge": {
					if (!params.name) throw new Error("`name` is required for action='merge'");
					const res = await mgr.mergeWorker(params.name, params.reason);
					return {
						content: [
							{
								type: "text",
								text: res.message + (res.diffStat ? `\n\nDiff stat:\n${res.diffStat}` : ""),
							},
						],
						details: res,
						isError: !res.ok,
					};
				}

				case "backfill": {
					if (!params.tasks || params.tasks.length === 0) {
						throw new Error("`tasks` array is required for action='backfill'");
					}
					const queued = mgr.enqueueBackfill(
						params.tasks.map((t, i) => ({
							id: `bf-${Date.now()}-${i}`,
							namePrefix: params.name || "worker",
							role: (params.role as WorkerRole) || "worker",
							brief: params.brief ? `${params.brief}\n\n${t}` : t,
							workspace: (params.workspace as WorkspaceMode) || "inherit",
							model: params.model,
							remote: params.remote,
							tools: params.tools,
							owner: "coordinator",
						})),
					);
					return {
						content: [{ type: "text", text: `Queued ${params.tasks.length} backfill task(s) (pending in queue: ${queued}).` }],
						details: { queued },
					};
				}

				case "remote": {
					const sub = params.mode ?? "list";
					if (sub === "add") {
						if (!params.remote) throw new Error("`remote` spec (e.g. gpu1=ssh://user@host/path) is required");
						const spec = mgr.registerRemote(params.name ? `${params.name}=${params.remote}` : params.remote);
						return {
							content: [{ type: "text", text: `Registered remote host "${spec.id}" -> ${spec.target}${spec.remoteCwd ? `:${spec.remoteCwd}` : ""}` }],
							details: { remote: spec },
						};
					}
					if (sub === "remove") {
						if (!params.name) throw new Error("`name` (remote id) is required for remove");
						const ok = mgr.removeRemote(params.name);
						return {
							content: [{ type: "text", text: ok ? `Removed remote "${params.name}".` : `Remote "${params.name}" not found.` }],
							details: { ok },
						};
					}
					const remotes = mgr.listRemotes();
					const text =
						remotes.length === 0
							? "No remote hosts registered. Use swarm{action:'remote', mode:'add', remote:'gpu1=ssh://user@host/path'}."
							: remotes.map((r) => `- ${r.id}: ${r.target}${r.port ? `:${r.port}` : ""}${r.remoteCwd ? ` (${r.remoteCwd})` : ""}`).join("\n");
					return { content: [{ type: "text", text }], details: { remotes } };
				}
			}
		},
	});

	// =========================================================================
	// Tool 2: `swarm_run_dag` (Multi-stage YAML Stage DAG Conductor)
	// =========================================================================
	pi.registerTool({
		name: "swarm_run_dag",
		label: "Swarm Run DAG",
		description:
			"Execute a multi-stage YAML Stage DAG template using the Swarm Conductor. Supports `depends_on`, `loop_to`, `loop_condition`, `{stage_artifact.X}`, `\\boxed{Correct}` verdict gates, sharded stages, and automatic Build/Artifact/Message classification. Built-in templates: `build-verify-loop`, `research-synthesize`, `parallel-shards-merge`, or pass a custom YAML file path or inline YAML.",
		promptSnippet: "Run a multi-stage YAML DAG pipeline with depends_on, loop_to, {stage_artifact.X}, and \\boxed{Correct} verdict gates",
		parameters: Type.Object({
			template: Type.String({
				description: "Built-in template name (`build-verify-loop`, `research-synthesize`, `parallel-shards-merge`), YAML file path, or inline YAML",
			}),
			goal: Type.String({ description: "Goal description injected as {goal} across stages" }),
			tier: Type.Optional(StringEnum(["small", "medium", "large"] as const)),
			task_type: Type.Optional(StringEnum(["Build", "Artifact", "Message"] as const)),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const mgr = await ensureManager(ctx);
			swarmActive = true;
			const spec = await loadDagTemplate(params.template, ctx.cwd);
			if (params.tier) spec.tier = params.tier as SwarmTier;
			if (params.task_type) spec.task_type = params.task_type as TaskCategory;

			const conductor = new DagConductor(mgr);
			const result = await conductor.run({
				template: spec,
				goal: params.goal,
				signal,
				onProgress: (state) => {
					refreshUi(ctx);
					const summary = Object.values(state.stages)
						.map((s) => `${s.id}:${s.status}${s.verdict ? `(${s.verdict})` : ""}`)
						.join(" | ");
					onUpdate?.({
						content: [{ type: "text", text: `DAG ${state.templateName} [${state.status}]: ${summary}` }],
						details: { dag: state },
					});
				},
			});

			const stageLines = Object.values(result.stages).map(
				(s) =>
					`- **${s.id}** (${s.role}, iter ${s.iteration}): ${s.status}${s.verdict ? ` · verdict=\\boxed{${s.verdict}}` : ""}${s.artifactPath ? ` · artifact=${s.artifactPath}` : ""}`,
			);
			const finalArtifacts = Object.entries(result.artifacts)
				.map(([k, v]) => `### Artifact: ${k}\n${v.slice(0, 3000)}`)
				.join("\n\n");

			return {
				content: [
					{
						type: "text",
						text: `DAG \`${result.templateName}\` finished: **${result.status}**\n\n## Stages\n${stageLines.join("\n")}\n\n${finalArtifacts}`,
					},
				],
				details: { dag: result },
				isError: result.status === "failed",
			};
		},
	});

	// =========================================================================
	// Tool 3: `run_workflow` (Python dynamic workflow orchestration)
	// =========================================================================
	pi.registerTool({
		name: "run_workflow",
		label: "Run Workflow",
		description:
			"Run a Python 3.8+ dynamic workflow script that orchestrates many Pi agents with agy primitives: `await agent(prompt, schema, role, workspace, model)`, `await parallel(items, fn)`, `await pipeline(items, fn)`, `phase(name)`, `log(*args)`, `await call_tool(name, **args)`, and `await trajectory(...)`. Supports top-level await, stateful multi-turn agents, and schema-enforced `finish` results.",
		promptSnippet: "Run a Python workflow script orchestrating agents with agent(), parallel(), pipeline(), phase(), and call_tool()",
		parameters: Type.Object({
			Description: Type.String({ description: "One-line goal shown in UI" }),
			Script: Type.Optional(Type.String({ description: "Inline Python workflow script (set exactly one of Script or ScriptPath)" })),
			ScriptPath: Type.Optional(Type.String({ description: "Path to a Python workflow script file" })),
			Args: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "JSON object exposed as `args` dict in Python" })),
			Cwd: Type.Optional(Type.String({ description: "Working directory override" })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if ((params.Script && params.ScriptPath) || (!params.Script && !params.ScriptPath)) {
				throw new Error("Set exactly one of `Script` or `ScriptPath`.");
			}
			const mgr = await ensureManager(ctx);
			const runner = workflowRunner!;
			const res = await runner.runScript({
				script: params.Script,
				scriptPath: params.ScriptPath,
				args: params.Args,
				cwd: params.Cwd || ctx.cwd,
				swarmDir: mgr.swarmDir,
				ctx,
				signal,
				onUpdate: (line) => {
					onUpdate?.({
						content: [{ type: "text", text: `[workflow] ${params.Description}\n${line}` }],
						details: { description: params.Description, lastLine: line },
					});
				},
			});

			const sections: string[] = [];
			if (res.logs.length > 0) sections.push(`Logs:\n${res.logs.join("\n")}`);
			if (res.output) sections.push(`Output:\n${res.output}`);
			if (res.agents.length > 0) {
				sections.push(
					`Agents (${res.agents.length}):\n` +
						res.agents.map((a) => `- ${a.role} (${a.conversationId}): ${a.status}`).join("\n"),
				);
			}
			if (res.error) sections.push(`Error:\n${res.error}`);

			return {
				content: [{ type: "text", text: sections.join("\n\n") || "(workflow completed with no output)" }],
				details: res,
				isError: !res.ok,
			};
		},
	});

	// =========================================================================
	// Slash Command: `/swarm`
	// =========================================================================
	pi.registerCommand("swarm", {
		description: "Launch or control Pi AGY Swarm (/swarm <goal> | board | web | dag | status | tier | templates | remote | resume | stop)",
		getArgumentCompletions: (prefix: string): AutocompleteItem[] | null => {
			const subcommands = [
				{ value: "board", label: "board", description: "Open interactive TUI Swarm Board (Graph/Raw/Workers/Blackboard)" },
				{ value: "web", label: "web", description: "Start local Web Dashboard with Graph/Raw/view.html tabs" },
				{ value: "status", label: "status", description: "Show swarm roster, DAG, and blackboard status" },
				{ value: "dag ", label: "dag <template> <goal>", description: "Run a multi-stage YAML DAG template" },
				{ value: "templates", label: "templates", description: "List built-in YAML DAG templates" },
				{ value: "tier ", label: "tier <small|medium|large>", description: "Set scale tier and spawn targets" },
				{ value: "remote ", label: "remote <add|list|remove>", description: "Manage cross-machine SSH remote workers" },
				{ value: "resume", label: "resume", description: "Recover & resume latest swarm session from disk" },
				{ value: "stop", label: "stop", description: "Shut down active swarm and worker processes" },
			];
			const matches = subcommands.filter((c) => c.value.startsWith(prefix.trimStart()));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const raw = args.trim();
			const tokens = raw.split(/\s+/).filter(Boolean);
			const sub = (tokens[0] || "").toLowerCase();

			if (!raw || sub === "help") {
				ctx.ui.notify(
					"Usage: /swarm <goal> [--tier small|medium|large] [--type build|artifact|message] | board | web | dag <tpl> <goal> | templates | status | tier <t> | remote add|list|remove | resume | stop",
					"info",
				);
				return;
			}

			if (sub === "board") {
				const mgr = await ensureManager(ctx);
				swarmActive = true;
				if (ctx.mode !== "tui") {
					ctx.ui.notify(mgr.formatStatusText(), "info");
					return;
				}
				await ctx.ui.custom<void>(
					(tui, theme, keybindings, done) =>
						new SwarmBoardOverlay({
							manager: mgr,
							theme,
							keybindings,
							onClose: () => done(undefined),
							onOpenWeb: () => ensureWebServer(ctx),
							requestRender: () => tui.requestRender(),
						}),
					{
						overlay: true,
						overlayOptions: { width: "92%", anchor: "center" },
					},
				);
				return;
			}

			if (sub === "web") {
				const url = await ensureWebServer(ctx);
				swarmActive = true;
				const extra = pi.getFlag("remote-control")
					? ` (Remote Control token: ${webServer?.controlToken})`
					: "";
				ctx.ui.notify(`Swarm Web Dashboard live at ${url}${extra}`, "info");
				return;
			}

			if (sub === "status") {
				const mgr = await ensureManager(ctx);
				ctx.ui.notify(mgr.formatStatusText(), "info");
				return;
			}

			if (sub === "templates") {
				const list = await listBuiltinTemplates();
				const text = list.map((t) => `- ${t.name}: ${t.description || t.path}`).join("\n");
				ctx.ui.notify(`Built-in DAG templates:\n${text}`, "info");
				return;
			}

			if (sub === "tier") {
				const tier = tokens[1] as SwarmTier | undefined;
				if (!tier || !["small", "medium", "large"].includes(tier)) {
					ctx.ui.notify("Specify tier: /swarm tier small|medium|large", "warning");
					return;
				}
				const mgr = await ensureManager(ctx);
				mgr.applyTier(tier);
				swarmActive = true;
				refreshUi(ctx);
				ctx.ui.notify(`Swarm scale tier set to ${tier} (targetSpawns=${mgr.getSnapshot().targetSpawns}, maxConcurrency=${mgr.getSnapshot().maxConcurrency}).`, "info");
				return;
			}

			if (sub === "remote") {
				const mgr = await ensureManager(ctx);
				const op = (tokens[1] || "list").toLowerCase();
				if (op === "add" && tokens[2]) {
					const spec = mgr.registerRemote(tokens[2]);
					ctx.ui.notify(`Registered remote host "${spec.id}" (${spec.target})`, "info");
				} else if (op === "remove" && tokens[2]) {
					const ok = mgr.removeRemote(tokens[2]);
					ctx.ui.notify(ok ? `Removed remote "${tokens[2]}"` : `Remote "${tokens[2]}" not found`, ok ? "info" : "warning");
				} else {
					const list = mgr.listRemotes();
					ctx.ui.notify(
						list.length === 0
							? "No remote hosts configured."
							: list.map((r) => `${r.id}: ${r.target}${r.remoteCwd ? ` (${r.remoteCwd})` : ""}`).join("\n"),
						"info",
					);
				}
				return;
			}

			if (sub === "resume") {
				const latestDir = await SwarmStateStore.findLatestSwarmDir(ctx.cwd);
				if (!latestDir) {
					ctx.ui.notify("No previous .pi-swarm session found in this workspace.", "warning");
					return;
				}
				const swarmId = path.basename(latestDir);
				if (manager) {
					await manager.shutdown();
					manager = null;
				}
				const mgr = await ensureManager(ctx, { swarmId, restore: true });
				swarmActive = true;
				refreshUi(ctx);
				ctx.ui.notify(`Resumed swarm ${swarmId} (${Object.keys(mgr.getSnapshot().workers).length} workers recovered as stopped; @mention revives them).`, "info");
				return;
			}

			if (sub === "stop" || sub === "reset") {
				await webServer?.stop();
				webServer = null;
				await manager?.shutdown();
				manager = null;
				swarmActive = false;
				if (ctx.hasUI) {
					ctx.ui.setStatus("agy-swarm", undefined);
					if (ctx.mode === "tui") ctx.ui.setWidget("agy-swarm", undefined);
				}
				ctx.ui.notify("Swarm stopped.", "info");
				return;
			}

			if (sub === "dag") {
				const tpl = tokens[1];
				const goal = tokens.slice(2).join(" ").trim();
				if (!tpl || !goal) {
					ctx.ui.notify("Usage: /swarm dag <template-name|path> <goal>", "warning");
					return;
				}
				await ensureManager(ctx, { goal });
				swarmActive = true;
				refreshUi(ctx);
				pi.sendUserMessage(
					`Execute the YAML DAG template \`${tpl}\` using \`swarm_run_dag\` for this goal:\n\n${goal}\n\nMonitor progress and summarize the final verified deliverables once the DAG completes.`,
				);
				return;
			}

			// Default: `/swarm [--tier small|medium|large] [--type build|artifact|message] <goal>`
			let tier: SwarmTier = "medium";
			let taskType: TaskCategory | undefined;
			const goalParts: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				if (tokens[i] === "--tier" && tokens[i + 1]) {
					const val = tokens[++i].toLowerCase();
					if (val === "small" || val === "medium" || val === "large") tier = val;
				} else if (tokens[i] === "--type" && tokens[i + 1]) {
					const val = tokens[++i].toLowerCase();
					if (val === "build") taskType = "Build";
					else if (val === "artifact") taskType = "Artifact";
					else if (val === "message") taskType = "Message";
				} else {
					goalParts.push(tokens[i]);
				}
			}
			const goal = goalParts.join(" ").trim();
			const mgr = await ensureManager(ctx, { goal, tier, taskType });
			mgr.setGoal(goal, taskType);
			mgr.applyTier(tier);
			swarmActive = true;
			const webUrl = await ensureWebServer(ctx).catch(() => undefined);
			refreshUi(ctx);

			const cls = classifyTask(goal, taskType);
			const tierCfg = getTierConfig(tier);
			ctx.ui.notify(
				`Swarm activated [${cls.category} · ${tier}]${webUrl ? ` · Web UI: ${webUrl}` : ""}`,
				"info",
			);

			pi.sendUserMessage(
				[
					`# /swarm Mission Activated`,
					`**Goal:** ${goal}`,
					`**Classification:** ${cls.category} (default workspace: \`${cls.defaultWorkspace}\`)`,
					`**Delivery Contract:** ${cls.deliveryContract}`,
					`**Scale Directive:** ${tierCfg.promptDirective}`,
					`**Suggested Roles:** ${cls.suggestedRoles.join(", ")}`,
					`**Blackboard:** \`${mgr.blackboard.filePath}\``,
					webUrl ? `**Live Dashboard:** ${webUrl} (custom overview: \`${path.join(mgr.swarmDir, "view.html")}\`)` : "",
					"",
					"Begin by setting a concise title with `swarm{action:'title'}` and orchestrating workers with `swarm{action:'add'}` or `swarm_run_dag`. Coordinate via `@mentions`, enforce independent verification (`\\boxed{Correct}`), and merge branches before killing workers.",
				]
					.filter(Boolean)
					.join("\n"),
			);
		},
	});

	// =========================================================================
	// Shortcut: Ctrl+Shift+S opens the live Swarm Board Overlay
	// =========================================================================
	pi.registerShortcut("ctrl+shift+s", {
		description: "Open Pi AGY Swarm Board Overlay (Graph / Raw / Workers / Blackboard)",
		handler: async (ctx) => {
			const mgr = await ensureManager(ctx);
			swarmActive = true;
			if (ctx.mode !== "tui") return;
			await ctx.ui.custom<void>(
				(tui, theme, keybindings, done) =>
					new SwarmBoardOverlay({
						manager: mgr,
						theme,
						keybindings,
						onClose: () => done(undefined),
						onOpenWeb: () => ensureWebServer(ctx),
						requestRender: () => tui.requestRender(),
					}),
				{
					overlay: true,
					overlayOptions: { width: "92%", anchor: "center" },
				},
			);
		},
	});
}
