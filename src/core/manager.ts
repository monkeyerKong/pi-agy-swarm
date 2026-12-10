import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildWorkerSystemPrompt, getRolePreset } from "../roles/presets.ts";
import type {
	AddWorkerOptions,
	BackfillTask,
	BoardMessage,
	DagRunState,
	RemoteHostSpec,
	SwarmEvent,
	SwarmStateSnapshot,
	SwarmTier,
	TaskCategory,
	WorkerRecord,
	WorkerRole,
	WorkspaceMode,
} from "../types.ts";
import { expandShardedNames, validateWorkerName } from "../utils/names.ts";
import { extractBoxedVerdict } from "../utils/verdict.ts";
import { BlackboardManager } from "./blackboard.ts";
import { MessageBoard } from "./board.ts";
import { BridgeServer } from "./bridge-server.ts";
import { classifyTask, getTierConfig } from "./classifier.ts";
import { PiRpcTransport, parseRemoteSpec } from "./rpc-transport.ts";
import { SwarmStateStore } from "./store.ts";
import { cleanupWorkspace, getWorktreeStatus, mergeWorkerWorkspace, prepareWorkspace } from "./worktree.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKER_BRIDGE_EXT_PATH = path.join(PACKAGE_ROOT, "extensions", "worker-bridge.ts");

export interface AvailableModelDescriptor {
	provider: string;
	id: string;
	name?: string;
	reasoning?: boolean;
	recommended?: boolean;
}

export interface SwarmHostHooks {
	getDefaultModel: () => string | undefined;
	getAvailableModels: (all: boolean) => AvailableModelDescriptor[];
	setCoordinatorModel?: (provider: string, modelId: string) => Promise<boolean>;
	getCoordinatorSessionFile?: () => string | undefined;
	notifyCoordinator?: (message: string, details?: Record<string, unknown>, triggerTurn?: boolean) => void;
	recordUsage?: (workerName: string, model: string, usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
	}) => void;
}

interface LiveWorkerRuntime {
	transport: PiRpcTransport;
	activeTurnPromise?: Promise<void>;
	postedOnBoardInCurrentTurn: boolean;
	lastToolName?: string;
	lastDeltaPreview?: string;
	intentionalStop: boolean;
}

export class SwarmManager {
	readonly swarmId: string;
	readonly rootCwd: string;
	readonly swarmDir: string;
	readonly sessionsDir: string;
	readonly promptsDir: string;
	readonly artifactsDir: string;

	readonly board: MessageBoard;
	readonly blackboard: BlackboardManager;
	readonly store: SwarmStateStore;
	readonly bridge: BridgeServer;

	private title: string;
	private goal?: string;
	private tier: SwarmTier = "small";
	private taskType?: TaskCategory;
	private targetSpawns = 4;
	private totalSpawned = 0;
	private maxConcurrency = 4;
	private createdAt = Date.now();
	private updatedAt = Date.now();
	private viewHtmlPath?: string;

	private workers = new Map<string, WorkerRecord>();
	private runtimes = new Map<string, LiveWorkerRuntime>();
	private remotes = new Map<string, RemoteHostSpec>();
	private backfillQueue: BackfillTask[] = [];
	private dagState?: DagRunState;

	private eventListeners = new Set<(event: SwarmEvent) => void>();
	private workerWaiters = new Map<string, Array<{ resolve: (rec: WorkerRecord) => void; reject: (err: Error) => void }>>();
	private monitorTimer: ReturnType<typeof setInterval> | null = null;
	private hooks: SwarmHostHooks;
	private initialized = false;

	constructor(params: {
		rootCwd: string;
		swarmId?: string;
		title?: string;
		hooks: SwarmHostHooks;
	}) {
		this.rootCwd = params.rootCwd;
		this.swarmId = params.swarmId || `sw-${crypto.randomBytes(3).toString("hex")}`;
		this.title = params.title || `Swarm ${this.swarmId}`;
		this.swarmDir = path.join(this.rootCwd, ".pi-swarm", this.swarmId);
		this.sessionsDir = path.join(this.swarmDir, "sessions");
		this.promptsDir = path.join(this.swarmDir, "prompts");
		this.artifactsDir = path.join(this.swarmDir, "artifacts");

		this.board = new MessageBoard(this.swarmDir);
		this.blackboard = new BlackboardManager(this.rootCwd, this.swarmId);
		this.store = new SwarmStateStore(this.swarmDir);
		this.bridge = new BridgeServer();
		this.hooks = params.hooks;
	}

	onEvent(listener: (event: SwarmEvent) => void): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	private emit(type: SwarmEvent["type"], payload: Record<string, unknown>): void {
		this.updatedAt = Date.now();
		const ev: SwarmEvent = { type, timestamp: this.updatedAt, payload };
		for (const listener of this.eventListeners) {
			try {
				listener(ev);
			} catch {
				// ignore UI listener errors
			}
		}
	}

	async init(options?: { goal?: string; tier?: SwarmTier; taskType?: TaskCategory; restore?: boolean }): Promise<void> {
		if (this.initialized) return;

		await fs.mkdir(this.swarmDir, { recursive: true });
		await fs.mkdir(this.sessionsDir, { recursive: true });
		await fs.mkdir(this.promptsDir, { recursive: true });
		await fs.mkdir(this.artifactsDir, { recursive: true });

		await this.board.init();

		if (options?.restore) {
			const saved = await this.store.load();
			if (saved) {
				this.title = saved.title;
				this.goal = saved.goal;
				this.tier = saved.tier ?? "small";
				this.taskType = saved.taskType;
				this.targetSpawns = saved.targetSpawns;
				this.totalSpawned = saved.totalSpawned;
				this.maxConcurrency = saved.maxConcurrency;
				this.createdAt = saved.createdAt;
				this.viewHtmlPath = saved.viewHtmlPath;
				this.dagState = saved.dag;
				this.blackboard.setOwner(saved.blackboardOwner || "coordinator");
				for (const [k, r] of Object.entries(saved.remotes ?? {})) {
					this.remotes.set(k, r);
				}
				for (const [name, rec] of Object.entries(saved.workers ?? {})) {
					// Processes from previous run are not loaded; mark live states as stopped so mentions revive them
					const restoredState = rec.state === "killed" ? "killed" : "stopped";
					this.workers.set(name, { ...rec, state: restoredState });
				}
			}
		}

		if (options?.goal) {
			this.goal = options.goal;
			const cls = classifyTask(options.goal, options.taskType);
			this.taskType = cls.category;
		} else if (options?.taskType) {
			this.taskType = options.taskType;
		}

		if (options?.tier) {
			this.applyTier(options.tier);
		}

		await this.blackboard.init(this.title, this.goal);

		// Create default view.html path check
		const candidateView = path.join(this.swarmDir, "view.html");
		try {
			await fs.access(candidateView);
			this.viewHtmlPath = candidateView;
		} catch {
			// not created yet
		}

		this.registerBridgeRoutes();
		await this.bridge.start();

		// Subscribe to board posts to perform reactive @mention wakeups
		this.board.onMessage((msg) => {
			this.emit("board_post", { message: msg });
			void this.handleBoardPostMentions(msg);
		});

		this.initialized = true;
		await this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
	}

	private registerBridgeRoutes(): void {
		this.bridge.register("/swarm/post", async (body) => {
			const from = String(body.from || "unknown");
			const role = (body.role as WorkerRole) || this.workers.get(from)?.role || "worker";
			const content = String(body.content || "");
			const channel = typeof body.channel === "string" ? body.channel : "general";
			const rt = this.runtimes.get(from);
			if (rt) rt.postedOnBoardInCurrentTurn = true;
			const msg = await this.board.post({ from, role, content, channel });
			return { data: { seq: msg.seq, id: msg.id, mentions: msg.mentions } };
		});

		this.bridge.register("/swarm/read_board", async (body) => {
			const channel = typeof body.channel === "string" ? body.channel : undefined;
			const limit = typeof body.limit === "number" ? body.limit : 25;
			return {
				data: {
					messages: this.board.list({ channel, limit }),
					formatted: this.board.formatRecent(limit, channel),
				},
			};
		});

		this.bridge.register("/swarm/blackboard", async (body) => {
			const action = String(body.action || "read");
			const actor = String(body.actor || "unknown");
			const role = (body.role as WorkerRole) || this.workers.get(actor)?.role;

			if (action === "read") {
				const content = await this.blackboard.read();
				return {
					data: {
						path: this.blackboard.filePath,
						owner: this.blackboard.currentOwner,
						version: this.blackboard.currentVersion,
						content,
					},
				};
			}

			const content = String(body.content ?? "");
			const mode = action === "append" ? "append" : "replace";
			const res = await this.blackboard.write({ actor, role, content, mode });
			if (!res.ok) {
				return { status: 403, data: { error: res.error, owner: this.blackboard.currentOwner } };
			}
			this.emit("blackboard_updated", {
				actor,
				version: res.version,
				path: this.blackboard.filePath,
			});
			await this.persist();
			return { data: { message: `Blackboard updated (v${res.version}) by @${actor}.`, version: res.version } };
		});

		this.bridge.register("/swarm/status", async () => {
			return {
				data: {
					snapshot: this.getSnapshot(),
					formatted: this.formatStatusText(),
				},
			};
		});

		this.bridge.register("/swarm/add", async (body) => {
			const owner = String(body.owner || "coordinator");
			const created = await this.addWorkers({
				name: String(body.name || ""),
				brief: String(body.brief || ""),
				role: (body.role as WorkerRole) || "worker",
				owner,
				model: typeof body.model === "string" ? body.model : undefined,
				workspace: (body.workspace as WorkspaceMode) || "inherit",
				fork: typeof body.fork === "string" ? body.fork : undefined,
			});
			return {
				data: {
					workers: created.map((w) => w.name),
					message: `Spawned helper(s): ${created.map((w) => `@${w.name}`).join(", ")} (owner: @${owner})`,
				},
			};
		});
	}

	applyTier(tier: SwarmTier, overrides?: { targetSpawns?: number; maxConcurrency?: number }): void {
		const cfg = getTierConfig(tier, overrides);
		this.tier = cfg.tier;
		this.targetSpawns = cfg.targetSpawns;
		this.maxConcurrency = cfg.maxConcurrency;
		if (cfg.requireMonitor) {
			this.startMonitorLoop(45_000);
		}
		void this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
	}

	setTitle(title: string): void {
		this.title = title.trim() || this.title;
		void this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
	}

	setGoal(goal: string, taskType?: TaskCategory): void {
		this.goal = goal;
		const cls = classifyTask(goal, taskType);
		this.taskType = cls.category;
		void this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
	}

	setDagState(dag: DagRunState | undefined): void {
		this.dagState = dag;
		void this.persist();
		this.emit("dag_update", { dag });
	}

	setViewHtmlPath(filePath: string): void {
		this.viewHtmlPath = filePath;
		void this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
	}

	registerRemote(specOrRaw: string | RemoteHostSpec): RemoteHostSpec {
		const spec = typeof specOrRaw === "string" ? parseRemoteSpec(specOrRaw) : specOrRaw;
		this.remotes.set(spec.id, spec);
		void this.persist();
		this.emit("state_change", { snapshot: this.getSnapshot() });
		return spec;
	}

	removeRemote(id: string): boolean {
		const ok = this.remotes.delete(id);
		if (ok) {
			void this.persist();
			this.emit("state_change", { snapshot: this.getSnapshot() });
		}
		return ok;
	}

	listRemotes(): RemoteHostSpec[] {
		return Array.from(this.remotes.values());
	}

	getWorker(name: string): WorkerRecord | undefined {
		return this.workers.get(name);
	}

	listWorkers(): WorkerRecord[] {
		return Array.from(this.workers.values());
	}

	getWorkingCount(): number {
		let count = 0;
		for (const w of this.workers.values()) {
			if (w.state === "working") count++;
		}
		return count;
	}

	getSnapshot(): SwarmStateSnapshot {
		const workersObj: Record<string, WorkerRecord> = {};
		for (const [k, v] of this.workers) {
			workersObj[k] = { ...v, usage: { ...v.usage } };
		}
		const remotesObj: Record<string, RemoteHostSpec> = {};
		for (const [k, v] of this.remotes) {
			remotesObj[k] = { ...v };
		}
		return {
			swarmId: this.swarmId,
			title: this.title,
			goal: this.goal,
			tier: this.tier,
			taskType: this.taskType,
			targetSpawns: this.targetSpawns,
			totalSpawned: this.totalSpawned,
			maxConcurrency: this.maxConcurrency,
			createdAt: this.createdAt,
			updatedAt: this.updatedAt,
			rootCwd: this.rootCwd,
			swarmDir: this.swarmDir,
			blackboardPath: this.blackboard.filePath,
			blackboardOwner: this.blackboard.currentOwner,
			viewHtmlPath: this.viewHtmlPath,
			workers: workersObj,
			boardCount: this.board.count,
			dag: this.dagState,
			remotes: remotesObj,
			backfillQueueSize: this.backfillQueue.length,
		};
	}

	async persist(): Promise<void> {
		await this.store.save(this.getSnapshot());
	}

	/**
	 * Resolve a model string (`provider/id`, bare `id`, or display name) against available models.
	 */
	resolveModel(input?: string): { provider?: string; id: string; display: string } | null {
		const raw = input?.trim();
		if (!raw) {
			const def = this.hooks.getDefaultModel();
			if (!def) return null;
			const slash = def.indexOf("/");
			if (slash > 0) {
				return { provider: def.slice(0, slash), id: def.slice(slash + 1), display: def };
			}
			return { id: def, display: def };
		}

		const all = this.hooks.getAvailableModels(true);
		const lower = raw.toLowerCase();

		// Exact provider/id match
		for (const m of all) {
			if (`${m.provider}/${m.id}`.toLowerCase() === lower) {
				return { provider: m.provider, id: m.id, display: `${m.provider}/${m.id}` };
			}
		}
		// Exact id or display name match
		for (const m of all) {
			if (m.id.toLowerCase() === lower || (m.name && m.name.toLowerCase() === lower)) {
				return { provider: m.provider, id: m.id, display: `${m.provider}/${m.id}` };
			}
		}
		// Fuzzy substring match
		for (const m of all) {
			if (m.id.toLowerCase().includes(lower) || (m.name && m.name.toLowerCase().includes(lower))) {
				return { provider: m.provider, id: m.id, display: `${m.provider}/${m.id}` };
			}
		}

		// Allow explicit provider/id passthrough even if not in catalog
		const slash = raw.indexOf("/");
		if (slash > 0) {
			return { provider: raw.slice(0, slash), id: raw.slice(slash + 1), display: raw };
		}
		return { id: raw, display: raw };
	}

	listModels(all = false): AvailableModelDescriptor[] {
		return this.hooks.getAvailableModels(all);
	}

	/**
	 * Spawn one worker, `n` homogeneous copies (`<name>-1..n`), or sharded tasks (`<name>-1..tasks.length`).
	 * Mirrors agy's `swarm{action:"add"}` semantics completely.
	 */
	async addWorkers(options: AddWorkerOptions): Promise<WorkerRecord[]> {
		if (!this.initialized) {
			await this.init();
		}

		const owner = options.owner || "coordinator";
		const role: WorkerRole = options.role || "worker";
		const workspaceMode: WorkspaceMode = options.workspace || "inherit";

		// Determine sharding count & per-worker slices
		const slices: Array<{ sliceTarget?: string }> =
			options.tasks && options.tasks.length > 0
				? options.tasks.map((t) => ({ sliceTarget: t }))
				: Array.from({ length: Math.max(1, options.n ?? 1) }, () => ({}));

		const expanded = expandShardedNames(options.name.trim(), slices.length);
		if (expanded.error) {
			throw new Error(expanded.error);
		}

		for (const workerName of expanded.names) {
			const existing = this.workers.get(workerName);
			if (existing && existing.state !== "killed") {
				throw new Error(
					`Worker "${workerName}" already exists (state=${existing.state}). Choose another name or message @${workerName}.`,
				);
			}
		}

		const created: WorkerRecord[] = [];
		for (let i = 0; i < expanded.names.length; i++) {
			const workerName = expanded.names[i];
			const sliceTarget = slices[i].sliceTarget;
			const fullBrief = sliceTarget
				? `${options.brief.trim()}\n\n### Assigned Slice Target\n${sliceTarget}`
				: options.brief.trim();

			const rec = await this.spawnSingleWorker({
				workerName,
				role,
				owner,
				brief: fullBrief,
				workspaceMode,
				model: options.model,
				fork: options.fork,
				remote: options.remote,
				tools: options.tools,
				stageId: options.stageId,
				iteration: options.iteration,
				channel: options.channel,
			});
			created.push(rec);
		}

		return created;
	}

	/**
	 * Queue backfill tasks so when active workers finish, new workers are automatically
	 * spun up until `targetSpawns` / queue is satisfied.
	 */
	enqueueBackfill(tasks: BackfillTask[]): number {
		this.backfillQueue.push(...tasks);
		void this.drainBackfillQueue();
		return this.backfillQueue.length;
	}

	async drainBackfillQueue(): Promise<void> {
		while (this.backfillQueue.length > 0 && this.getWorkingCount() < this.maxConcurrency) {
			const next = this.backfillQueue.shift();
			if (!next) break;
			const suffix = this.totalSpawned + 1;
			const base = next.namePrefix.slice(0, 18);
			const candidateName = this.workers.has(base) ? `${base}-${suffix}`.slice(0, 24) : base;
			try {
				await this.addWorkers({
					name: candidateName,
					brief: next.brief,
					role: next.role,
					owner: next.owner,
					workspace: next.workspace,
					model: next.model,
					remote: next.remote,
					tools: next.tools,
				});
			} catch (err) {
				await this.board.post({
					from: "coordinator",
					role: "system",
					content: `Backfill spawn failed for ${candidateName}: ${err instanceof Error ? err.message : String(err)}`,
				});
			}
		}
	}

	private async spawnSingleWorker(params: {
		workerName: string;
		role: WorkerRole;
		owner: string;
		brief: string;
		workspaceMode: WorkspaceMode;
		model?: string;
		fork?: string;
		remote?: string;
		tools?: string[];
		stageId?: string;
		iteration?: number;
		channel?: string;
	}): Promise<WorkerRecord> {
		const { workerName, role, owner, brief, workspaceMode } = params;

		// Validate remote if specified
		let remoteSpec: RemoteHostSpec | undefined;
		if (params.remote) {
			remoteSpec = this.remotes.get(params.remote);
			if (!remoteSpec) {
				// Allow inline ssh:// or user@host spec
				if (params.remote.includes("@") || params.remote.startsWith("ssh://")) {
					remoteSpec = this.registerRemote(params.remote);
				} else {
					throw new Error(
						`Unknown remote host "${params.remote}". Register it with /swarm remote add <id>=<ssh://user@host/path> or --remote-agent.`,
					);
				}
			}
		}

		// Resolve parent cwd for helpers (helpers inherit owner's cwd unless overridden)
		const ownerWorker = owner !== "coordinator" ? this.workers.get(owner) : undefined;
		const baseCwd = ownerWorker?.cwd ?? this.rootCwd;

		// Prepare workspace (local only; remote workers use remoteCwd)
		const prepared = remoteSpec
			? { cwd: remoteSpec.remoteCwd || "~", isGitWorktree: false }
			: await prepareWorkspace({
					rootCwd: baseCwd,
					swarmDir: this.swarmDir,
					swarmId: this.swarmId,
					workerName,
					mode: workspaceMode,
				});

		// Handle conversation fork (`fork: "<member>" | "coordinator"`)
		const sessionFile = path.join(this.sessionsDir, `${workerName}.jsonl`);
		let forkedFrom: string | undefined;
		if (params.fork) {
			let sourceSession: string | undefined;
			if (params.fork === "coordinator") {
				sourceSession = this.hooks.getCoordinatorSessionFile?.();
			} else {
				const targetWorker = this.workers.get(params.fork);
				if (!targetWorker) {
					throw new Error(`Cannot fork from unknown member "${params.fork}".`);
				}
				sourceSession = targetWorker.sessionFile;
			}
			if (sourceSession) {
				try {
					await fs.copyFile(sourceSession, sessionFile);
					forkedFrom = params.fork;
				} catch {
					// If source session file doesn't exist yet, start clean with note
				}
			}
		}

		const resolvedModel = this.resolveModel(params.model);
		const preset = getRolePreset(role);
		const tools = params.tools && params.tools.length > 0 ? params.tools : preset.defaultTools;

		// Transfer exclusive blackboard ownership when an `updater` is spawned
		if (role === "updater") {
			this.blackboard.setOwner(workerName);
		}

		const now = Date.now();
		const record: WorkerRecord = {
			name: workerName,
			role,
			owner,
			state: "working",
			model: resolvedModel?.display || "default",
			workspaceMode,
			cwd: prepared.cwd,
			worktreePath: prepared.worktreePath,
			branchName: prepared.branchName,
			sessionFile: remoteSpec ? undefined : sessionFile,
			forkedFrom,
			remoteId: remoteSpec?.id,
			brief,
			tools,
			createdAt: now,
			updatedAt: now,
			lastActivityAt: now,
			restartCount: 0,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0, contextTokens: 0 },
			stageId: params.stageId,
			iteration: params.iteration,
		};

		this.workers.set(workerName, record);
		this.totalSpawned += 1;
		await this.persist();
		this.emit("worker_added", { worker: record });

		// Post public brief on the shared board (per agy spec: briefs are public @mentions)
		await this.board.post({
			from: owner,
			role: owner === "coordinator" ? "coordinator" : (ownerWorker?.role ?? "worker"),
			channel: params.channel || "general",
			stageId: params.stageId,
			content: `@${workerName} [role:${role}, workspace:${workspaceMode}${remoteSpec ? `, remote:${remoteSpec.id}` : ""}${forkedFrom ? `, forked:${forkedFrom}` : ""}]\n\n${brief}`,
		});

		// Start RPC process and kick off initial turn
		await this.launchWorkerProcess(record, resolvedModel, remoteSpec);
		const initialPrompt = [
			`You have been assigned to swarm "${this.title}" as @${workerName} (role: ${role}, owner: @${owner}).`,
			`Your workspace is \`${record.cwd}\` (mode: ${workspaceMode}).`,
			`Blackboard path: \`${this.blackboard.filePath}\` (exclusive writer: @${this.blackboard.currentOwner}).`,
			forkedFrom ? `Note: Your conversation history was forked from @${forkedFrom}.` : "",
			"",
			"## Assignment Brief",
			brief,
			"",
			"When finished (or if blocked), summarize your concrete results and @mention @" + owner + ".",
		]
			.filter(Boolean)
			.join("\n");

		this.dispatchWorkerTurn(record.name, initialPrompt);

		return record;
	}

	private async launchWorkerProcess(
		record: WorkerRecord,
		resolvedModel: { provider?: string; id: string; display: string } | null,
		remoteSpec?: RemoteHostSpec,
	): Promise<PiRpcTransport> {
		const systemPromptText = buildWorkerSystemPrompt({
			workerName: record.name,
			role: record.role,
			owner: record.owner,
			swarmId: this.swarmId,
			swarmTitle: this.title,
			blackboardPath: this.blackboard.filePath,
			workspaceMode: record.workspaceMode,
			cwd: record.cwd,
			hasBridge: !remoteSpec || this.bridge.port > 0,
		});

		const promptFile = path.join(this.promptsDir, `${record.name}.md`);
		await fs.writeFile(promptFile, systemPromptText, "utf8");

		const cliArgs: string[] = [];
		if (remoteSpec) {
			cliArgs.push("--no-session", "--append-system-prompt", systemPromptText);
		} else {
			cliArgs.push(
				"--session",
				record.sessionFile!,
				"--append-system-prompt",
				promptFile,
				"-ne",
				"-e",
				WORKER_BRIDGE_EXT_PATH,
				"--no-approve",
			);
		}

		if (record.tools && record.tools.length > 0) {
			const workerTools = remoteSpec
				? record.tools
				: Array.from(
						new Set([
							...record.tools,
							"swarm_post",
							"swarm_read_board",
							"swarm_blackboard",
							"swarm_status",
							"swarm_add",
						]),
					);
			cliArgs.push("--tools", workerTools.join(","));
		}

		const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || "";
		const mergedNoProxy = Array.from(
			new Set([...existingNoProxy.split(",").map((s) => s.trim()).filter(Boolean), "127.0.0.1", "localhost"]),
		).join(",");

		const env: Record<string, string> = {
			PI_SWARM_ID: this.swarmId,
			PI_SWARM_WORKER_NAME: record.name,
			PI_SWARM_WORKER_ROLE: record.role,
			PI_SWARM_WORKER_OWNER: record.owner,
			PI_SWARM_BRIDGE_URL: this.bridge.url,
			PI_SWARM_BRIDGE_TOKEN: this.bridge.token,
			NO_PROXY: mergedNoProxy,
			no_proxy: mergedNoProxy,
		};

		const transport = new PiRpcTransport({
			cwd: record.cwd,
			env,
			provider: resolvedModel?.provider,
			model: resolvedModel?.id,
			args: cliArgs,
			remote: remoteSpec,
			bridgePort: remoteSpec ? this.bridge.port : undefined,
		});

		const runtime: LiveWorkerRuntime = {
			transport,
			postedOnBoardInCurrentTurn: false,
			intentionalStop: false,
		};
		this.runtimes.set(record.name, runtime);

		transport.onEvent((event) => {
			const ev = event as unknown as Record<string, unknown>;
			record.lastActivityAt = Date.now();
			if (ev.type === "message_update") {
				const sub = ev.assistantMessageEvent as Record<string, unknown> | undefined;
				if (sub?.type === "text_delta" && typeof sub.delta === "string") {
					runtime.lastDeltaPreview = ((runtime.lastDeltaPreview ?? "") + sub.delta).slice(-240);
					this.emit("worker_delta", { worker: record.name, delta: sub.delta });
				}
			} else if (ev.type === "tool_execution_start") {
				runtime.lastToolName = String(ev.toolName ?? "");
				this.emit("worker_tool", {
					worker: record.name,
					toolName: runtime.lastToolName,
					phase: "start",
				});
			} else if (ev.type === "tool_execution_end") {
				this.emit("worker_tool", {
					worker: record.name,
					toolName: String(ev.toolName ?? runtime.lastToolName ?? ""),
					phase: "end",
					isError: Boolean(ev.isError),
				});
			}
		});

		transport.onExit(({ code, signal, stderr }) => {
			if (runtime.intentionalStop || record.state === "killed") return;
			record.lastError = `Process exited (code=${code}, signal=${signal})${stderr ? `: ${stderr.slice(-200)}` : ""}`;
			record.state = "stopped";
			record.updatedAt = Date.now();
			this.runtimes.delete(record.name);
			void this.persist();
			this.emit("worker_state", { worker: record.name, state: "stopped", error: record.lastError });
		});

		await transport.start();
		await transport.setAutoRetry(true).catch(() => {});
		await transport.setAutoCompaction(true).catch(() => {});
		await transport.setSessionName(`swarm:${this.swarmId}:${record.name}`).catch(() => {});

		try {
			const state = await transport.getState();
			const m = state.model as { provider?: string; id?: string } | undefined;
			if (m?.id) {
				record.model = m.provider ? `${m.provider}/${m.id}` : m.id;
			}
		} catch {
			// ignore
		}

		return transport;
	}

	private dispatchWorkerTurn(workerName: string, promptText: string): void {
		const record = this.workers.get(workerName);
		const runtime = this.runtimes.get(workerName);
		if (!record || !runtime || record.state === "killed") return;

		record.state = "working";
		record.updatedAt = Date.now();
		record.lastActivityAt = Date.now();
		runtime.postedOnBoardInCurrentTurn = false;
		runtime.lastDeltaPreview = "";
		void this.persist();
		this.emit("worker_state", { worker: workerName, state: "working" });

		const run = (async () => {
			try {
				const result = await runtime.transport.promptAndWaitWithRetry(promptText, {
					maxRetries: 3,
					baseBackoffMs: 2000,
					onRetry: (attempt, delayMs, reason) => {
						void this.board.post({
							from: workerName,
							role: "system",
							content: `Rate-limit/transient error on @${workerName} (attempt ${attempt}, backoff ${delayMs}ms): ${reason.slice(0, 160)}`,
						});
					},
				});

				// Accumulate usage
				record.usage.input += result.usage.input;
				record.usage.output += result.usage.output;
				record.usage.cacheRead += result.usage.cacheRead;
				record.usage.cacheWrite += result.usage.cacheWrite;
				record.usage.cost += result.usage.cost;
				record.usage.turns += result.usage.turns;
				this.hooks.recordUsage?.(workerName, record.model, result.usage);

				const finalText = result.text.trim();
				record.lastSummary = finalText.slice(0, 4000);
				record.lastVerdict = extractBoxedVerdict(finalText);
				record.lastError = result.stopReason === "error" ? result.errorMessage : undefined;

				if (record.state !== "killed") {
					record.state = "waiting";
					record.updatedAt = Date.now();
					record.lastActivityAt = Date.now();
				}

				await this.persist();
				this.emit("worker_state", {
					worker: workerName,
					state: record.state,
					verdict: record.lastVerdict,
					error: record.lastError,
				});

				// Auto-post final assistant output to the board if worker didn't call swarm_post
				if (!runtime.postedOnBoardInCurrentTurn && finalText) {
					const mentionOwner = finalText.includes(`@${record.owner}`) ? "" : `@${record.owner} `;
					await this.board.post({
						from: workerName,
						role: record.role,
						stageId: record.stageId,
						content: `${mentionOwner}${finalText}`,
					});
				} else if (result.stopReason === "error" && result.errorMessage) {
					await this.board.post({
						from: workerName,
						role: "system",
						content: `@${record.owner} Worker @${workerName} encountered an error: ${result.errorMessage}`,
					});
				}

				this.resolveWaiters(workerName, record);
				void this.drainBackfillQueue();
			} catch (err) {
				const errMsg = err instanceof Error ? err.message : String(err);
				if (record.state === "killed") {
					this.rejectWaiters(workerName, new Error(`Worker @${workerName} was killed`));
					return;
				}

				// Automatic crash recovery: restart from persisted session up to 2 times
				if (record.restartCount < 2 && !record.remoteId) {
					record.restartCount += 1;
					record.lastError = errMsg;
					await this.board.post({
						from: "coordinator",
						role: "system",
						content: `Crash recovery: restarting @${workerName} (attempt ${record.restartCount}/2) from persisted session after error: ${errMsg.slice(0, 200)}`,
					});
					await new Promise((r) => setTimeout(r, 1500 * record.restartCount));
					try {
						const resolvedModel = this.resolveModel(record.model === "default" ? undefined : record.model);
						await this.launchWorkerProcess(record, resolvedModel);
						this.dispatchWorkerTurn(
							workerName,
							"Your previous process crashed and was automatically recovered with your session history intact. Please finish your assignment and report to @" +
								record.owner +
								".",
						);
						return;
					} catch (restartErr) {
						record.lastError = `Crash recovery failed: ${restartErr instanceof Error ? restartErr.message : String(restartErr)}`;
					}
				}

				record.state = "stopped";
				record.lastError = errMsg;
				record.updatedAt = Date.now();
				await this.persist();
				this.emit("worker_state", { worker: workerName, state: "stopped", error: errMsg });
				await this.board.post({
					from: workerName,
					role: "system",
					content: `@${record.owner} Worker @${workerName} stopped due to error: ${errMsg}`,
				});
				this.rejectWaiters(workerName, new Error(errMsg));
				void this.drainBackfillQueue();
			}
		})();

		runtime.activeTurnPromise = run;
	}

	private resolveWaiters(workerName: string, record: WorkerRecord): void {
		const list = this.workerWaiters.get(workerName);
		if (!list || list.length === 0) return;
		this.workerWaiters.delete(workerName);
		for (const w of list) {
			w.resolve({ ...record });
		}
	}

	private rejectWaiters(workerName: string, err: Error): void {
		const list = this.workerWaiters.get(workerName);
		if (!list || list.length === 0) return;
		this.workerWaiters.delete(workerName);
		for (const w of list) {
			w.reject(err);
		}
	}

	/**
	 * Wait until a worker finishes its current turn and enters `waiting` (or throws on stop/kill/timeout).
	 */
	async waitForWorker(workerName: string, timeoutMs = 10 * 60 * 1000): Promise<WorkerRecord> {
		const rec = this.workers.get(workerName);
		if (!rec) throw new Error(`Unknown worker: ${workerName}`);
		if (rec.state === "waiting") return { ...rec };
		if (rec.state === "killed") throw new Error(`Worker @${workerName} was killed`);
		if (rec.state === "stopped") throw new Error(`Worker @${workerName} stopped: ${rec.lastError || "unknown error"}`);

		return new Promise<WorkerRecord>((resolve, reject) => {
			const timer = setTimeout(() => {
				const arr = this.workerWaiters.get(workerName);
				if (arr) {
					this.workerWaiters.set(
						workerName,
						arr.filter((item) => item.resolve !== wrappedResolve),
					);
				}
				reject(new Error(`Timed out waiting for worker @${workerName} after ${timeoutMs}ms`));
			}, timeoutMs);

			const wrappedResolve = (r: WorkerRecord) => {
				clearTimeout(timer);
				resolve(r);
			};
			const wrappedReject = (e: Error) => {
				clearTimeout(timer);
				reject(e);
			};

			const arr = this.workerWaiters.get(workerName) ?? [];
			arr.push({ resolve: wrappedResolve, reject: wrappedReject });
			this.workerWaiters.set(workerName, arr);
		});
	}

	/**
	 * Reactive board @mention router:
	 * - Wakes up `waiting` workers or revives `stopped` workers when mentioned
	 * - Queues followUp on `working` workers if directly mentioned by another member
	 * - Notifies coordinator via Pi `sendMessage(..., { triggerTurn: true })` when `@coordinator` is mentioned
	 */
	private async handleBoardPostMentions(msg: BoardMessage): Promise<void> {
		if (msg.mentions.length === 0) return;

		const targets = new Set<string>();
		for (const m of msg.mentions) {
			if (m === "all") {
				for (const w of this.workers.values()) {
					if (w.name !== msg.from && w.state !== "killed") {
						targets.add(w.name);
					}
				}
			} else if (m === "coordinator") {
				if (msg.from !== "coordinator" && msg.role !== "system") {
					this.hooks.notifyCoordinator?.(
						`[Swarm Board #${msg.seq}] @${msg.from} (${msg.role}) mentioned @coordinator:\n\n${msg.content}`,
						{ swarmId: this.swarmId, boardMessage: msg },
						true,
					);
				}
			} else if (m !== msg.from) {
				targets.add(m);
			}
		}

		for (const targetName of targets) {
			const worker = this.workers.get(targetName);
			if (!worker || worker.state === "killed") continue;
			// Avoid waking a worker for its own initial brief post (spawnSingleWorker already dispatches it)
			if (msg.from === worker.owner && msg.content.startsWith(`@${worker.name} [role:`)) {
				continue;
			}

			const deliveryPrompt = `[Swarm Board #${msg.seq} from @${msg.from} (${msg.role}) in #${msg.channel}]:\n\n${msg.content}\n\nPlease respond or act on this message, and post back via \`swarm_post\` mentioning @${msg.from}.`;

			if (worker.state === "waiting") {
				if (!this.runtimes.has(targetName)) {
					await this.reviveWorker(targetName, deliveryPrompt);
				} else {
					this.dispatchWorkerTurn(targetName, deliveryPrompt);
				}
			} else if (worker.state === "stopped") {
				await this.reviveWorker(targetName, deliveryPrompt);
			} else if (worker.state === "working") {
				const rt = this.runtimes.get(targetName);
				if (rt) {
					await rt.transport.followUp(deliveryPrompt).catch(() => {});
				}
			}
		}
	}

	async reviveWorker(workerName: string, promptText: string): Promise<void> {
		const record = this.workers.get(workerName);
		if (!record) throw new Error(`Unknown worker: ${workerName}`);
		if (record.state === "killed") {
			throw new Error(`Worker @${workerName} was permanently killed and cannot be revived; add a new worker instead.`);
		}
		const resolvedModel = this.resolveModel(record.model === "default" ? undefined : record.model);
		const remoteSpec = record.remoteId ? this.remotes.get(record.remoteId) : undefined;
		await this.launchWorkerProcess(record, resolvedModel, remoteSpec);
		this.dispatchWorkerTurn(workerName, promptText);
	}

	/**
	 * Switch a `waiting` worker (or coordinator) to another model while preserving full
	 * conversation history, matching agy's `swarm{action:"model"}`.
	 */
	async switchModel(params: {
		name?: string;
		model: string;
		reason?: string;
		actor?: string;
	}): Promise<string> {
		const target = params.name?.trim() || "coordinator";
		const resolved = this.resolveModel(params.model);
		if (!resolved) {
			throw new Error(`Model "${params.model}" not found.`);
		}

		if (target === "coordinator") {
			if (!resolved.provider || !this.hooks.setCoordinatorModel) {
				throw new Error(
					`Cannot switch coordinator model to "${params.model}": specify provider/modelId or ensure model is configured.`,
				);
			}
			const ok = await this.hooks.setCoordinatorModel(resolved.provider, resolved.id);
			if (!ok) {
				throw new Error(`Failed to switch coordinator model to ${resolved.display} (check credentials).`);
			}
			return `Switched coordinator model to ${resolved.display}${params.reason ? ` (${params.reason})` : ""}.`;
		}

		const worker = this.workers.get(target);
		if (!worker) throw new Error(`Unknown worker "${target}".`);
		if (worker.state === "killed") {
			throw new Error(`Worker @${target} is killed and cannot change model.`);
		}
		if (worker.state === "working") {
			throw new Error(`Worker @${target} is currently working. Wait until it is waiting before switching its model.`);
		}
		if (params.actor && params.actor !== "coordinator" && worker.owner !== params.actor && worker.name !== params.actor) {
			throw new Error(`Permission denied: @${params.actor} can only switch models for itself or workers it added.`);
		}

		// Revive if stopped
		let rt = this.runtimes.get(target);
		if (!rt) {
			const remoteSpec = worker.remoteId ? this.remotes.get(worker.remoteId) : undefined;
			await this.launchWorkerProcess(worker, resolved, remoteSpec);
			rt = this.runtimes.get(target)!;
		} else {
			if (!resolved.provider) {
				throw new Error(`Could not resolve provider for model "${params.model}". Use provider/modelId format.`);
			}
			await rt.transport.setModel(resolved.provider, resolved.id);
		}

		const prevModel = worker.model;
		worker.model = resolved.display;
		worker.updatedAt = Date.now();
		await this.persist();
		this.emit("worker_state", { worker: target, state: worker.state, model: worker.model });

		const switchNote = `Model switched from ${prevModel} to ${resolved.display}${params.reason ? ` (reason: ${params.reason})` : ""}. Your full conversation history is preserved. Please resume any unfinished work and report to @${worker.owner}.`;
		await this.board.post({
			from: params.actor || "coordinator",
			role: "system",
			content: `@${target} ${switchNote}`,
		});

		return `Switched @${target} from ${prevModel} to ${resolved.display} and notified it to resume work.`;
	}

	/**
	 * Permanently terminate a worker and remove its share/branch worktree.
	 * Mirrors agy's `swarm{action:"kill"}` semantics.
	 */
	async killWorker(name: string, actor = "coordinator"): Promise<string> {
		const worker = this.workers.get(name);
		if (!worker) throw new Error(`Unknown worker "${name}".`);
		if (actor !== "coordinator" && worker.owner !== actor) {
			throw new Error(`Permission denied: @${actor} may only kill workers it added (owner of @${name} is @${worker.owner}).`);
		}
		if (worker.state === "killed") {
			return `Worker @${name} is already killed.`;
		}

		worker.state = "killed";
		worker.updatedAt = Date.now();

		const rt = this.runtimes.get(name);
		if (rt) {
			rt.intentionalStop = true;
			await rt.transport.stop().catch(() => {});
			this.runtimes.delete(name);
		}

		if (worker.worktreePath) {
			await cleanupWorkspace({
				rootCwd: this.rootCwd,
				worktreePath: worker.worktreePath,
				branchName: worker.branchName,
			});
		}

		// Restore blackboard ownership to coordinator if the updater was killed
		if (this.blackboard.currentOwner === name) {
			this.blackboard.setOwner("coordinator");
		}

		this.rejectWaiters(name, new Error(`Worker @${name} was killed`));
		await this.persist();
		this.emit("worker_state", { worker: name, state: "killed" });

		return `Killed @${name} permanently${worker.worktreePath ? " and deleted its isolated workspace" : ""}.`;
	}

	async mergeWorker(name: string, commitMessage?: string): Promise<{ ok: boolean; message: string; diffStat?: string }> {
		const worker = this.workers.get(name);
		if (!worker) throw new Error(`Unknown worker "${name}".`);
		return mergeWorkerWorkspace({
			rootCwd: this.rootCwd,
			worktreePath: worker.worktreePath,
			branchName: worker.branchName,
			workerName: name,
			commitMessage,
		});
	}

	async inspectWorkerWorkspace(name: string): Promise<{ dirty: boolean; summary: string; diffStat: string }> {
		const worker = this.workers.get(name);
		if (!worker) throw new Error(`Unknown worker "${name}".`);
		if (!worker.worktreePath) {
			return { dirty: false, summary: "(inherited workspace)", diffStat: "" };
		}
		return getWorktreeStatus(worker.worktreePath);
	}

	startMonitorLoop(intervalMs = 45_000, stallThresholdMs = 90_000): void {
		if (this.monitorTimer) return;
		this.monitorTimer = setInterval(() => {
			const now = Date.now();
			const stalled: WorkerRecord[] = [];
			for (const w of this.workers.values()) {
				if (w.state === "working" && now - w.lastActivityAt > stallThresholdMs) {
					stalled.push(w);
				}
			}
			if (stalled.length > 0) {
				const names = stalled.map((w) => `@${w.name} (silent ${Math.round((now - w.lastActivityAt) / 1000)}s)`).join(", ");
				this.emit("monitor_alert", { stalled: stalled.map((w) => w.name), message: names });
				// If a monitor worker exists and is waiting, ping it; else notify coordinator
				const monitorWorker = Array.from(this.workers.values()).find((w) => w.role === "monitor" && w.state === "waiting");
				if (monitorWorker) {
					void this.board.post({
						from: "coordinator",
						role: "system",
						content: `@${monitorWorker.name} Stall check alert: ${names}. Inspect and call on the member who can unstick progress.`,
					});
				}
			}
		}, intervalMs);
		this.monitorTimer.unref?.();
	}

	stopMonitorLoop(): void {
		if (this.monitorTimer) {
			clearInterval(this.monitorTimer);
			this.monitorTimer = null;
		}
	}

	async shutdown(): Promise<void> {
		this.stopMonitorLoop();
		const stops: Promise<void>[] = [];
		for (const [name, rt] of this.runtimes) {
			rt.intentionalStop = true;
			stops.push(rt.transport.stop().catch(() => {}));
			const w = this.workers.get(name);
			if (w && w.state !== "killed") {
				w.state = "stopped";
			}
		}
		await Promise.all(stops);
		this.runtimes.clear();
		await this.persist();
		await this.bridge.stop();
	}

	formatStatusText(): string {
		const snap = this.getSnapshot();
		const lines = [
			`Swarm: ${snap.title} (${snap.swarmId})`,
			`TaskType: ${snap.taskType ?? "unclassified"} | Tier: ${snap.tier ?? "small"} | Spawns: ${snap.totalSpawned}/${snap.targetSpawns} (maxConcurrency=${snap.maxConcurrency}, backfillQueue=${snap.backfillQueueSize})`,
			`Blackboard: ${snap.blackboardPath} (exclusive writer: @${snap.blackboardOwner})`,
			`Board messages: ${snap.boardCount}`,
		];

		if (snap.dag) {
			const stageCount = Object.keys(snap.dag.stages).length;
			const doneCount = Object.values(snap.dag.stages).filter((s) => s.status === "completed").length;
			lines.push(`DAG: ${snap.dag.templateName} [${snap.dag.status}] (${doneCount}/${stageCount} stages completed)`);
		}

		const workers = Object.values(snap.workers);
		if (workers.length === 0) {
			lines.push("Workers: (none)");
		} else {
			lines.push("Workers:");
			for (const w of workers) {
				const verdict = w.lastVerdict ? ` verdict=\\boxed{${w.lastVerdict}}` : "";
				const remote = w.remoteId ? ` remote=${w.remoteId}` : "";
				const branch = w.branchName ? ` branch=${w.branchName}` : "";
				const cost = w.usage.cost > 0 ? ` $${w.usage.cost.toFixed(4)}` : "";
				lines.push(
					`  - @${w.name} [${w.state}] role=${w.role} owner=@${w.owner} model=${w.model} ws=${w.workspaceMode}${branch}${remote} turns=${w.usage.turns}${cost}${verdict}`,
				);
			}
		}

		const remotes = Object.values(snap.remotes);
		if (remotes.length > 0) {
			lines.push(`Remotes: ${remotes.map((r) => `${r.id}(${r.target}${r.remoteCwd ? `:${r.remoteCwd}` : ""})`).join(", ")}`);
		}

		return lines.join("\n");
	}
}
