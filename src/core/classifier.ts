import type { SwarmTier, TaskCategory, TaskClassification, TierConfig } from "../types.ts";

export const TIER_CONFIGS: Record<SwarmTier, TierConfig> = {
	small: {
		tier: "small",
		targetSpawns: 4,
		maxConcurrency: 3,
		minVerifiers: 1,
		requireUpdater: false,
		requireSynthesizer: true,
		requireMonitor: false,
		promptDirective:
			"SCALE TIER = small: Spawn at least 4 total worker calls (up to 3 concurrent). Include at least 1 verifier before final completion and 1 synthesizer if aggregating multiple findings.",
	},
	medium: {
		tier: "medium",
		targetSpawns: 10,
		maxConcurrency: 5,
		minVerifiers: 1,
		requireUpdater: true,
		requireSynthesizer: true,
		requireMonitor: true,
		promptDirective:
			"SCALE TIER = medium: Maintain parallel worker utilization and reach at least 10 total worker calls (up to 5 concurrent). Spawn an `updater` (sole blackboard writer), parallel specialist workers, at least 1 `verifier` (emitting \\boxed{Correct}), a `critic`, a `synthesizer`, and a `monitor`. Continuously backfill tasks as workers complete until target spawns are satisfied.",
	},
	large: {
		tier: "large",
		targetSpawns: 20,
		maxConcurrency: 8,
		minVerifiers: 2,
		requireUpdater: true,
		requireSynthesizer: true,
		requireMonitor: true,
		promptDirective:
			"SCALE TIER = large: Full-scale parallel swarm. Reach at least 20 total worker calls (up to 8 concurrent). Must include `updater` (exclusive blackboard owner), sharded `worker` squads across isolated git worktrees, independent `verifier`s (each required to emit \\boxed{Correct}), `critic` adversarial review, `synthesizer`, `narrator` (maintaining overview/view.html), and `monitor`. Continuously backfill work as slots open.",
	},
};

export function getTierConfig(tier?: SwarmTier, overrides?: { targetSpawns?: number; maxConcurrency?: number }): TierConfig {
	const base = TIER_CONFIGS[tier ?? "small"];
	return {
		...base,
		targetSpawns: overrides?.targetSpawns ?? base.targetSpawns,
		maxConcurrency: overrides?.maxConcurrency ?? base.maxConcurrency,
	};
}

const BUILD_PATTERNS = [
	/\b(implement|build|code|refactor|fix|bug|patch|feature|migrate|compile|test|deploy|create\s+(?:a\s+)?(?:app|service|cli|api|plugin|extension|package|module|script))\b/i,
	/(实现|开发|重构|修复|编译|写代码|构建|改造|新增功能|打补丁|迁移|单元测试|集成测试)/,
];

const ARTIFACT_PATTERNS = [
	/\b(report|spec|rfc|prd|document|documentation|design\s+doc|benchmark|analysis|audit|whitepaper|plan|proposal|diagram|dashboard|html|slides|csv|json)\b/i,
	/(报告|文档|方案|规格|架构设计|分析|调研|评审|汇总|产物|清单|手册|图表|页面)/,
];

/**
 * Classify a swarm goal into agy's Build / Artifact / Message taxonomy,
 * determining default workspace isolation and delivery contract.
 */
export function classifyTask(goal: string, override?: TaskCategory): TaskClassification {
	if (override) {
		return buildClassification(override, `Explicitly set to ${override}`);
	}
	const text = goal.trim();
	const isBuild = BUILD_PATTERNS.some((re) => re.test(text));
	const isArtifact = ARTIFACT_PATTERNS.some((re) => re.test(text));

	if (isBuild) {
		return buildClassification("Build", "Detected code implementation, modification, or test/build goal");
	}
	if (isArtifact) {
		return buildClassification("Artifact", "Detected structured deliverable/report/document creation goal");
	}
	return buildClassification("Message", "Detected direct investigation, Q&A, or concise synthesis goal");
}

function buildClassification(category: TaskCategory, reason: string): TaskClassification {
	switch (category) {
		case "Build":
			return {
				category: "Build",
				defaultWorkspace: "branch",
				deliveryContract:
					"Deliver verified code changes on isolated git worktree branches (`workspace: 'branch'`), merge clean changes into the primary workspace, and require a verifier to run build/tests and emit \\boxed{Correct}.",
				suggestedRoles: ["worker", "updater", "verifier", "critic", "narrator"],
				reason,
			};
		case "Artifact":
			return {
				category: "Artifact",
				defaultWorkspace: "share",
				deliveryContract:
					"Deliver finalized file artifacts in the workspace or `.pi-swarm/<id>/artifacts/` synthesized by a `synthesizer` and verified against requirements (`\\boxed{Correct}`), plus optionally update `view.html`.",
				suggestedRoles: ["worker", "updater", "synthesizer", "critic", "verifier", "narrator"],
				reason,
			};
		case "Message":
			return {
				category: "Message",
				defaultWorkspace: "inherit",
				deliveryContract:
					"Operate read-only on `workspace: 'inherit'`, coordinate findings on the shared board/blackboard, and deliver a concise, evidence-backed final answer directly to the user.",
				suggestedRoles: ["worker", "synthesizer", "verifier"],
				reason,
			};
	}
}
