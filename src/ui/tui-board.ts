import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { SwarmManager } from "../core/manager.ts";
import type { StageRunRecord, WorkerRecord } from "../types.ts";

type BoardTab = "graph" | "raw" | "workers" | "blackboard";

function stateBadge(state: string, theme: Theme): string {
	switch (state) {
		case "working":
		case "running":
			return theme.fg("warning", "● " + state);
		case "waiting":
		case "completed":
			return theme.fg("success", "✓ " + state);
		case "stopped":
		case "pending":
			return theme.fg("muted", "○ " + state);
		case "killed":
		case "failed":
		case "aborted":
			return theme.fg("error", "✗ " + state);
		default:
			return theme.fg("dim", state);
	}
}

/**
 * Compact live widget rendered above the Pi editor whenever a swarm is active.
 */
export function renderSwarmWidgetLines(manager: SwarmManager, theme: Theme, webUrl?: string): string[] {
	const snap = manager.getSnapshot();
	const workers = Object.values(snap.workers);
	const working = workers.filter((w) => w.state === "working").length;
	const waiting = workers.filter((w) => w.state === "waiting").length;
	const stopped = workers.filter((w) => w.state === "stopped").length;

	const headerParts = [
		theme.fg("accent", theme.bold(`🐝 ${snap.title}`)),
		theme.fg("dim", `[${snap.taskType ?? "Swarm"} · ${snap.tier ?? "small"}]`),
		theme.fg("muted", `spawns ${snap.totalSpawned}/${snap.targetSpawns}`),
		theme.fg("warning", `${working} working`),
		theme.fg("success", `${waiting} waiting`),
	];
	if (stopped > 0) headerParts.push(theme.fg("error", `${stopped} stopped`));
	if (snap.dag) {
		const stages = Object.values(snap.dag.stages);
		const done = stages.filter((s) => s.status === "completed").length;
		headerParts.push(theme.fg("accent", `DAG ${done}/${stages.length} (${snap.dag.status})`));
	}
	if (webUrl) {
		headerParts.push(theme.fg("dim", webUrl));
	}

	const lines: string[] = [headerParts.join(" · ")];

	const activePreview = workers
		.filter((w) => w.state !== "killed")
		.slice(0, 6)
		.map((w) => {
			const icon = w.state === "working" ? theme.fg("warning", "⏳") : w.state === "waiting" ? theme.fg("success", "✓") : theme.fg("muted", "○");
			const verdict = w.lastVerdict ? theme.fg("accent", ` [${w.lastVerdict}]`) : "";
			return `${icon} @${w.name}(${w.role})${verdict}`;
		});

	if (activePreview.length > 0) {
		lines.push(theme.fg("dim", "  ") + activePreview.join(theme.fg("dim", "  |  ")));
	}

	return lines;
}

/**
 * Interactive TUI Overlay Component for `/swarm board` (Graph / Raw / Workers / Blackboard tabs).
 */
export class SwarmBoardOverlay {
	private manager: SwarmManager;
	private theme: Theme;
	private keybindings: KeybindingsManager;
	private onClose: () => void;
	private onOpenWeb?: () => Promise<string | undefined>;
	private requestRender: () => void;

	private tab: BoardTab = "graph";
	private scrollOffset = 0;
	private selectedWorkerIdx = 0;
	private blackboardCache = "";
	private statusNote = "";
	private unsub: (() => void) | null = null;

	constructor(params: {
		manager: SwarmManager;
		theme: Theme;
		keybindings: KeybindingsManager;
		onClose: () => void;
		onOpenWeb?: () => Promise<string | undefined>;
		requestRender: () => void;
	}) {
		this.manager = params.manager;
		this.theme = params.theme;
		this.keybindings = params.keybindings;
		this.onClose = params.onClose;
		this.onOpenWeb = params.onOpenWeb;
		this.requestRender = params.requestRender;

		void this.refreshBlackboard();
		this.unsub = this.manager.onEvent((ev) => {
			if (ev.type === "blackboard_updated") {
				void this.refreshBlackboard();
			}
			this.requestRender();
		});
	}

	private async refreshBlackboard(): Promise<void> {
		this.blackboardCache = await this.manager.blackboard.read();
		this.requestRender();
	}

	private close(): void {
		this.unsub?.();
		this.unsub = null;
		this.onClose();
	}

	handleInput(data: string): void {
		if (this.keybindings.matches(data, "tui.select.cancel") || data === "q" || data === "Q") {
			this.close();
			return;
		}
		if (matchesKey(data, "tab")) {
			const order: BoardTab[] = ["graph", "raw", "workers", "blackboard"];
			this.tab = order[(order.indexOf(this.tab) + 1) % order.length];
			this.scrollOffset = 0;
			if (this.tab === "blackboard") void this.refreshBlackboard();
			this.requestRender();
			return;
		}
		if (data === "1") {
			this.tab = "graph";
			this.scrollOffset = 0;
		} else if (data === "2") {
			this.tab = "raw";
			this.scrollOffset = 0;
		} else if (data === "3") {
			this.tab = "workers";
			this.scrollOffset = 0;
		} else if (data === "4") {
			this.tab = "blackboard";
			this.scrollOffset = 0;
			void this.refreshBlackboard();
		} else if (matchesKey(data, "up") || data === "k") {
			if (this.tab === "workers") {
				this.selectedWorkerIdx = Math.max(0, this.selectedWorkerIdx - 1);
			} else {
				this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			}
		} else if (matchesKey(data, "down") || data === "j") {
			if (this.tab === "workers") {
				const count = this.manager.listWorkers().length;
				this.selectedWorkerIdx = Math.min(Math.max(0, count - 1), this.selectedWorkerIdx + 1);
			} else {
				this.scrollOffset += 1;
			}
		} else if (data === "x" && this.tab === "workers") {
			const workers = this.manager.listWorkers();
			const target = workers[this.selectedWorkerIdx];
			if (target && target.state !== "killed") {
				void this.manager
					.killWorker(target.name)
					.then((msg) => {
						this.statusNote = msg;
						this.requestRender();
					})
					.catch((err) => {
						this.statusNote = String(err);
						this.requestRender();
					});
			}
		} else if (data === "w" && this.onOpenWeb) {
			void this.onOpenWeb().then((url) => {
				this.statusNote = url ? `Web UI live at ${url}` : "Web UI unavailable";
				this.requestRender();
			});
		}
		this.requestRender();
	}

	invalidate(): void {
		// stateless per render
	}

	render(width: number): string[] {
		const theme = this.theme;
		const innerWidth = Math.max(40, width - 4);
		const snap = this.manager.getSnapshot();

		const tabs: Array<{ id: BoardTab; label: string }> = [
			{ id: "graph", label: "1:Graph" },
			{ id: "raw", label: "2:Raw Board" },
			{ id: "workers", label: `3:Workers (${Object.keys(snap.workers).length})` },
			{ id: "blackboard", label: "4:Blackboard" },
		];

		const tabBar = tabs
			.map((t) =>
				t.id === this.tab
					? theme.style(` ${t.label} `, { fg: "accent", bold: true })
					: theme.fg("muted", ` ${t.label} `),
			)
			.join(theme.fg("dim", "│"));

		let bodyLines: string[];
		switch (this.tab) {
			case "graph":
				bodyLines = this.renderGraphTab(innerWidth);
				break;
			case "raw":
				bodyLines = this.renderRawTab(innerWidth);
				break;
			case "workers":
				bodyLines = this.renderWorkersTab(innerWidth);
				break;
			case "blackboard":
				bodyLines = this.renderBlackboardTab(innerWidth);
				break;
		}

		const maxBodyLines = 22;
		const maxScroll = Math.max(0, bodyLines.length - maxBodyLines);
		if (this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
		const visibleBody = bodyLines.slice(this.scrollOffset, this.scrollOffset + maxBodyLines);
		while (visibleBody.length < 10) visibleBody.push("");

		const borderTop = theme.fg("accent", "╭" + "─".repeat(Math.max(10, width - 2)) + "╮");
		const borderMid = theme.fg("dim", "├" + "─".repeat(Math.max(10, width - 2)) + "┤");
		const borderBot = theme.fg("accent", "╰" + "─".repeat(Math.max(10, width - 2)) + "╯");

		const wrapLine = (text: string) => {
			const trimmed = truncateToWidth(text, innerWidth);
			return theme.fg("accent", "│ ") + trimmed;
		};

		const titleLine =
			theme.bold(theme.fg("accent", `🐝 ${snap.title}`)) +
			theme.fg("dim", ` (${snap.swarmId} · ${snap.taskType ?? "Swarm"} · ${snap.tier ?? "small"} · spawns ${snap.totalSpawned}/${snap.targetSpawns})`);

		const footerHelp =
			theme.fg("dim", "[Tab/1-4] Tabs  [↑↓/jk] Scroll  ") +
			(this.tab === "workers" ? theme.fg("warning", "[x] Kill Worker  ") : "") +
			theme.fg("dim", "[w] Web UI  [Esc/q] Close") +
			(this.statusNote ? "  " + theme.fg("accent", this.statusNote) : "");

		return [
			borderTop,
			wrapLine(titleLine),
			wrapLine(tabBar),
			borderMid,
			...visibleBody.map(wrapLine),
			borderMid,
			wrapLine(footerHelp),
			borderBot,
		];
	}

	private renderGraphTab(width: number): string[] {
		const theme = this.theme;
		const snap = this.manager.getSnapshot();
		const lines: string[] = [];

		if (snap.dag) {
			lines.push(
				theme.bold(theme.fg("accent", `Stage DAG: ${snap.dag.templateName}`)) +
					"  " +
					stateBadge(snap.dag.status, theme),
			);
			if (snap.dag.goal) {
				lines.push(theme.fg("dim", `Goal: ${snap.dag.goal.slice(0, width - 8)}`));
			}
			lines.push("");
			const stages = Object.values(snap.dag.stages);
			for (const st of stages) {
				lines.push(...this.formatStageNode(st));
			}
			lines.push("");
		} else {
			lines.push(theme.fg("muted", "No active YAML Stage DAG. Run `/swarm dag <template> <goal>` or use `swarm_run_dag`."));
			lines.push("");
		}

		// Worker Ownership Graph
		lines.push(theme.bold(theme.fg("accent", "Worker Topology:")));
		lines.push(`  ${theme.fg("accent", "◉ @coordinator")} ${theme.fg("dim", `(blackboard owner: @${snap.blackboardOwner})`)}`);
		const workers = Object.values(snap.workers);
		if (workers.length === 0) {
			lines.push(theme.fg("dim", "    └── (no workers spawned yet)"));
		} else {
			const topLevel = workers.filter((w) => w.owner === "coordinator");
			const byOwner = new Map<string, WorkerRecord[]>();
			for (const w of workers) {
				if (w.owner !== "coordinator") {
					const list = byOwner.get(w.owner) ?? [];
					list.push(w);
					byOwner.set(w.owner, list);
				}
			}

			const renderNode = (w: WorkerRecord, indent: string, isLast: boolean) => {
				const branch = isLast ? "└── " : "├── ";
				const verdict = w.lastVerdict ? theme.fg("accent", ` \\boxed{${w.lastVerdict}}`) : "";
				const remote = w.remoteId ? theme.fg("warning", ` [ssh:${w.remoteId}]`) : "";
				const wt = w.branchName ? theme.fg("dim", ` [${w.branchName}]`) : theme.fg("dim", ` [${w.workspaceMode}]`);
				lines.push(
					`${indent}${theme.fg("dim", branch)}${theme.bold("@" + w.name)} ${theme.fg("muted", "(" + w.role + ")")} ${stateBadge(w.state, theme)} ${theme.fg("dim", w.model)}${wt}${remote}${verdict}`,
				);
				const kids = byOwner.get(w.name) ?? [];
				kids.forEach((child, idx) => {
					renderNode(child, indent + (isLast ? "    " : "│   "), idx === kids.length - 1);
				});
			};

			topLevel.forEach((w, idx) => renderNode(w, "    ", idx === topLevel.length - 1));
		}

		return lines;
	}

	private formatStageNode(st: StageRunRecord): string[] {
		const theme = this.theme;
		const deps = st.dependsOn.length > 0 ? ` ← [${st.dependsOn.join(", ")}]` : " (root)";
		const loop = st.loopTo ? theme.fg("warning", ` ↺ loop→${st.loopTo} if ${st.loopCondition} (iter ${st.iteration}/${st.maxIterations})`) : "";
		const verdict = st.verdict ? theme.fg("accent", ` \\boxed{${st.verdict}}`) : "";
		const workers = st.workerNames.length > 0 ? theme.fg("dim", ` workers: ${st.workerNames.map((n) => `@${n}`).join(",")}`) : "";
		return [
			`  ${stateBadge(st.status, theme)} ${theme.bold(st.id)} ${theme.fg("muted", `(${st.role})`)}${theme.fg("dim", deps)}${verdict}${loop}`,
			...(workers ? [`     ${workers}`] : []),
			...(st.error ? [`     ${theme.fg("error", "Error: " + st.error)}`] : []),
		];
	}

	private renderRawTab(width: number): string[] {
		const theme = this.theme;
		const msgs = this.manager.board.list({ limit: 80 });
		if (msgs.length === 0) {
			return [theme.fg("dim", "(Shared message board is empty)")];
		}
		const lines: string[] = [];
		for (const m of msgs) {
			const ts = new Date(m.timestamp).toISOString().slice(11, 19);
			const mentions = m.mentions.length > 0 ? theme.fg("accent", ` → ${m.mentions.map((x) => `@${x}`).join(" ")}`) : "";
			lines.push(
				`${theme.fg("dim", `[#${m.seq} ${ts}]`)} ${theme.bold("@" + m.from)} ${theme.fg("muted", `(${m.role}) #${m.channel}`)}${mentions}`,
			);
			for (const rawLine of m.content.split("\n").slice(0, 8)) {
				lines.push(`  ${truncateToWidth(rawLine, Math.max(20, width - 4))}`);
			}
			lines.push("");
		}
		return lines;
	}

	private renderWorkersTab(width: number): string[] {
		const theme = this.theme;
		const workers = this.manager.listWorkers();
		if (workers.length === 0) {
			return [theme.fg("dim", "(No workers spawned yet)")];
		}
		const lines: string[] = [];
		workers.forEach((w, idx) => {
			const selected = idx === this.selectedWorkerIdx;
			const pointer = selected ? theme.fg("accent", "▶ ") : "  ";
			const cost = w.usage.cost > 0 ? `$${w.usage.cost.toFixed(4)}` : "$0";
			const header = `${pointer}${theme.bold("@" + w.name)} (${w.role}) ${stateBadge(w.state, theme)} · ${w.model} · ws=${w.workspaceMode} · turns=${w.usage.turns} · ${cost}`;
			lines.push(truncateToWidth(header, width));
			if (selected) {
				lines.push(theme.fg("dim", `    owner: @${w.owner} | cwd: ${w.cwd}`));
				if (w.branchName) lines.push(theme.fg("dim", `    branch: ${w.branchName}`));
				if (w.lastVerdict) lines.push(theme.fg("accent", `    verdict: \\boxed{${w.lastVerdict}}`));
				if (w.lastError) lines.push(theme.fg("error", `    error: ${w.lastError}`));
				if (w.lastSummary) {
					lines.push(theme.fg("muted", `    last: ${w.lastSummary.replace(/\s+/g, " ").slice(0, Math.max(40, width - 14))}`));
				}
			}
		});
		return lines;
	}

	private renderBlackboardTab(width: number): string[] {
		const theme = this.theme;
		const snap = this.manager.getSnapshot();
		const lines = [
			theme.fg("accent", `File: ${snap.blackboardPath}`),
			theme.fg("muted", `Exclusive writer: @${snap.blackboardOwner}`),
			"",
		];
		const raw = this.blackboardCache || "(empty)";
		for (const l of raw.split("\n")) {
			lines.push(truncateToWidth(l, width));
		}
		return lines;
	}
}
