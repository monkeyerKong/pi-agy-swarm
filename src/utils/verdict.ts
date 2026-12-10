/**
 * Extract the last `\boxed{...}` verdict from text, handling balanced nested braces.
 * Matches agy's verifier termination convention (`\boxed{Correct}`, `\boxed{Incorrect}`, etc.).
 */
export function extractBoxedVerdict(text: string): string | null {
	if (!text) return null;
	const marker = "\\boxed{";
	let lastMatch: string | null = null;
	let searchFrom = 0;

	while (true) {
		const start = text.indexOf(marker, searchFrom);
		if (start === -1) break;
		let depth = 1;
		let i = start + marker.length;
		while (i < text.length && depth > 0) {
			const ch = text[i];
			if (ch === "{") depth++;
			else if (ch === "}") depth--;
			i++;
		}
		if (depth === 0) {
			lastMatch = text.slice(start + marker.length, i - 1).trim();
		}
		searchFrom = start + marker.length;
	}
	return lastMatch;
}

export function isBoxedCorrect(text: string): boolean {
	const verdict = extractBoxedVerdict(text);
	if (!verdict) return false;
	return /^(correct|pass|passed|approved|ok|true|yes)$/i.test(verdict);
}

/**
 * Evaluate a DAG `loop_condition` expression against stage output and extracted verdict.
 *
 * Supported expressions:
 * - `not_boxed_correct` / `verdict != Correct` / `verdict != "Correct"` / `verdict != 'Correct'`
 * - `verdict == Incorrect` / `verdict == "Fail"`
 * - `contains:FAIL` / `!contains:PASS`
 * - `regex:/pattern/i`
 * - `always` / `true` / `false`
 */
export function evaluateLoopCondition(
	condition: string | undefined,
	output: string,
	verdict: string | null,
): boolean {
	if (!condition || !condition.trim()) return false;
	const expr = condition.trim();

	if (expr === "true" || expr === "always") return true;
	if (expr === "false" || expr === "never") return false;

	if (/^not_boxed_correct$/i.test(expr) || /^!\s*boxed_correct$/i.test(expr)) {
		return !isBoxedCorrect(output);
	}

	const neq = expr.match(/^verdict\s*!=\s*["']?([^"']+)["']?$/i);
	if (neq) {
		const target = neq[1].trim().toLowerCase();
		const actual = (verdict ?? "").trim().toLowerCase();
		return actual !== target;
	}

	const eq = expr.match(/^verdict\s*==\s*["']?([^"']+)["']?$/i);
	if (eq) {
		const target = eq[1].trim().toLowerCase();
		const actual = (verdict ?? "").trim().toLowerCase();
		return actual === target;
	}

	if (expr.startsWith("!contains:")) {
		const needle = expr.slice("!contains:".length);
		return !output.includes(needle);
	}

	if (expr.startsWith("contains:")) {
		const needle = expr.slice("contains:".length);
		return output.includes(needle);
	}

	if (expr.startsWith("regex:")) {
		const raw = expr.slice("regex:".length).trim();
		const m = raw.match(/^\/(.+)\/([gimsuy]*)$/);
		const re = m ? new RegExp(m[1], m[2]) : new RegExp(raw);
		return re.test(output);
	}

	// Default fallback: if condition mentions Correct, loop while not boxed Correct
	if (/correct/i.test(expr)) {
		return !isBoxedCorrect(output);
	}
	return false;
}

/**
 * Interpolate `{stage_artifact.X}`, `{goal}`, `{blackboard}`, `{iteration}`, `{task}` placeholders.
 */
export function interpolateTemplate(
	template: string,
	vars: {
		goal?: string;
		blackboard?: string;
		blackboardPath?: string;
		iteration?: number;
		task?: string;
		stageArtifacts?: Record<string, string>;
		stageArtifactPaths?: Record<string, string>;
	},
): string {
	return template
		.replace(/\{stage_artifact\.([a-zA-Z0-9_-]+)\}/g, (_m, key: string) => {
			if (vars.stageArtifacts && key in vars.stageArtifacts) {
				return vars.stageArtifacts[key];
			}
			return `[missing stage artifact: ${key}]`;
		})
		.replace(/\{stage_artifact_path\.([a-zA-Z0-9_-]+)\}/g, (_m, key: string) => {
			if (vars.stageArtifactPaths && key in vars.stageArtifactPaths) {
				return vars.stageArtifactPaths[key];
			}
			return `[missing stage artifact path: ${key}]`;
		})
		.replace(/\{goal\}/g, () => vars.goal ?? "")
		.replace(/\{blackboard\}/g, () => vars.blackboard ?? "")
		.replace(/\{blackboard_path\}/g, () => vars.blackboardPath ?? "")
		.replace(/\{iteration\}/g, () => String(vars.iteration ?? 1))
		.replace(/\{task\}/g, () => vars.task ?? "");
}
