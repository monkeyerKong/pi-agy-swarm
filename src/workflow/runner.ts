import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { BridgeServer } from "../core/bridge-server.ts";
import { PiRpcTransport } from "../core/rpc-transport.ts";
import { cleanupWorkspace, prepareWorkspace } from "../core/worktree.ts";
import type { WorkspaceMode } from "../types.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const RUNTIME_PY_PATH = path.join(PACKAGE_ROOT, "src", "workflow", "runtime.py");
const WORKER_BRIDGE_EXT_PATH = path.join(PACKAGE_ROOT, "extensions", "worker-bridge.ts");

interface WorkflowAgentSession {
	agentKey: string;
	conversationId: string;
	transport: PiRpcTransport;
	worktreePath?: string;
	branchName?: string;
	rootCwd: string;
	finishResult?: { received: boolean; value: unknown };
}

export interface WorkflowRunResult {
	ok: boolean;
	logs: string[];
	output: string;
	phases: string[];
	agents: Array<{ key: string; role: string; conversationId: string; status: string }>;
	error?: string;
}

export interface WorkflowModelResolver {
	resolveTierModel: (tier?: string) => { provider?: string; id: string } | null;
}

/**
 * TypeScript host for agy's `run_workflow` tool:
 * Runs Python 3.8+ scripts injecting `agent`, `parallel`, `pipeline`, `phase`,
 * `log`, `call_tool`, and `trajectory`, backed by Pi RPC child processes.
 */
export class WorkflowRunner {
	private bridge: BridgeServer;
	private activeRuns = new Map<
		string,
		{
			cwd: string;
			swarmDir: string;
			ctx: ExtensionToolContext;
			logs: string[];
			phases: string[];
			agentsMeta: Map<string, { key: string; role: string; conversationId: string; status: string }>;
			liveAgents: Map<string, WorkflowAgentSession>;
			trajectorySnapshot: Array<Record<string, unknown>>;
			onUpdate?: (summary: string) => void;
		}
	>();
	private finishResults = new Map<string, { received: boolean; value: unknown }>();
	private modelResolver: WorkflowModelResolver;
	private routesRegistered = false;

	constructor(bridge: BridgeServer, modelResolver: WorkflowModelResolver) {
		this.bridge = bridge;
		this.modelResolver = modelResolver;
	}

	private ensureRoutes(): void {
		if (this.routesRegistered) return;
		this.routesRegistered = true;

		this.bridge.register("/workflow/log", async (body) => {
			const run = this.activeRuns.get(String(body.runId));
			if (run) {
				const line = String(body.text ?? "");
				run.logs.push(line);
				run.onUpdate?.(line);
			}
			return { data: { ok: true } };
		});

		this.bridge.register("/workflow/phase", async (body) => {
			const run = this.activeRuns.get(String(body.runId));
			if (run) {
				const name = String(body.name ?? "");
				run.phases.push(name);
				run.logs.push(`[phase] ${name}`);
				run.onUpdate?.(`Phase: ${name}`);
			}
			return { data: { ok: true } };
		});

		this.bridge.register("/workflow/finish", async (body) => {
			const agentKey = String(body.agentKey ?? "");
			this.finishResults.set(agentKey, { received: true, value: body.result });
			return { data: { recorded: true } };
		});

		this.bridge.register("/workflow/call_tool", async (body) => {
			const run = this.activeRuns.get(String(body.runId));
			if (!run) throw new Error("Unknown workflow run");
			const toolName = String(body.name ?? "");
			const toolArgs = (body.args as Record<string, unknown>) ?? {};
			try {
				const res = await run.ctx.executeTool(toolName, toolArgs, { signal: run.ctx.signal });
				const text = res.content
					.filter((c): c is { type: "text"; text: string } => c.type === "text" && typeof c.text === "string")
					.map((c) => c.text)
					.join("\n");
				const denied = Boolean(res.isError && /blocked|denied|not approved/i.test(text));
				return {
					data: {
						isError: Boolean(res.isError),
						denied,
						output: text,
						error: res.isError ? text : undefined,
					},
				};
			} catch (err) {
				return {
					data: {
						isError: true,
						denied: false,
						output: "",
						error: err instanceof Error ? err.message : String(err),
					},
				};
			}
		});

		this.bridge.register("/workflow/trajectory", async (body) => {
			const run = this.activeRuns.get(String(body.runId));
			if (!run) return { data: { steps: [] } };
			let steps = [...run.trajectorySnapshot];
			const minIndex = typeof body.minIndex === "number" ? body.minIndex : undefined;
			const maxIndex = typeof body.maxIndex === "number" ? body.maxIndex : undefined;
			const types = Array.isArray(body.types) ? new Set(body.types.map(String)) : undefined;
			const tools = Array.isArray(body.tools) ? new Set(body.tools.map(String)) : undefined;
			const last = typeof body.last === "number" ? body.last : undefined;

			if (minIndex !== undefined) steps = steps.filter((s) => Number(s.index) >= minIndex);
			if (maxIndex !== undefined) steps = steps.filter((s) => Number(s.index) <= maxIndex);
			if (types) steps = steps.filter((s) => types.has(String(s.type)));
			if (tools) steps = steps.filter((s) => typeof s.tool === "string" && tools.has(s.tool));
			if (last !== undefined && last > 0) steps = steps.slice(-last);
			return { data: { steps } };
		});

		this.bridge.register("/workflow/agent_turn", async (body) => {
			const runId = String(body.runId);
			const run = this.activeRuns.get(runId);
			if (!run) throw new Error(`Unknown workflow run: ${runId}`);

			const agentKey = String(body.agentKey);
			const promptText = String(body.prompt ?? "");
			const standingPrompt = typeof body.standingPrompt === "string" ? body.standingPrompt : undefined;
			const schema = (body.schema as Record<string, unknown>) ?? { type: "string" };
			const role = typeof body.role === "string" ? body.role : promptText.split("\n")[0].slice(0, 48);
			const workspaceMode = (body.workspace as WorkspaceMode) || "inherit";
			const modelTier = typeof body.model === "string" ? body.model : undefined;
			const keepAlive = Boolean(body.keepAlive);

			if (!["inherit", "share", "branch"].includes(workspaceMode)) {
				throw new Error(`Invalid workspace mode "${workspaceMode}": expected inherit, share, or branch`);
			}

			let session = run.liveAgents.get(agentKey);
			if (!session) {
				const conversationId = `wf-${crypto.randomBytes(4).toString("hex")}`;
				const prepared = await prepareWorkspace({
					rootCwd: run.cwd,
					swarmDir: run.swarmDir,
					swarmId: runId,
					workerName: agentKey.replace(/[^a-z0-9_-]/gi, "-"),
					mode: workspaceMode,
				});

				const resolvedModel = this.modelResolver.resolveTierModel(modelTier);
				const systemNote = [
					"You are an execution agent inside a Python dynamic workflow.",
					standingPrompt ? `\nStanding Instructions:\n${standingPrompt}` : "",
					`\nRequired output JSON schema for your \`finish\` tool:\n${JSON.stringify(schema, null, 2)}`,
					"\nYou MUST call the `finish` tool with a `result` value matching this schema before ending your turn.",
				].join("\n");

				const existingNoProxy = process.env.NO_PROXY || process.env.no_proxy || "";
				const mergedNoProxy = Array.from(
					new Set([...existingNoProxy.split(",").map((s) => s.trim()).filter(Boolean), "127.0.0.1", "localhost"]),
				).join(",");

				const transport = new PiRpcTransport({
					cwd: prepared.cwd,
					provider: resolvedModel?.provider,
					model: resolvedModel?.id,
					env: {
						PI_SWARM_BRIDGE_URL: this.bridge.url,
						PI_SWARM_BRIDGE_TOKEN: this.bridge.token,
						PI_SWARM_WORKFLOW_FINISH: "1",
						PI_SWARM_WORKFLOW_AGENT_KEY: agentKey,
						PI_SWARM_WORKFLOW_SCHEMA: JSON.stringify(schema),
						NO_PROXY: mergedNoProxy,
						no_proxy: mergedNoProxy,
					},
					args: [
						"--no-session",
						"--append-system-prompt",
						systemNote,
						"-ne",
						"-e",
						WORKER_BRIDGE_EXT_PATH,
						"--no-approve",
					],
				});

				await transport.start();
				await transport.setAutoRetry(true).catch(() => {});

				session = {
					agentKey,
					conversationId,
					transport,
					worktreePath: prepared.worktreePath,
					branchName: prepared.branchName,
					rootCwd: run.cwd,
				};
				run.liveAgents.set(agentKey, session);
				run.agentsMeta.set(agentKey, { key: agentKey, role, conversationId, status: "running" });
				run.onUpdate?.(`Started workflow agent: ${role}`);
			}

			this.finishResults.delete(agentKey);

			const turnPrompt = [
				promptText,
				"",
				`Remember: call the \`finish\` tool with \`result\` conforming to JSON schema: ${JSON.stringify(schema)}`,
			].join("\n");

			try {
				const turnRes = await session.transport.promptAndWaitWithRetry(turnPrompt, {
					maxRetries: 2,
				});

				let recorded = this.finishResults.get(agentKey);
				if (!recorded?.received) {
					// Give the agent one nudge to call `finish` cleanly if it replied in plain text
					await session.transport.promptAndWaitWithRetry(
						`You ended your turn without calling the \`finish\` tool. Please call \`finish\` NOW with your final \`result\` matching ${JSON.stringify(schema)}.`,
						{ maxRetries: 1 },
					);
					recorded = this.finishResults.get(agentKey);
				}

				let finalValue: unknown;
				if (recorded?.received) {
					finalValue = recorded.value;
				} else if (schema.type === "string" && turnRes.text.trim()) {
					// Graceful fallback for simple string schemas
					finalValue = turnRes.text.trim();
				} else {
					throw new Error(
						`Workflow agent "${role}" ended without calling the required \`finish\` tool matching schema ${JSON.stringify(schema)}.`,
					);
				}

				const meta = run.agentsMeta.get(agentKey);
				if (meta) meta.status = keepAlive ? "idle" : "done";

				if (!keepAlive) {
					await this.closeAgentSession(run, agentKey);
				}

				return {
					data: {
						conversationId: session.conversationId,
						result: finalValue,
					},
				};
			} catch (err) {
				const meta = run.agentsMeta.get(agentKey);
				if (meta) meta.status = "failed";
				if (!keepAlive) {
					await this.closeAgentSession(run, agentKey);
				}
				throw err;
			}
		});

		this.bridge.register("/workflow/agent_close", async (body) => {
			const run = this.activeRuns.get(String(body.runId));
			if (run) {
				await this.closeAgentSession(run, String(body.agentKey));
			}
			return { data: { closed: true } };
		});
	}

	private async closeAgentSession(
		run: { liveAgents: Map<string, WorkflowAgentSession> },
		agentKey: string,
	): Promise<void> {
		const sess = run.liveAgents.get(agentKey);
		if (!sess) return;
		run.liveAgents.delete(agentKey);
		await sess.transport.stop().catch(() => {});
		if (sess.worktreePath) {
			await cleanupWorkspace({
				rootCwd: sess.rootCwd,
				worktreePath: sess.worktreePath,
				branchName: sess.branchName,
			});
		}
	}

	private buildTrajectorySnapshot(ctx: ExtensionToolContext): Array<Record<string, unknown>> {
		const branch = ctx.sessionManager.getBranch();
		const steps: Array<Record<string, unknown>> = [];
		branch.forEach((entry, idx) => {
			if (entry.type !== "message") return;
			const msg = entry.message as unknown as Record<string, unknown>;
			const role = String(msg.role ?? "");
			if (role === "user") {
				const content = msg.content;
				const text =
					typeof content === "string"
						? content
						: Array.isArray(content)
							? content
									.filter((c: Record<string, unknown>) => c.type === "text")
									.map((c: Record<string, unknown>) => String(c.text ?? ""))
									.join("\n")
							: "";
				steps.push({ index: idx, type: "USER_INPUT", status: "DONE", text });
			} else if (role === "assistant") {
				const content = Array.isArray(msg.content) ? msg.content : [];
				const text = content
					.filter((c: Record<string, unknown>) => c.type === "text")
					.map((c: Record<string, unknown>) => String(c.text ?? ""))
					.join("\n");
				steps.push({ index: idx, type: "PLANNER_RESPONSE", status: "DONE", text });
			} else if (role === "toolResult") {
				const content = Array.isArray(msg.content) ? msg.content : [];
				const out = content
					.filter((c: Record<string, unknown>) => c.type === "text")
					.map((c: Record<string, unknown>) => String(c.text ?? ""))
					.join("\n")
					.slice(0, 200_000);
				steps.push({
					index: idx,
					type: "GENERIC",
					status: msg.isError ? "ERROR" : "DONE",
					tool: String(msg.toolName ?? ""),
					output: out,
				});
			}
		});
		return steps;
	}

	async runScript(params: {
		script?: string;
		scriptPath?: string;
		args?: Record<string, unknown>;
		cwd: string;
		swarmDir: string;
		ctx: ExtensionToolContext;
		signal?: AbortSignal;
		onUpdate?: (summary: string) => void;
	}): Promise<WorkflowRunResult> {
		this.ensureRoutes();
		await this.bridge.start();

		const runId = `wf-${crypto.randomBytes(4).toString("hex")}`;
		let tempScriptFile: string | null = null;
		let effectiveScriptPath = params.scriptPath;

		if (!effectiveScriptPath) {
			if (!params.script) {
				throw new Error("run_workflow requires either `Script` or `ScriptPath`.");
			}
			const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-wf-"));
			tempScriptFile = path.join(tmpDir, "workflow.py");
			await fs.writeFile(tempScriptFile, params.script, "utf8");
			effectiveScriptPath = tempScriptFile;
		} else if (!path.isAbsolute(effectiveScriptPath)) {
			effectiveScriptPath = path.resolve(params.cwd, effectiveScriptPath);
		}

		const runState = {
			cwd: params.cwd,
			swarmDir: params.swarmDir,
			ctx: params.ctx,
			logs: [] as string[],
			phases: [] as string[],
			agentsMeta: new Map<string, { key: string; role: string; conversationId: string; status: string }>(),
			liveAgents: new Map<string, WorkflowAgentSession>(),
			trajectorySnapshot: this.buildTrajectorySnapshot(params.ctx),
			onUpdate: params.onUpdate,
		};
		this.activeRuns.set(runId, runState);

		const pythonBin = process.env.PI_SWARM_PYTHON || "python3";
		let outputBuf = "";
		let exitCode: number | null = null;

		try {
			exitCode = await new Promise<number | null>((resolve, reject) => {
				const child = spawn(pythonBin, [RUNTIME_PY_PATH, effectiveScriptPath!], {
					cwd: params.cwd,
					env: {
						...process.env,
						PYTHONUNBUFFERED: "1",
						PI_SWARM_BRIDGE_URL: this.bridge.url,
						PI_SWARM_BRIDGE_TOKEN: this.bridge.token,
						PI_WORKFLOW_RUN_ID: runId,
						PI_WORKFLOW_ARGS: JSON.stringify(params.args ?? {}),
						PI_WORKFLOW_WORKSPACES: JSON.stringify([params.cwd]),
						PI_WORKFLOW_CONVERSATION_ID: params.ctx.sessionManager.getSessionId() ?? "",
						PI_WORKFLOW_STEP_INDEX: String(params.ctx.sessionManager.getBranch().length),
					},
					stdio: ["ignore", "pipe", "pipe"],
				});

				child.stdout?.on("data", (d: Buffer) => {
					outputBuf += d.toString("utf8");
				});
				child.stderr?.on("data", (d: Buffer) => {
					outputBuf += d.toString("utf8");
				});

				const onAbort = () => {
					try {
						child.kill("SIGTERM");
					} catch {
						// ignore
					}
				};
				params.signal?.addEventListener("abort", onAbort, { once: true });

				child.once("error", (err) => {
					params.signal?.removeEventListener("abort", onAbort);
					reject(err);
				});
				child.once("exit", (code) => {
					params.signal?.removeEventListener("abort", onAbort);
					resolve(code);
				});
			});
		} finally {
			// Ensure every live workflow agent is cleaned up
			for (const key of Array.from(runState.liveAgents.keys())) {
				await this.closeAgentSession(runState, key);
			}
			this.activeRuns.delete(runId);
			if (tempScriptFile) {
				await fs.rm(path.dirname(tempScriptFile), { recursive: true, force: true }).catch(() => {});
			}
		}

		const ok = exitCode === 0;
		return {
			ok,
			logs: runState.logs,
			output: outputBuf.trim(),
			phases: runState.phases,
			agents: Array.from(runState.agentsMeta.values()),
			error: ok ? undefined : `Workflow script exited with code ${exitCode}`,
		};
	}
}
