export type WorkerState = "waiting" | "working" | "stopped" | "killed";

export type WorkspaceMode = "inherit" | "share" | "branch";

export type SwarmTier = "small" | "medium" | "large";

export type TaskCategory = "Build" | "Artifact" | "Message";

export type WorkerRole =
	| "coordinator"
	| "worker"
	| "updater"
	| "synthesizer"
	| "verifier"
	| "critic"
	| "narrator"
	| "monitor";

export interface ModelRef {
	provider?: string;
	id: string;
	thinkingLevel?: string;
}

export interface RemoteHostSpec {
	id: string;
	/** e.g. user@host or ssh://user@host:22/remote/path */
	target: string;
	host: string;
	user?: string;
	port?: number;
	remoteCwd?: string;
	piBin?: string;
	sshArgs?: string[];
}

export interface WorkerUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	turns: number;
	contextTokens: number;
}

export interface WorkerRecord {
	name: string;
	role: WorkerRole;
	owner: string; // "coordinator" or helper's parent worker name
	state: WorkerState;
	model: string; // provider/id or id
	workspaceMode: WorkspaceMode;
	cwd: string;
	worktreePath?: string;
	branchName?: string;
	sessionFile?: string;
	forkedFrom?: string;
	remoteId?: string;
	brief: string;
	tools?: string[];
	createdAt: number;
	updatedAt: number;
	lastActivityAt: number;
	lastSummary?: string;
	lastVerdict?: string | null;
	restartCount: number;
	lastError?: string;
	usage: WorkerUsage;
	stageId?: string;
	iteration?: number;
}

export interface BoardMessage {
	id: string;
	seq: number;
	timestamp: number;
	from: string;
	role: WorkerRole | "system" | "user";
	channel: string;
	mentions: string[];
	content: string;
	stageId?: string;
	artifactPath?: string;
}

export interface TierConfig {
	tier: SwarmTier;
	targetSpawns: number;
	maxConcurrency: number;
	minVerifiers: number;
	requireUpdater: boolean;
	requireSynthesizer: boolean;
	requireMonitor: boolean;
	promptDirective: string;
}

export interface TaskClassification {
	category: TaskCategory;
	defaultWorkspace: WorkspaceMode;
	deliveryContract: string;
	suggestedRoles: WorkerRole[];
	reason: string;
}

export interface DagStageSpec {
	id: string;
	name?: string;
	role?: WorkerRole;
	prompt: string;
	depends_on?: string[];
	workspace?: WorkspaceMode;
	model?: string;
	tools?: string[];
	count?: number;
	tasks?: string[];
	remote?: string;
	artifact_name?: string;
	loop_to?: string;
	loop_condition?: string;
	max_iterations?: number;
	verdict_required?: boolean;
	timeout_ms?: number;
}

export interface DagTemplateSpec {
	name: string;
	description?: string;
	task_type?: TaskCategory;
	tier?: SwarmTier;
	target_spawns?: number;
	max_concurrency?: number;
	stages: DagStageSpec[];
}

export type StageStatus = "pending" | "running" | "completed" | "failed" | "skipped";

export interface StageRunRecord {
	id: string;
	name: string;
	role: WorkerRole;
	dependsOn: string[];
	status: StageStatus;
	iteration: number;
	workerNames: string[];
	artifactName: string;
	artifactPath?: string;
	outputPreview?: string;
	verdict?: string | null;
	startedAt?: number;
	finishedAt?: number;
	error?: string;
	loopTo?: string;
	loopCondition?: string;
	maxIterations?: number;
}

export interface DagRunState {
	runId: string;
	templateName: string;
	goal: string;
	status: "running" | "completed" | "failed" | "aborted";
	startedAt: number;
	finishedAt?: number;
	stages: Record<string, StageRunRecord>;
	artifacts: Record<string, string>; // artifactName -> content
	artifactFiles: Record<string, string>; // artifactName -> path
	edges: Array<{ from: string; to: string; kind: "depends_on" | "loop_to" }>;
	error?: string;
}

export interface BackfillTask {
	id: string;
	namePrefix: string;
	role: WorkerRole;
	brief: string;
	workspace: WorkspaceMode;
	model?: string;
	remote?: string;
	tools?: string[];
	owner: string;
}

export interface SwarmStateSnapshot {
	swarmId: string;
	title: string;
	goal?: string;
	tier?: SwarmTier;
	taskType?: TaskCategory;
	targetSpawns: number;
	totalSpawned: number;
	maxConcurrency: number;
	createdAt: number;
	updatedAt: number;
	rootCwd: string;
	swarmDir: string;
	blackboardPath: string;
	blackboardOwner: string; // worker name or "coordinator"
	viewHtmlPath?: string;
	workers: Record<string, WorkerRecord>;
	boardCount: number;
	dag?: DagRunState;
	remotes: Record<string, RemoteHostSpec>;
	backfillQueueSize: number;
}

export interface AddWorkerOptions {
	name: string;
	brief: string;
	role?: WorkerRole;
	owner?: string;
	model?: string;
	workspace?: WorkspaceMode;
	fork?: string;
	n?: number;
	tasks?: string[];
	remote?: string;
	tools?: string[];
	stageId?: string;
	iteration?: number;
	channel?: string;
}

export interface SwarmEvent {
	type:
		| "state_change"
		| "worker_added"
		| "worker_state"
		| "worker_delta"
		| "worker_tool"
		| "board_post"
		| "blackboard_updated"
		| "dag_update"
		| "monitor_alert"
		| "workflow_event";
	timestamp: number;
	payload: Record<string, unknown>;
}
