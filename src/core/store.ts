import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { SwarmStateSnapshot } from "../types.ts";

/**
 * Durable JSON state store for crash recovery and restart resumption.
 * Writes atomically via temp-file rename so abrupt process crashes never corrupt state.
 */
export class SwarmStateStore {
	readonly statePath: string;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(swarmDir: string) {
		this.statePath = path.join(swarmDir, "state.json");
	}

	async save(snapshot: SwarmStateSnapshot): Promise<void> {
		const data = JSON.stringify(snapshot, null, 2);
		this.writeChain = this.writeChain
			.then(async () => {
				await fs.mkdir(path.dirname(this.statePath), { recursive: true });
				const tmp = `${this.statePath}.tmp`;
				await fs.writeFile(tmp, data, "utf8");
				await fs.rename(tmp, this.statePath);
			})
			.catch(() => {});
		await this.writeChain;
	}

	async load(): Promise<SwarmStateSnapshot | null> {
		try {
			const raw = await fs.readFile(this.statePath, "utf8");
			return JSON.parse(raw) as SwarmStateSnapshot;
		} catch {
			return null;
		}
	}

	static async findLatestSwarmDir(rootCwd: string): Promise<string | null> {
		const base = path.join(rootCwd, ".pi-swarm");
		try {
			const entries = await fs.readdir(base, { withFileTypes: true });
			const dirs: Array<{ dir: string; mtime: number }> = [];
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const stateFile = path.join(base, entry.name, "state.json");
				try {
					const stat = await fs.stat(stateFile);
					dirs.push({ dir: path.join(base, entry.name), mtime: stat.mtimeMs });
				} catch {
					// skip
				}
			}
			dirs.sort((a, b) => b.mtime - a.mtime);
			return dirs[0]?.dir ?? null;
		} catch {
			return null;
		}
	}
}
