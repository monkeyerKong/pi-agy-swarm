import { type ChildProcess, spawn } from "node:child_process";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { RemoteHostSpec } from "../types.ts";

export interface PiRpcTransportOptions {
	cwd: string;
	env?: Record<string, string>;
	provider?: string;
	model?: string;
	thinkingLevel?: string;
	args?: string[];
	remote?: RemoteHostSpec;
	/** Local bridge port to reverse-forward over SSH (-R) when remote is set */
	bridgePort?: number;
	piBin?: string;
}

interface PendingRequest {
	resolve: (response: RpcResponseFrame) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface RpcResponseFrame {
	id?: string;
	type: "response";
	command: string;
	success: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

interface RpcExtensionUiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	message?: string;
	options?: string[];
}

export type RpcTransportEventListener = (event: JsonAgentSessionEvent) => void;
export type RpcExitListener = (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void;

const RATE_LIMIT_PATTERNS = [
	/429/i,
	/rate[\s_-]?limit/i,
	/too many requests/i,
	/overloaded/i,
	/529/,
	/503/,
	/502/,
	/temporarily unavailable/i,
	/capacity/i,
	/quota/i,
	/ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i,
];

export function isRetryableError(message: string | undefined): boolean {
	if (!message) return false;
	return RATE_LIMIT_PATTERNS.some((re) => re.test(message));
}

function shellQuote(arg: string): string {
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Parse a remote host specification string such as:
 * - `gpu1=ssh://max@10.0.0.2:2222/home/max/repo`
 * - `ssh://max@10.0.0.2/home/max/repo`
 * - `max@10.0.0.2:/home/max/repo`
 * - `gpu1=max@10.0.0.2`
 */
export function parseRemoteSpec(raw: string, fallbackId?: string): RemoteHostSpec {
	let id = fallbackId;
	let spec = raw.trim();

	const eqIdx = spec.indexOf("=");
	if (eqIdx > 0 && !spec.slice(0, eqIdx).includes("/") && !spec.slice(0, eqIdx).includes(":")) {
		id = spec.slice(0, eqIdx).trim();
		spec = spec.slice(eqIdx + 1).trim();
	}

	let user: string | undefined;
	let host = spec;
	let port: number | undefined;
	let remoteCwd: string | undefined;

	if (spec.startsWith("ssh://")) {
		const url = new URL(spec);
		host = url.hostname;
		user = url.username || undefined;
		port = url.port ? Number(url.port) : undefined;
		remoteCwd = url.pathname && url.pathname !== "/" ? decodeURIComponent(url.pathname) : undefined;
	} else {
		const colonIdx = spec.indexOf(":");
		if (colonIdx !== -1) {
			const hostPart = spec.slice(0, colonIdx);
			const pathPart = spec.slice(colonIdx + 1);
			host = hostPart;
			if (pathPart) remoteCwd = pathPart;
		}
		const atIdx = host.indexOf("@");
		if (atIdx !== -1) {
			user = host.slice(0, atIdx);
			host = host.slice(atIdx + 1);
		}
	}

	const target = user ? `${user}@${host}` : host;
	const finalId = id || host.replace(/[^a-z0-9_-]/gi, "-").toLowerCase();

	return {
		id: finalId,
		target,
		host,
		user,
		port,
		remoteCwd,
		piBin: "pi",
	};
}

function resolveDefaultPiCommand(): { cmd: string; prefixArgs: string[] } {
	// Prefer the global `pi` binary if on PATH; fallback to bundled cli.js via node
	if (process.env.PI_SWARM_PI_BIN) {
		return { cmd: process.env.PI_SWARM_PI_BIN, prefixArgs: [] };
	}
	try {
		const req = createRequire(import.meta.url);
		const pkgPath = req.resolve("@earendil-works/pi-coding-agent/package.json");
		const cliPath = path.join(path.dirname(pkgPath), "dist", "bundle", "cli.js");
		return { cmd: process.execPath, prefixArgs: [cliPath] };
	} catch {
		return { cmd: "pi", prefixArgs: [] };
	}
}

/**
 * Clean, TUI-safe JSONL RPC client for Pi (`pi --mode rpc`).
 * Supports local subprocesses AND cross-machine SSH remote workers,
 * strict LF-only framing, stderr capture (never pollutes parent TUI),
 * auto-answering headless extension UI dialogs, and retry with backoff.
 */
export class PiRpcTransport {
	private child: ChildProcess | null = null;
	private stdoutBuf = Buffer.alloc(0);
	private stderrBuf = "";
	private reqSeq = 0;
	private pending = new Map<string, PendingRequest>();
	private eventListeners = new Set<RpcTransportEventListener>();
	private exitListeners = new Set<RpcExitListener>();
	private exitError: Error | null = null;
	private stopped = false;
	private options: PiRpcTransportOptions;

	constructor(options: PiRpcTransportOptions) {
		this.options = options;
	}

	get isRunning(): boolean {
		return this.child !== null && this.child.exitCode === null && !this.stopped;
	}

	getStderr(): string {
		return this.stderrBuf;
	}

	onEvent(listener: RpcTransportEventListener): () => void {
		this.eventListeners.add(listener);
		return () => {
			this.eventListeners.delete(listener);
		};
	}

	onExit(listener: RpcExitListener): () => void {
		this.exitListeners.add(listener);
		return () => {
			this.exitListeners.delete(listener);
		};
	}

	async start(): Promise<void> {
		if (this.child) {
			throw new Error("PiRpcTransport already started");
		}
		this.stopped = false;
		this.exitError = null;
		this.stderrBuf = "";
		this.stdoutBuf = Buffer.alloc(0);

		const piArgs: string[] = ["--mode", "rpc"];
		if (this.options.provider) {
			piArgs.push("--provider", this.options.provider);
		}
		if (this.options.model) {
			piArgs.push("--model", this.options.model);
		}
		if (this.options.thinkingLevel) {
			piArgs.push("--thinking", this.options.thinkingLevel);
		}
		if (this.options.args) {
			piArgs.push(...this.options.args);
		}

		let cmd: string;
		let spawnArgs: string[];
		let spawnCwd: string | undefined = this.options.cwd;

		if (this.options.remote) {
			const r = this.options.remote;
			cmd = "ssh";
			spawnArgs = [
				"-T",
				"-o",
				"BatchMode=yes",
				"-o",
				"ServerAliveInterval=30",
				"-o",
				"ServerAliveCountMax=3",
			];
			if (r.port) {
				spawnArgs.push("-p", String(r.port));
			}
			if (this.options.bridgePort) {
				spawnArgs.push("-R", `${this.options.bridgePort}:127.0.0.1:${this.options.bridgePort}`);
			}
			if (r.sshArgs) {
				spawnArgs.push(...r.sshArgs);
			}
			spawnArgs.push(r.target);

			const envAssignments: string[] = [];
			if (this.options.env) {
				for (const [k, v] of Object.entries(this.options.env)) {
					if (/^[A-Z0-9_]+$/i.test(k)) {
						envAssignments.push(`${k}=${shellQuote(v)}`);
					}
				}
			}
			const remoteBin = r.piBin || "pi";
			const remoteCmdParts: string[] = [];
			if (r.remoteCwd) {
				remoteCmdParts.push(`cd ${shellQuote(r.remoteCwd)} &&`);
			}
			if (envAssignments.length > 0) {
				remoteCmdParts.push(envAssignments.join(" "));
			}
			remoteCmdParts.push(shellQuote(remoteBin), ...piArgs.map(shellQuote));
			spawnArgs.push(remoteCmdParts.join(" "));
			spawnCwd = undefined;
		} else {
			const resolved = this.options.piBin
				? { cmd: this.options.piBin, prefixArgs: [] }
				: resolveDefaultPiCommand();
			cmd = resolved.cmd;
			spawnArgs = [...resolved.prefixArgs, ...piArgs];
		}

		const child = spawn(cmd, spawnArgs, {
			cwd: spawnCwd,
			env: this.options.remote ? process.env : { ...process.env, ...this.options.env },
			stdio: ["pipe", "pipe", "pipe"],
		});

		this.child = child;

		child.stderr?.on("data", (chunk: Buffer) => {
			this.stderrBuf += chunk.toString("utf8");
			if (this.stderrBuf.length > 64 * 1024) {
				this.stderrBuf = this.stderrBuf.slice(-48 * 1024);
			}
		});

		child.stdout?.on("data", (chunk: Buffer) => {
			this.handleStdoutChunk(chunk);
		});

		child.once("error", (err) => {
			if (this.child !== child) return;
			const error = new Error(`Pi RPC process error: ${err.message}${this.stderrBuf ? `\nstderr: ${this.stderrBuf.slice(-500)}` : ""}`);
			this.exitError = error;
			this.rejectAll(error);
		});

		child.once("exit", (code, signal) => {
			if (this.child !== child) return;
			const err = new Error(
				`Pi RPC process exited (code=${code}, signal=${signal})${this.stderrBuf ? `\nstderr: ${this.stderrBuf.slice(-600)}` : ""}`,
			);
			this.exitError = err;
			this.rejectAll(err);
			this.child = null;
			for (const listener of this.exitListeners) {
				try {
					listener({ code, signal, stderr: this.stderrBuf });
				} catch {
					// ignore listener errors
				}
			}
		});

		child.stdin?.on("error", () => {
			// Handled via exit event
		});

		// Verify RPC readiness via get_state with generous startup timeout
		try {
			await this.send({ type: "get_state" }, 20_000);
		} catch (err) {
			await this.stop().catch(() => {});
			throw err;
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		const child = this.child;
		if (!child) return;

		try {
			child.stdin?.end();
		} catch {
			// ignore
		}

		await new Promise<void>((resolve) => {
			if (child.exitCode !== null) {
				resolve();
				return;
			}
			const sigtermTimer = setTimeout(() => {
				try {
					child.kill("SIGTERM");
				} catch {
					// ignore
				}
			}, 400);
			const sigkillTimer = setTimeout(() => {
				try {
					child.kill("SIGKILL");
				} catch {
					// ignore
				}
				resolve();
			}, 2500);
			child.once("exit", () => {
				clearTimeout(sigtermTimer);
				clearTimeout(sigkillTimer);
				resolve();
			});
		});

		this.child = null;
		this.rejectAll(new Error("Pi RPC transport stopped"));
	}

	private handleStdoutChunk(chunk: Buffer): void {
		this.stdoutBuf = Buffer.concat([this.stdoutBuf, chunk]);
		// Strict LF-only framing per Pi RPC protocol spec (never split on U+2028/U+2029)
		while (true) {
			const lfIndex = this.stdoutBuf.indexOf(0x0a);
			if (lfIndex === -1) break;
			let lineBuf = this.stdoutBuf.subarray(0, lfIndex);
			this.stdoutBuf = this.stdoutBuf.subarray(lfIndex + 1);
			if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
				lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
			}
			const line = lineBuf.toString("utf8").trim();
			if (!line) continue;
			this.handleJsonLine(line);
		}
	}

	private handleJsonLine(line: string): void {
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}

		if (record.type === "response") {
			const resp = record as unknown as RpcResponseFrame;
			if (resp.id && this.pending.has(resp.id)) {
				const entry = this.pending.get(resp.id)!;
				this.pending.delete(resp.id);
				clearTimeout(entry.timer);
				entry.resolve(resp);
			}
			return;
		}

		if (record.type === "extension_ui_request") {
			this.handleExtensionUiRequest(record as unknown as RpcExtensionUiRequest);
			return;
		}

		// Session event
		for (const listener of this.eventListeners) {
			try {
				listener(record as unknown as JsonAgentSessionEvent);
			} catch {
				// ignore listener error
			}
		}
	}

	private handleExtensionUiRequest(req: RpcExtensionUiRequest): void {
		// Headless workers cannot block waiting for a human dialog; respond safely.
		const methodsNeedingResponse = new Set(["select", "confirm", "input", "editor"]);
		if (!methodsNeedingResponse.has(req.method)) return;

		let response: Record<string, unknown>;
		if (req.method === "confirm") {
			response = { type: "extension_ui_response", id: req.id, confirmed: true };
		} else if (req.method === "select") {
			const first = req.options?.[0];
			response = first !== undefined
				? { type: "extension_ui_response", id: req.id, value: first }
				: { type: "extension_ui_response", id: req.id, cancelled: true };
		} else {
			response = { type: "extension_ui_response", id: req.id, cancelled: true };
		}
		this.writeRaw(response);
	}

	private writeRaw(payload: Record<string, unknown>): void {
		if (!this.child?.stdin || this.child.stdin.destroyed) return;
		this.child.stdin.write(`${JSON.stringify(payload)}\n`, "utf8");
	}

	private rejectAll(err: Error): void {
		for (const [id, entry] of this.pending) {
			clearTimeout(entry.timer);
			entry.reject(err);
			this.pending.delete(id);
		}
	}

	async send(command: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
		if (!this.child?.stdin || this.child.exitCode !== null) {
			throw this.exitError ?? new Error("Pi RPC process is not running");
		}
		const id = `req-${++this.reqSeq}`;
		const payload = { ...command, id };

		const response = await new Promise<RpcResponseFrame>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`RPC command "${String(command.type)}" timed out after ${timeoutMs}ms`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			this.writeRaw(payload);
		});

		if (!response.success) {
			throw new Error(response.error || `RPC command "${String(command.type)}" failed`);
		}
		return response.data ?? {};
	}

	async getState(): Promise<Record<string, unknown>> {
		return this.send({ type: "get_state" });
	}

	async setModel(provider: string, modelId: string): Promise<{ provider: string; id: string }> {
		const data = await this.send({ type: "set_model", provider, modelId });
		return {
			provider: String(data.provider ?? provider),
			id: String(data.id ?? modelId),
		};
	}

	async setThinkingLevel(level: string): Promise<void> {
		await this.send({ type: "set_thinking_level", level });
	}

	async setAutoRetry(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_retry", enabled });
	}

	async setAutoCompaction(enabled: boolean): Promise<void> {
		await this.send({ type: "set_auto_compaction", enabled });
	}

	async setSessionName(name: string): Promise<void> {
		await this.send({ type: "set_session_name", name });
	}

	async getAvailableModels(): Promise<Array<{ provider: string; id: string; name?: string }>> {
		const data = await this.send({ type: "get_available_models" });
		return (data.models as Array<{ provider: string; id: string; name?: string }>) ?? [];
	}

	async getLastAssistantText(): Promise<string> {
		const data = await this.send({ type: "get_last_assistant_text" });
		return typeof data.text === "string" ? data.text : "";
	}

	async getSessionStats(): Promise<Record<string, unknown>> {
		return this.send({ type: "get_session_stats" });
	}

	async switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
		const data = await this.send({ type: "switch_session", sessionPath });
		return { cancelled: Boolean(data.cancelled) };
	}

	async clone(): Promise<{ cancelled: boolean }> {
		const data = await this.send({ type: "clone" });
		return { cancelled: Boolean(data.cancelled) };
	}

	async abort(): Promise<void> {
		await this.send({ type: "abort" }, 15_000);
	}

	async prompt(message: string, streamingBehavior?: "steer" | "followUp"): Promise<string> {
		const cmd: Record<string, unknown> = { type: "prompt", message };
		if (streamingBehavior) {
			cmd.streamingBehavior = streamingBehavior;
		}
		const data = await this.send(cmd, 30_000);
		return String(data.disposition ?? "started");
	}

	async steer(message: string): Promise<string> {
		const data = await this.send({ type: "steer", message });
		return String(data.disposition ?? "queued");
	}

	async followUp(message: string): Promise<string> {
		const data = await this.send({ type: "follow_up", message });
		return String(data.disposition ?? "queued");
	}

	/**
	 * Send a prompt and wait until `agent_settled`, with automatic exponential backoff
	 * retry on rate limits (429/529/overloaded/transient network errors).
	 */
	async promptAndWaitWithRetry(
		message: string,
		options?: {
			timeoutMs?: number;
			maxRetries?: number;
			baseBackoffMs?: number;
			streamingBehavior?: "steer" | "followUp";
			onRetry?: (attempt: number, delayMs: number, reason: string) => void;
		},
	): Promise<{
		text: string;
		stopReason?: string;
		errorMessage?: string;
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
	}> {
		const timeoutMs = options?.timeoutMs ?? 10 * 60 * 1000;
		const maxRetries = options?.maxRetries ?? 3;
		const baseBackoffMs = options?.baseBackoffMs ?? 2000;

		let lastResult: {
			text: string;
			stopReason?: string;
			errorMessage?: string;
			usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
		} = {
			text: "",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
		};

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			const result = await this.runSinglePromptAndWait(
				attempt === 0 ? message : "Continue from where you left off and finish the task.",
				timeoutMs,
				attempt === 0 ? options?.streamingBehavior : undefined,
			);
			lastResult = result;

			const failed = result.stopReason === "error";
			if (!failed || !isRetryableError(result.errorMessage) || attempt === maxRetries) {
				return result;
			}

			const jitter = Math.floor(Math.random() * 500);
			const delayMs = Math.min(30_000, baseBackoffMs * 2 ** attempt + jitter);
			options?.onRetry?.(attempt + 1, delayMs, result.errorMessage ?? "rate limit");
			await new Promise((r) => setTimeout(r, delayMs));
		}

		return lastResult;
	}

	private async runSinglePromptAndWait(
		message: string,
		timeoutMs: number,
		streamingBehavior?: "steer" | "followUp",
	): Promise<{
		text: string;
		stopReason?: string;
		errorMessage?: string;
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; turns: number };
	}> {
		const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
		let lastText = "";
		let stopReason: string | undefined;
		let errorMessage: string | undefined;

		let settledResolve!: () => void;
		let settledReject!: (err: Error) => void;
		const settledPromise = new Promise<void>((resolve, reject) => {
			settledResolve = resolve;
			settledReject = reject;
		});

		const timer = setTimeout(() => {
			settledReject(new Error(`Worker turn timed out after ${timeoutMs}ms`));
		}, timeoutMs);

		const unsubEvent = this.onEvent((event) => {
			const ev = event as unknown as Record<string, unknown>;
			if (ev.type === "message_end") {
				const msg = ev.message as Record<string, unknown> | undefined;
				if (msg && msg.role === "assistant") {
					usage.turns += 1;
					const u = msg.usage as Record<string, unknown> | undefined;
					if (u) {
						usage.input += Number(u.input ?? 0);
						usage.output += Number(u.output ?? 0);
						usage.cacheRead += Number(u.cacheRead ?? 0);
						usage.cacheWrite += Number(u.cacheWrite ?? 0);
						const cost = u.cost as Record<string, unknown> | undefined;
						if (cost && typeof cost.total === "number") {
							usage.cost += cost.total;
						}
					}
					if (typeof msg.stopReason === "string") stopReason = msg.stopReason;
					if (typeof msg.errorMessage === "string") errorMessage = msg.errorMessage;
					const content = msg.content as Array<{ type?: string; text?: string }> | undefined;
					if (Array.isArray(content)) {
						const texts = content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text!);
						if (texts.length > 0) lastText = texts.join("\n");
					}
				}
			} else if (ev.type === "agent_settled") {
				settledResolve();
			}
		});

		const unsubExit = this.onExit(({ code, signal, stderr }) => {
			settledReject(new Error(`Worker exited unexpectedly during turn (code=${code}, signal=${signal}): ${stderr.slice(-300)}`));
		});

		try {
			const disposition = await this.prompt(message, streamingBehavior);
			if (disposition !== "handled") {
				await settledPromise;
			}
		} finally {
			clearTimeout(timer);
			unsubEvent();
			unsubExit();
		}

		if (!lastText && this.isRunning) {
			try {
				lastText = await this.getLastAssistantText();
			} catch {
				// ignore
			}
		}

		return { text: lastText, stopReason, errorMessage, usage };
	}
}
