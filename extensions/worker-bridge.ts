/**
 * Lightweight Pi Extension auto-loaded inside Swarm Worker & Workflow Agent RPC subprocesses.
 * Connects back to the Coordinator's BridgeServer over localhost (or SSH -R tunnel) so workers
 * can participate natively on the shared message board, read/write the blackboard (respecting
 * updater-exclusive lock), spawn scoped helper workers, and call `finish` in run_workflow.
 */

import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

async function callBridge(endpoint: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
	const baseUrl = process.env.PI_SWARM_BRIDGE_URL;
	const token = process.env.PI_SWARM_BRIDGE_TOKEN;
	if (!baseUrl || !token) {
		throw new Error("Swarm bridge environment variables are not configured for this worker.");
	}
	const resp = await fetch(`${baseUrl}${endpoint}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify(payload),
	});
	const json = (await resp.json()) as { ok: boolean; data?: Record<string, unknown>; error?: string };
	if (!resp.ok || !json.ok) {
		throw new Error(json.error || `Bridge call ${endpoint} failed with HTTP ${resp.status}`);
	}
	return json.data ?? {};
}

export default function (pi: ExtensionAPI) {
	const workerName = process.env.PI_SWARM_WORKER_NAME;
	const workerRole = process.env.PI_SWARM_WORKER_ROLE || "worker";
	const workflowFinishMode = process.env.PI_SWARM_WORKFLOW_FINISH === "1";

	if (!workerName && !workflowFinishMode) {
		return;
	}

	// Register `finish` tool for Python run_workflow schema-validated agents
	if (workflowFinishMode) {
		let parsedSchema: Record<string, unknown> = { type: "string" };
		try {
			if (process.env.PI_SWARM_WORKFLOW_SCHEMA) {
				parsedSchema = JSON.parse(process.env.PI_SWARM_WORKFLOW_SCHEMA) as Record<string, unknown>;
			}
		} catch {
			parsedSchema = { type: "string" };
		}

		pi.registerTool({
			name: "finish",
			label: "Finish Workflow Turn",
			description:
				"Submit your final structured result for this workflow turn. You MUST call this tool before ending your turn.",
			promptSnippet: "Return the final structured result matching the required JSON schema",
			promptGuidelines: [
				"Always call finish with a `result` value conforming to the required JSON schema before ending your turn.",
			],
			parameters: Type.Object({
				result: Type.Unsafe<unknown>(parsedSchema),
			}),
			async execute(_toolCallId, params) {
				const agentKey = process.env.PI_SWARM_WORKFLOW_AGENT_KEY || workerName || "workflow-agent";
				await callBridge("/workflow/finish", {
					agentKey,
					result: params.result,
				});
				return {
					content: [{ type: "text", text: `Workflow finish recorded: ${JSON.stringify(params.result)}` }],
					details: { result: params.result },
					terminate: true,
				};
			},
		});
	}

	if (!workerName) {
		return;
	}

	pi.registerTool({
		name: "swarm_post",
		label: "Swarm Post",
		description:
			"Post a message to the shared swarm message board. Mention peers with @name or @all, or report to @coordinator.",
		promptSnippet: "Post updates or @mentions on the shared swarm message board",
		parameters: Type.Object({
			content: Type.String({ description: "Message content (include @mentions to wake waiting members)" }),
			channel: Type.Optional(Type.String({ description: "Channel name (default: general)" })),
		}),
		async execute(_toolCallId, params) {
			const data = await callBridge("/swarm/post", {
				from: workerName,
				role: workerRole,
				content: params.content,
				channel: params.channel ?? "general",
			});
			return {
				content: [{ type: "text", text: `Posted message #${data.seq ?? "?"} to #${params.channel ?? "general"}.` }],
				details: data,
			};
		},
	});

	pi.registerTool({
		name: "swarm_read_board",
		label: "Swarm Read Board",
		description: "Read recent messages from the shared swarm message board.",
		promptSnippet: "Read recent swarm board messages",
		parameters: Type.Object({
			channel: Type.Optional(Type.String({ description: "Optional channel filter (default: all)" })),
			limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: "Max messages to return (default 25)" })),
		}),
		async execute(_toolCallId, params) {
			const data = await callBridge("/swarm/read_board", {
				channel: params.channel,
				limit: params.limit ?? 25,
			});
			return {
				content: [{ type: "text", text: String(data.formatted ?? "(empty)") }],
				details: data,
			};
		},
	});

	pi.registerTool({
		name: "swarm_blackboard",
		label: "Swarm Blackboard",
		description:
			"Read or update the shared swarm blackboard (.swarm_blackboard_*.md). Writing is restricted exclusively to the designated updater role.",
		promptSnippet: "Read or (if updater) update the shared swarm blackboard",
		parameters: Type.Object({
			action: StringEnum(["read", "write", "append"] as const),
			content: Type.Optional(Type.String({ description: "Content to write or append (required for write/append)" })),
		}),
		async execute(_toolCallId, params) {
			const data = await callBridge("/swarm/blackboard", {
				actor: workerName,
				role: workerRole,
				action: params.action,
				content: params.content,
			});
			if (params.action === "read") {
				return {
					content: [{ type: "text", text: String(data.content ?? "") || "(blackboard empty)" }],
					details: data,
				};
			}
			return {
				content: [{ type: "text", text: String(data.message ?? "Blackboard updated.") }],
				details: data,
			};
		},
	});

	pi.registerTool({
		name: "swarm_status",
		label: "Swarm Status",
		description: "Inspect the current swarm roster, worker states, models, and DAG status.",
		promptSnippet: "Inspect swarm worker states and DAG progress",
		parameters: Type.Object({}),
		async execute() {
			const data = await callBridge("/swarm/status", { actor: workerName });
			return {
				content: [{ type: "text", text: String(data.formatted ?? JSON.stringify(data)) }],
				details: data,
			};
		},
	});

	pi.registerTool({
		name: "swarm_add",
		label: "Swarm Add Helper",
		description:
			"Spawn a helper worker owned by you. Its brief is posted on the board as you, and it should report back to you by @name.",
		promptSnippet: "Spawn a scoped helper worker for your task",
		parameters: Type.Object({
			name: Type.String({ description: "Lowercase roster name (<=24 chars, [a-z0-9_-])" }),
			brief: Type.String({ description: "Helper assignment: ownership and definition of done" }),
			role: Type.Optional(
				StringEnum(["worker", "updater", "synthesizer", "verifier", "critic", "narrator", "monitor"] as const),
			),
			workspace: Type.Optional(StringEnum(["inherit", "share", "branch"] as const)),
			model: Type.Optional(Type.String({ description: "Optional model name (defaults to coordinator/current model)" })),
			fork: Type.Optional(Type.String({ description: "Optional roster member to fork conversation from" })),
		}),
		async execute(_toolCallId, params) {
			const data = await callBridge("/swarm/add", {
				owner: workerName,
				name: params.name,
				brief: params.brief,
				role: params.role ?? "worker",
				workspace: params.workspace ?? "inherit",
				model: params.model,
				fork: params.fork,
			});
			return {
				content: [{ type: "text", text: String(data.message ?? "Helper spawned.") }],
				details: data,
			};
		},
	});
}
