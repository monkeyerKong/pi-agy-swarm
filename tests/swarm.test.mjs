import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createRequire } from "node:module";

// Load TypeScript modules via Pi's jiti (exact same loader Pi uses at runtime)
const req = createRequire("/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/package.json");
const { createJiti } = req("jiti");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/index.js",
		"@earendil-works/pi-ai": "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js",
		"@earendil-works/pi-tui": "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js",
		typebox: "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
	},
});

const verdictMod = await jiti.import("../src/utils/verdict.ts");
const namesMod = await jiti.import("../src/utils/names.ts");
const yamlMod = await jiti.import("../src/utils/yaml.ts");
const classifierMod = await jiti.import("../src/core/classifier.ts");
const boardMod = await jiti.import("../src/core/board.ts");
const blackboardMod = await jiti.import("../src/core/blackboard.ts");
const worktreeMod = await jiti.import("../src/core/worktree.ts");
const rpcMod = await jiti.import("../src/core/rpc-transport.ts");
const dagMod = await jiti.import("../src/dag/conductor.ts");
const bridgeMod = await jiti.import("../src/core/bridge-server.ts");
const webMod = await jiti.import("../src/ui/web-server.ts");
const managerMod = await jiti.import("../src/core/manager.ts");
const workflowMod = await jiti.import("../src/workflow/runner.ts");

describe("Verdict, Loop Condition, and Template Interpolation", () => {
	it("extracts nested \\boxed{...} verdicts and evaluates loop conditions", () => {
		assert.equal(verdictMod.extractBoxedVerdict("Checks passed.\n\\boxed{Correct}"), "Correct");
		assert.equal(verdictMod.extractBoxedVerdict("First \\boxed{Incorrect} then \\boxed{Correct}"), "Correct");
		assert.equal(verdictMod.extractBoxedVerdict("Math \\boxed{a + {b}}"), "a + {b}");
		assert.equal(verdictMod.isBoxedCorrect("All good \\boxed{Correct}"), true);
		assert.equal(verdictMod.isBoxedCorrect("Failed \\boxed{Incorrect}"), false);

		assert.equal(verdictMod.evaluateLoopCondition("not_boxed_correct", "bad \\boxed{Incorrect}", "Incorrect"), true);
		assert.equal(verdictMod.evaluateLoopCondition("not_boxed_correct", "ok \\boxed{Correct}", "Correct"), false);
		assert.equal(verdictMod.evaluateLoopCondition("verdict != Correct", "x", "Incorrect"), true);
		assert.equal(verdictMod.evaluateLoopCondition("verdict != Correct", "x", "Correct"), false);
		assert.equal(verdictMod.evaluateLoopCondition("contains:FAIL", "test FAIL", null), true);
		assert.equal(verdictMod.evaluateLoopCondition("!contains:PASS", "test FAIL", null), true);
	});

	it("interpolates {stage_artifact.X}, {goal}, and {iteration}", () => {
		const out = verdictMod.interpolateTemplate(
			"Goal={goal}; iter={iteration}; plan={stage_artifact.plan}; missing={stage_artifact.nope}",
			{ goal: "Ship it", iteration: 2, stageArtifacts: { plan: "Step 1" } },
		);
		assert.equal(out, "Goal=Ship it; iter=2; plan=Step 1; missing=[missing stage artifact: nope]");
	});
});

describe("Names, Sharding, Classification, and YAML DAG Validation", () => {
	it("validates agy worker naming rules and sharding", () => {
		assert.equal(namesMod.validateWorkerName("worker-1"), null);
		assert.notEqual(namesMod.validateWorkerName("all"), null);
		assert.notEqual(namesMod.validateWorkerName("coordinator"), null);
		assert.notEqual(namesMod.validateWorkerName("coordinator-1"), null);
		assert.notEqual(namesMod.validateWorkerName("UPPER"), null);

		const sharded = namesMod.expandShardedNames("scout", 3);
		assert.deepEqual(sharded.names, ["scout-1", "scout-2", "scout-3"]);
		assert.deepEqual(namesMod.extractMentions("Hey @worker-1 and @all, cc @coordinator!"), [
			"worker-1",
			"all",
			"coordinator",
		]);
	});

	it("classifies Build / Artifact / Message accurately", () => {
		assert.equal(classifierMod.classifyTask("Implement OAuth2 login and unit tests").category, "Build");
		assert.equal(classifierMod.classifyTask("Write an architecture RFC design document").category, "Artifact");
		assert.equal(classifierMod.classifyTask("What port does Redis listen on?").category, "Message");
		assert.equal(classifierMod.getTierConfig("large").targetSpawns, 20);
	});

	it("loads all built-in YAML DAG templates and rejects cyclic depends_on", async () => {
		const templates = await dagMod.listBuiltinTemplates();
		assert.ok(templates.length >= 3);
		for (const t of templates) {
			const loaded = await dagMod.loadDagTemplate(t.name, process.cwd());
			assert.ok(loaded.stages.length >= 3);
		}
		assert.throws(() => {
			dagMod.validateDagTemplate(
				yamlMod.parseYaml(`
name: bad
stages:
  - id: a
    depends_on: [b]
    prompt: hi
  - id: b
    depends_on: [a]
    prompt: hi
`),
			);
		}, /cycle/i);
	});

	it("parses SSH remote specs", () => {
		const spec = rpcMod.parseRemoteSpec("gpu1=ssh://max@10.0.0.5:2222/data/repo");
		assert.equal(spec.id, "gpu1");
		assert.equal(spec.target, "max@10.0.0.5");
		assert.equal(spec.port, 2222);
		assert.equal(spec.remoteCwd, "/data/repo");
	});
});

describe("Board, Blackboard Exclusive Lock, Worktrees, Web UI, and Python Runtime", () => {
	it("enforces updater-exclusive write lock on .swarm_blackboard_*.md", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-bb-"));
		try {
			const bb = new blackboardMod.BlackboardManager(tmp, "sw1");
			await bb.init("Test Swarm", "Verify lock");
			// Coordinator can write before updater is assigned
			const r1 = await bb.write({ actor: "coordinator", role: "coordinator", content: "# v1" });
			assert.equal(r1.ok, true);

			// Transfer ownership to updater
			bb.setOwner("updater-1");
			const r2 = await bb.write({ actor: "worker-1", role: "worker", content: "illegal" });
			assert.equal(r2.ok, false);
			assert.match(r2.error, /exclusive writer is @updater-1/);

			const r3 = await bb.write({ actor: "updater-1", role: "updater", content: "# canonical v2" });
			assert.equal(r3.ok, true);
			assert.equal(await bb.read(), "# canonical v2");
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("creates, merges, and cleans up git worktree branches", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-wt-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: tmp });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tmp });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tmp });
			await fs.writeFile(path.join(tmp, "README.md"), "hello\n", "utf8");
			execFileSync("git", ["add", "."], { cwd: tmp });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tmp });

			const swarmDir = path.join(tmp, ".pi-swarm", "swtest");
			const prep = await worktreeMod.prepareWorkspace({
				rootCwd: tmp,
				swarmDir,
				swarmId: "swtest",
				workerName: "dev-1",
				mode: "branch",
			});
			assert.equal(prep.isGitWorktree, true);
			assert.ok(prep.branchName?.startsWith("swarm/swtest/dev-1"));

			// Edit inside worktree and merge back
			await fs.writeFile(path.join(prep.cwd, "feature.txt"), "built in worktree\n", "utf8");
			const merged = await worktreeMod.mergeWorkerWorkspace({
				rootCwd: tmp,
				worktreePath: prep.worktreePath,
				branchName: prep.branchName,
				workerName: "dev-1",
			});
			assert.equal(merged.ok, true);
			const content = await fs.readFile(path.join(tmp, "feature.txt"), "utf8");
			assert.equal(content, "built in worktree\n");

			await worktreeMod.cleanupWorkspace({
				rootCwd: tmp,
				worktreePath: prep.worktreePath,
				branchName: prep.branchName,
			});
		} finally {
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("serves Web Dashboard APIs including custom view.html and board posting", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-web-"));
		const mgr = new managerMod.SwarmManager({
			rootCwd: tmp,
			swarmId: "webtest",
			title: "Web Test",
			hooks: { getDefaultModel: () => undefined, getAvailableModels: () => [] },
		});
		await mgr.init({ goal: "Test web dashboard", tier: "small" });
		const customView = path.join(mgr.swarmDir, "view.html");
		await fs.writeFile(customView, "<h1>Custom AGY View</h1>", "utf8");

		const web = new webMod.SwarmWebServer(mgr, { port: 0, remoteControl: true });
		const url = await web.start();
		try {
			const stateResp = await fetch(`${url}/api/state`);
			const state = await stateResp.json();
			assert.equal(state.title, "Web Test");
			assert.equal(state.hasCustomViewHtml, true);

			const viewResp = await fetch(`${url}/view.html`);
			assert.match(await viewResp.text(), /Custom AGY View/);

			const postResp = await fetch(`${url}/api/board`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ content: "Hello board!" }),
			});
			assert.equal(postResp.status, 200);

			// Remote control auth check
			const unauth = await fetch(`${url}/api/control`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ action: "title", title: "Nope" }),
			});
			assert.equal(unauth.status, 401);

			const authed = await fetch(`${url}/api/control`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${web.controlToken}`,
				},
				body: JSON.stringify({ action: "title", title: "Renamed via Remote Control" }),
			});
			assert.equal(authed.status, 200);
			assert.equal(mgr.getSnapshot().title, "Renamed via Remote Control");
		} finally {
			await web.stop();
			await mgr.shutdown();
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("executes Python run_workflow scripts with phase, log, parallel, pipeline, call_tool, and trajectory", async () => {
		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-wf-"));
		const bridge = new bridgeMod.BridgeServer();
		await bridge.start();
		const runner = new workflowMod.WorkflowRunner(bridge, {
			resolveTierModel: () => null,
		});

		const fakeCtx = {
			cwd: tmp,
			signal: undefined,
			sessionManager: {
				getSessionId: () => "sess-123",
				getBranch: () => [
					{ type: "message", message: { role: "user", content: "hi" } },
					{ type: "message", message: { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: "ok" }] } },
				],
			},
			executeTool: async (name, args) => ({
				content: [{ type: "text", text: `called:${name}:${JSON.stringify(args)}` }],
				isError: false,
			}),
		};

		try {
			const res = await runner.runScript({
				cwd: tmp,
				swarmDir: path.join(tmp, ".pi-swarm", "wf"),
				ctx: fakeCtx,
				args: { nums: [1, 2, 3] },
				script: `
phase("Inspect")
steps = await trajectory(tools=["bash"])
log("bash steps:", len(steps), steps[0].tool)

phase("Parallel tools")
async def double_call(n):
    return await call_tool("echo", value=n * 2)

out = await parallel(args["nums"], double_call)
seq = await pipeline([10, 20], double_call)
log("parallel count:", len(out), "pipeline count:", len(seq))
{"out": out, "seq": seq, "cid": CONVERSATION_ID}
`,
			});

			assert.equal(res.ok, true, res.output);
			assert.ok(res.phases.includes("Inspect"));
			assert.ok(res.phases.includes("Parallel tools"));
			assert.ok(res.logs.some((l) => l.includes("bash steps: 1 bash")));
			assert.match(res.output, /called:echo:\{"value": 6\}|called:echo:\{"value":6\}/);
			assert.match(res.output, /sess-123/);
		} finally {
			await bridge.stop();
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});

	it("loads both extension entrypoints and boots a real local Pi RPC worker subprocess", async () => {
		const mainExt = await jiti.import("../extensions/index.ts");
		const workerExt = await jiti.import("../extensions/worker-bridge.ts");
		assert.equal(typeof mainExt.default, "function");
		assert.equal(typeof workerExt.default, "function");

		const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-agy-rpc-"));
		const transport = new rpcMod.PiRpcTransport({
			cwd: tmp,
			args: ["--no-session", "-ne", "--no-approve"],
		});
		try {
			await transport.start();
			const state = await transport.getState();
			assert.equal(typeof state, "object");
			assert.equal(state.isStreaming, false);
			await transport.setAutoRetry(true);
		} finally {
			await transport.stop();
			await fs.rm(tmp, { recursive: true, force: true });
		}
	});
});
