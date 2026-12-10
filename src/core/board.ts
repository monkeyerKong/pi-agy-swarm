import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { BoardMessage, WorkerRole } from "../types.ts";
import { extractMentions } from "../utils/names.ts";

export type BoardListener = (msg: BoardMessage) => void;

/**
 * Shared channel-aware message board backed by append-only JSONL + readable Markdown log.
 * Supports @mention extraction so the SwarmManager can wake waiting/stopped workers.
 */
export class MessageBoard {
	private messages: BoardMessage[] = [];
	private listeners = new Set<BoardListener>();
	private jsonlPath: string;
	private mdPath: string;
	private writeChain: Promise<void> = Promise.resolve();

	constructor(swarmDir: string) {
		this.jsonlPath = path.join(swarmDir, "board.jsonl");
		this.mdPath = path.join(swarmDir, "board.md");
	}

	async init(): Promise<void> {
		await fs.mkdir(path.dirname(this.jsonlPath), { recursive: true });
		try {
			const raw = await fs.readFile(this.jsonlPath, "utf8");
			this.messages = raw
				.split("\n")
				.filter((l) => l.trim().length > 0)
				.map((l) => JSON.parse(l) as BoardMessage);
		} catch {
			this.messages = [];
			await fs.writeFile(this.mdPath, "# Swarm Message Board\n\n", "utf8");
		}
	}

	onMessage(listener: BoardListener): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	get count(): number {
		return this.messages.length;
	}

	list(options?: { channel?: string; sinceSeq?: number; limit?: number; mention?: string }): BoardMessage[] {
		let res = this.messages;
		if (options?.channel && options.channel !== "all") {
			res = res.filter((m) => m.channel === options.channel);
		}
		if (typeof options?.sinceSeq === "number") {
			res = res.filter((m) => m.seq > options.sinceSeq!);
		}
		if (options?.mention) {
			const target = options.mention.toLowerCase();
			res = res.filter((m) => m.mentions.includes(target) || m.mentions.includes("all"));
		}
		if (typeof options?.limit === "number" && options.limit > 0) {
			res = res.slice(-options.limit);
		}
		return res;
	}

	async post(params: {
		from: string;
		role: WorkerRole | "system" | "user";
		content: string;
		channel?: string;
		stageId?: string;
		artifactPath?: string;
	}): Promise<BoardMessage> {
		const msg: BoardMessage = {
			id: crypto.randomBytes(6).toString("hex"),
			seq: this.messages.length + 1,
			timestamp: Date.now(),
			from: params.from,
			role: params.role,
			channel: params.channel?.trim() || "general",
			mentions: extractMentions(params.content),
			content: params.content,
			stageId: params.stageId,
			artifactPath: params.artifactPath,
		};

		this.messages.push(msg);

		const mdEntry = [
			`### [#${msg.seq}] @${msg.from} (${msg.role}) · #${msg.channel} · ${new Date(msg.timestamp).toISOString()}`,
			msg.mentions.length > 0 ? `_Mentions: ${msg.mentions.map((m) => `@${m}`).join(", ")}_` : "",
			"",
			msg.content.trim(),
			"",
			"---",
			"",
		]
			.filter((line, idx) => idx !== 1 || line.length > 0)
			.join("\n");

		this.writeChain = this.writeChain
			.then(async () => {
				await fs.appendFile(this.jsonlPath, `${JSON.stringify(msg)}\n`, "utf8");
				await fs.appendFile(this.mdPath, mdEntry, "utf8");
			})
			.catch(() => {});

		await this.writeChain;

		for (const listener of this.listeners) {
			try {
				listener(msg);
			} catch {
				// ignore listener error
			}
		}

		return msg;
	}

	formatRecent(limit = 20, channel?: string): string {
		const msgs = this.list({ limit, channel });
		if (msgs.length === 0) return "(board is empty)";
		return msgs
			.map((m) => {
				const ts = new Date(m.timestamp).toISOString().slice(11, 19);
				const tag = m.stageId ? ` [stage:${m.stageId}]` : "";
				return `[#${m.seq} ${ts}] @${m.from} (${m.role}) #${m.channel}${tag}:\n${m.content}`;
			})
			.join("\n\n---\n\n");
	}
}
