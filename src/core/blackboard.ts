import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkerRole } from "../types.ts";

/**
 * Manages `.swarm_blackboard_<id>.md` with agy's strict updater-exclusive write lock.
 * Only the designated owner (the active `updater` worker, or `coordinator` when no
 * updater is registered) may write or append to the blackboard.
 */
export class BlackboardManager {
	readonly filePath: string;
	private owner: string = "coordinator";
	private mutationChain: Promise<unknown> = Promise.resolve();
	private version = 0;

	constructor(rootCwd: string, swarmId: string) {
		this.filePath = path.join(rootCwd, `.swarm_blackboard_${swarmId}.md`);
	}

	get currentOwner(): string {
		return this.owner;
	}

	get currentVersion(): number {
		return this.version;
	}

	setOwner(workerName: string): void {
		this.owner = workerName;
	}

	async init(title: string, goal?: string): Promise<void> {
		await fs.mkdir(path.dirname(this.filePath), { recursive: true });
		try {
			await fs.access(this.filePath);
		} catch {
			const initial = [
				`# Swarm Blackboard: ${title}`,
				"",
				goal ? `## Goal\n${goal}\n` : "",
				`## Ownership`,
				`- Exclusive writer: \`@${this.owner}\``,
				"",
				"## Shared Facts & Decisions",
				"_(To be updated exclusively by the blackboard updater)_",
				"",
				"## Stage Artifacts",
				"_(None yet)_",
				"",
				"## Open Questions & Blockers",
				"_(None)_",
				"",
			].join("\n");
			await fs.writeFile(this.filePath, initial, "utf8");
			this.version = 1;
		}
	}

	async read(): Promise<string> {
		try {
			return await fs.readFile(this.filePath, "utf8");
		} catch {
			return "";
		}
	}

	canWrite(actor: string, role?: WorkerRole): boolean {
		if (actor === this.owner) return true;
		// Coordinator may always perform emergency writes if owner is coordinator or killed
		if (actor === "coordinator" && this.owner === "coordinator") return true;
		if (role === "updater" && this.owner === "coordinator") return true;
		return false;
	}

	async write(params: {
		actor: string;
		role?: WorkerRole;
		content: string;
		mode?: "replace" | "append";
		force?: boolean;
	}): Promise<{ ok: boolean; version: number; error?: string }> {
		if (!params.force && !this.canWrite(params.actor, params.role)) {
			return {
				ok: false,
				version: this.version,
				error: `Blackboard write rejected: exclusive writer is @${this.owner} (actor @${params.actor} has read-only access). Post a message mentioning @${this.owner} on the board to request an update.`,
			};
		}

		const run = this.mutationChain.then(async () => {
			if (params.mode === "append") {
				const stamp = `\n\n<!-- updated by @${params.actor} at ${new Date().toISOString()} -->\n`;
				await fs.appendFile(this.filePath, `${stamp}${params.content}\n`, "utf8");
			} else {
				await fs.writeFile(this.filePath, params.content, "utf8");
			}
			this.version += 1;
			return { ok: true, version: this.version };
		});
		this.mutationChain = run.catch(() => {});
		return run;
	}
}
