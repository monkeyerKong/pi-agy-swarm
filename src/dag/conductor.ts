import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyTask } from "../core/classifier.ts";
import type { SwarmManager } from "../core/manager.ts";
import type {
	DagRunState,
	DagStageSpec,
	DagTemplateSpec,
	StageRunRecord,
	WorkerRole,
	WorkspaceMode,
} from "../types.ts";
import { sanitizeWorkerBaseName } from "../utils/names.ts";
import { evaluateLoopCondition, extractBoxedVerdict, interpolateTemplate } from "../utils/verdict.ts";
import { parseYaml } from "../utils/yaml.ts";

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const BUILTIN_TEMPLATES_DIR = path.join(PACKAGE_ROOT, "templates");

export async function listBuiltinTemplates(): Promise<Array<{ name: string; path: string; description?: string }>> {
	try {
		const entries = await fs.readdir(BUILTIN_TEMPLATES_DIR, { withFileTypes: true });
		const out: Array<{ name: string; path: string; description?: string }> = [];
		for (const e of entries) {
			if (!e.isFile() || (!e.name.endsWith(".yaml") && !e.name.endsWith(".yml"))) continue;
			const full = path.join(BUILTIN_TEMPLATES_DIR, e.name);
			try {
				const raw = await fs.readFile(full, "utf8");
				const parsed = parseYaml<DagTemplateSpec>(raw);
				out.push({
					name: parsed.name || e.name.replace(/\.ya?ml$/, ""),
					path: full,
					description: parsed.description,
				});
			} catch {
				out.push({ name: e.name.replace(/\.ya?ml$/, ""), path: full });
			}
		}
		return out;
	} catch {
		return [];
	}
}

export async function loadDagTemplate(templateRef: string, cwd: string): Promise<DagTemplateSpec> {
	// 1) If it looks like inline YAML (contains newlines and "stages:")
	if (templateRef.includes("\n") && templateRef.includes("stages:")) {
		return validateDagTemplate(parseYaml<DagTemplateSpec>(templateRef));
	}

	// 2) Try explicit path (relative to cwd or absolute)
	const candidates = [
		path.isAbsolute(templateRef) ? templateRef : path.resolve(cwd, templateRef),
		path.join(BUILTIN_TEMPLATES_DIR, templateRef),
		path.join(BUILTIN_TEMPLATES_DIR, `${templateRef}.yaml`),
		path.join(BUILTIN_TEMPLATES_DIR, `${templateRef}.yml`),
	];

	for (const candidate of candidates) {
		try {
			const content = await fs.readFile(candidate, "utf8");
			const parsed = parseYaml<DagTemplateSpec>(content);
			return validateDagTemplate(parsed);
		} catch {
			// try next
		}
	}

	throw new Error(
		`DAG template not found: "${templateRef}". Pass a YAML file path, inline YAML, or a built-in template name (build-verify-loop, research-synthesize, parallel-shards-merge).`,
	);
}

export function validateDagTemplate(spec: DagTemplateSpec): DagTemplateSpec {
	if (!spec || typeof spec !== "object") {
		throw new Error("Invalid DAG template: expected YAML object.");
	}
	if (!Array.isArray(spec.stages) || spec.stages.length === 0) {
		throw new Error("Invalid DAG template: `stages` must be a non-empty array.");
	}

	const ids = new Set<string>();
	for (const st of spec.stages) {
		if (!st.id || typeof st.id !== "string") {
			throw new Error("Each DAG stage must have a string `id`.");
		}
		if (ids.has(st.id)) {
			throw new Error(`Duplicate stage id "${st.id}" in DAG template.`);
		}
		ids.add(st.id);
		if (!st.prompt || typeof st.prompt !== "string") {
			throw new Error(`Stage "${st.id}" is missing a \`prompt\`.`);
		}
	}

	for (const st of spec.stages) {
		for (const dep of st.depends_on ?? []) {
			if (!ids.has(dep)) {
				throw new Error(`Stage "${st.id}" depends_on unknown stage "${dep}".`);
			}
		}
		if (st.loop_to && !ids.has(st.loop_to)) {
			throw new Error(`Stage "${st.id}" has loop_to unknown stage "${st.loop_to}".`);
		}
	}

	// Check for illegal cycles in depends_on (Kahn's algorithm)
	const inDegree = new Map<string, number>();
	const adj = new Map<string, string[]>();
	for (const st of spec.stages) {
		inDegree.set(st.id, (st.depends_on ?? []).length);
		adj.set(st.id, []);
	}
	for (const st of spec.stages) {
		for (const dep of st.depends_on ?? []) {
			adj.get(dep)!.push(st.id);
		}
	}
	const queue = Array.from(inDegree.entries())
		.filter(([, d]) => d === 0)
		.map(([id]) => id);
	let visited = 0;
	while (queue.length > 0) {
		const curr = queue.shift()!;
		visited++;
		for (const next of adj.get(curr) ?? []) {
			const d = (inDegree.get(next) ?? 1) - 1;
			inDegree.set(next, d);
			if (d === 0) queue.push(next);
		}
	}
	if (visited !== spec.stages.length) {
		throw new Error("DAG `depends_on` contains a cycle! Use `loop_to` + `loop_condition` for iterative loops.");
	}

	return spec;
}

/**
 * Compute all stage IDs reachable forward from `startId` via `depends_on` (inclusive of startId).
 * Used when `loop_to` triggers so upstream target + all downstream stages reset cleanly for the next iteration.
 */
function collectResetSubgraph(stages: DagStageSpec[], startId: string): Set<string> {
	const children = new Map<string, string[]>();
	for (const st of stages) children.set(st.id, []);
	for (const st of stages) {
		for (const dep of st.depends_on ?? []) {
			children.get(dep)!.push(st.id);
		}
	}
	const visited = new Set<string>([startId]);
	const q = [startId];
	while (q.length > 0) {
		const curr = q.shift()!;
		for (const nxt of children.get(curr) ?? []) {
			if (!visited.has(nxt)) {
				visited.add(nxt);
				q.push(nxt);
			}
		}
	}
	return visited;
}

/**
 * Multi-Stage YAML DAG Conductor replicating agy's Conductor:
 * - Parallel execution of stages whose `depends_on` are completed
 * - `{stage_artifact.X}` & `{stage_artifact_path.X}` interpolation across stages
 * - `\boxed{Correct}` verdict extraction & `loop_to` / `loop_condition` / `max_iterations` retry loops
 * - Automatic task classification (Build/Artifact/Message) and scale tier enforcement
 */
export class DagConductor {
	private manager: SwarmManager;

	constructor(manager: SwarmManager) {
		this.manager = manager;
	}

	async run(params: {
		template: DagTemplateSpec;
		goal: string;
		signal?: AbortSignal;
		onProgress?: (state: DagRunState) => void;
	}): Promise<DagRunState> {
		const { template, goal, signal, onProgress } = params;
		const classification = classifyTask(goal, template.task_type);

		this.manager.setGoal(goal, classification.category);
		if (template.tier || template.target_spawns || template.max_concurrency) {
			this.manager.applyTier(template.tier ?? "small", {
				targetSpawns: template.target_spawns,
				maxConcurrency: template.max_concurrency,
			});
		}

		const runId = `dag-${crypto.randomBytes(3).toString("hex")}`;
		const stageRecords: Record<string, StageRunRecord> = {};
		const edges: DagRunState["edges"] = [];

		for (const st of template.stages) {
			stageRecords[st.id] = {
				id: st.id,
				name: st.name || st.id,
				role: st.role || "worker",
				dependsOn: [...(st.depends_on ?? [])],
				status: "pending",
				iteration: 0,
				workerNames: [],
				artifactName: st.artifact_name || st.id,
				loopTo: st.loop_to,
				loopCondition: st.loop_condition,
				maxIterations: st.max_iterations ?? 3,
			};
			for (const dep of st.depends_on ?? []) {
				edges.push({ from: dep, to: st.id, kind: "depends_on" });
			}
			if (st.loop_to) {
				edges.push({ from: st.id, to: st.loop_to, kind: "loop_to" });
			}
		}

		const dagState: DagRunState = {
			runId,
			templateName: template.name,
			goal,
			status: "running",
			startedAt: Date.now(),
			stages: stageRecords,
			artifacts: {},
			artifactFiles: {},
			edges,
		};

		const publish = () => {
			this.manager.setDagState(dagState);
			onProgress?.(dagState);
		};
		publish();

		await this.manager.board.post({
			from: "coordinator",
			role: "coordinator",
			content: `Started DAG \`${template.name}\` (${runId}) for goal: ${goal}\nTask Type: ${classification.category} (default workspace: ${classification.defaultWorkspace})\nStages: ${template.stages.map((s) => s.id).join(" → ")}`,
		});

		const stageSpecById = new Map(template.stages.map((s) => [s.id, s]));
		const inFlight = new Map<string, Promise<{ stageId: string; error?: string }>>();
		const maxStageConcurrency = template.max_concurrency ?? 4;

		try {
			while (true) {
				if (signal?.aborted) {
					dagState.status = "aborted";
					dagState.finishedAt = Date.now();
					publish();
					return dagState;
				}

				// Find all pending stages whose depends_on are all completed
				const readyStages = template.stages.filter((st) => {
					const rec = dagState.stages[st.id];
					if (rec.status !== "pending") return false;
					return (st.depends_on ?? []).every((dep) => dagState.stages[dep].status === "completed");
				});

				// Launch ready stages up to concurrency cap
				for (const st of readyStages) {
					if (inFlight.size >= maxStageConcurrency) break;
					const rec = dagState.stages[st.id];
					rec.status = "running";
					rec.iteration += 1;
					rec.startedAt = Date.now();
					rec.error = undefined;
					publish();

					const promise = this.executeStage(st, rec, dagState, classification.defaultWorkspace)
						.then(() => ({ stageId: st.id }))
						.catch((err: unknown) => ({
							stageId: st.id,
							error: err instanceof Error ? err.message : String(err),
						}));
					inFlight.set(st.id, promise);
				}

				if (inFlight.size === 0) {
					// Check if any stages remain uncompleted
					const allDone = Object.values(dagState.stages).every(
						(s) => s.status === "completed" || s.status === "skipped",
					);
					const anyFailed = Object.values(dagState.stages).some((s) => s.status === "failed");
					dagState.status = anyFailed ? "failed" : allDone ? "completed" : "failed";
					if (!allDone && !anyFailed) {
						dagState.error = "DAG stalled: remaining stages have unsatisfied dependencies.";
					}
					dagState.finishedAt = Date.now();
					publish();
					break;
				}

				// Wait for the next stage completion
				const settled = await Promise.race(inFlight.values());
				inFlight.delete(settled.stageId);

				const st = stageSpecById.get(settled.stageId)!;
				const rec = dagState.stages[settled.stageId];

				if (settled.error) {
					rec.status = "failed";
					rec.error = settled.error;
					rec.finishedAt = Date.now();
					dagState.status = "failed";
					dagState.error = `Stage "${st.id}" failed: ${settled.error}`;
					publish();
					// Wait for any other in-flight stages to settle cleanly before exiting
					await Promise.allSettled(inFlight.values());
					dagState.finishedAt = Date.now();
					publish();
					return dagState;
				}

				rec.status = "completed";
				rec.finishedAt = Date.now();

				// Evaluate loop_to / loop_condition (e.g., verifier verdict != Correct -> loop back to implement)
				const artifactContent = dagState.artifacts[rec.artifactName] ?? "";
				if (st.loop_to && st.loop_condition) {
					const shouldLoop = evaluateLoopCondition(st.loop_condition, artifactContent, rec.verdict ?? null);
					const maxIter = st.max_iterations ?? 3;
					if (shouldLoop) {
						if (rec.iteration < maxIter) {
							await this.manager.board.post({
								from: "coordinator",
								role: "coordinator",
								stageId: st.id,
								content: `DAG loop triggered on stage \`${st.id}\` (iteration ${rec.iteration}/${maxIter}, verdict=${rec.verdict ?? "none"}, condition=\`${st.loop_condition}\`). Looping back to \`${st.loop_to}\`.`,
							});
							const resetSet = collectResetSubgraph(template.stages, st.loop_to);
							for (const resetId of resetSet) {
								if (inFlight.has(resetId)) continue;
								const r = dagState.stages[resetId];
								r.status = "pending";
								r.error = undefined;
							}
						} else {
							await this.manager.board.post({
								from: "coordinator",
								role: "coordinator",
								stageId: st.id,
								content: `DAG stage \`${st.id}\` reached max_iterations (${maxIter}) while condition \`${st.loop_condition}\` still held (verdict=${rec.verdict ?? "none"}). Stopping loop.`,
							});
						}
					}
				}

				publish();
			}
		} catch (err) {
			dagState.status = "failed";
			dagState.error = err instanceof Error ? err.message : String(err);
			dagState.finishedAt = Date.now();
			publish();
		}

		await this.manager.board.post({
			from: "coordinator",
			role: "coordinator",
			content: `DAG \`${template.name}\` finished with status **${dagState.status}**. Artifacts: ${Object.keys(dagState.artifacts).join(", ") || "(none)"}`,
		});

		return dagState;
	}

	private async executeStage(
		spec: DagStageSpec,
		rec: StageRunRecord,
		dagState: DagRunState,
		defaultWorkspace: WorkspaceMode,
	): Promise<void> {
		const blackboardContent = await this.manager.blackboard.read();
		const role: WorkerRole = spec.role || "worker";

		// Determine workspace: readers/verifiers/critics/updaters default to inherit unless explicitly set
		const readOnlyRoles: WorkerRole[] = ["updater", "verifier", "critic", "narrator", "monitor"];
		const workspace: WorkspaceMode =
			spec.workspace ?? (readOnlyRoles.includes(role) ? "inherit" : defaultWorkspace);

		const shardTasks =
			spec.tasks && spec.tasks.length > 0
				? spec.tasks.map((t) =>
						interpolateTemplate(t, {
							goal: dagState.goal,
							blackboard: blackboardContent,
							blackboardPath: this.manager.blackboard.filePath,
							iteration: rec.iteration,
							stageArtifacts: dagState.artifacts,
							stageArtifactPaths: dagState.artifactFiles,
						}),
					)
				: undefined;

		const prompt = interpolateTemplate(spec.prompt, {
			goal: dagState.goal,
			blackboard: blackboardContent,
			blackboardPath: this.manager.blackboard.filePath,
			iteration: rec.iteration,
			stageArtifacts: dagState.artifacts,
			stageArtifactPaths: dagState.artifactFiles,
		});

		const baseName = sanitizeWorkerBaseName(`${spec.id}-r${rec.iteration}`);
		const workers = await this.manager.addWorkers({
			name: baseName,
			brief: prompt,
			role,
			workspace,
			model: spec.model,
			tools: spec.tools,
			remote: spec.remote,
			n: shardTasks ? undefined : spec.count,
			tasks: shardTasks,
			stageId: spec.id,
			iteration: rec.iteration,
			channel: `stage-${spec.id}`,
		});

		rec.workerNames = workers.map((w) => w.name);
		this.manager.setDagState(dagState);

		// Wait for all workers spawned for this stage
		const timeoutMs = spec.timeout_ms ?? 10 * 60 * 1000;
		const finished = await Promise.all(
			workers.map((w) => this.manager.waitForWorker(w.name, timeoutMs)),
		);

		// Aggregate stage outputs into canonical artifact file
		const combinedOutput =
			finished.length === 1
				? finished[0].lastSummary || "(no output)"
				: finished
						.map((w, idx) => `## Shard ${idx + 1}: @${w.name}\n\n${w.lastSummary || "(no output)"}`)
						.join("\n\n---\n\n");

		const artifactPath = path.join(this.manager.artifactsDir, `${rec.artifactName}.md`);
		await fs.writeFile(artifactPath, combinedOutput, "utf8");

		dagState.artifacts[rec.artifactName] = combinedOutput;
		dagState.artifactFiles[rec.artifactName] = artifactPath;
		rec.artifactPath = artifactPath;
		rec.outputPreview = combinedOutput.slice(0, 600);

		// Extract verdict (if multiple verifiers, require all to be Correct; otherwise take last verdict)
		const verdicts = finished.map((w) => extractBoxedVerdict(w.lastSummary || "")).filter((v): v is string => v !== null);
		if (verdicts.length > 0) {
			const anyIncorrect = verdicts.find((v) => !/^(correct|pass|passed|approved|ok|true|yes)$/i.test(v));
			rec.verdict = anyIncorrect ?? verdicts[verdicts.length - 1];
		} else {
			rec.verdict = null;
		}
	}
}
