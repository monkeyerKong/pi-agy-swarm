const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export function validateWorkerName(name: string): string | null {
	if (!name || typeof name !== "string") {
		return "Worker name is required";
	}
	if (!WORKER_NAME_RE.test(name)) {
		return `Invalid worker name "${name}": must be lowercase, start with a-z or 0-9, and be at most 24 chars of [a-z0-9_-]`;
	}
	if (name === "all" || name === "coordinator" || name.startsWith("coordinator-")) {
		return `Reserved worker name "${name}": cannot be "all", "coordinator", or "coordinator-*"`;
	}
	return null;
}

export function sanitizeWorkerBaseName(raw: string): string {
	let s = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^[^a-z0-9]+/, "")
		.replace(/-+/g, "-")
		.slice(0, 20);
	if (!s || s === "all" || s === "coordinator" || s.startsWith("coordinator-")) {
		s = `w-${s || "agent"}`.slice(0, 20);
	}
	return s;
}

export function expandShardedNames(baseName: string, count: number): { names: string[]; error?: string } {
	if (count <= 1) {
		const err = validateWorkerName(baseName);
		return err ? { names: [], error: err } : { names: [baseName] };
	}
	const names: string[] = [];
	for (let i = 1; i <= count; i++) {
		const candidate = `${baseName}-${i}`;
		const err = validateWorkerName(candidate);
		if (err) {
			return { names: [], error: err };
		}
		names.push(candidate);
	}
	return { names };
}

export function extractMentions(text: string): string[] {
	const mentions = new Set<string>();
	const re = /(?:^|[\s([{"'`])@([a-z0-9][a-z0-9_-]{0,23})\b/gi;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		mentions.add(m[1].toLowerCase());
	}
	return Array.from(mentions);
}
