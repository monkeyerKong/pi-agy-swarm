import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

/**
 * Parse YAML text using Pi's bundled `yaml` parser via `parseFrontmatter`,
 * avoiding any external runtime dependencies.
 */
export function parseYaml<T = Record<string, unknown>>(yamlText: string): T {
	const trimmed = yamlText.replace(/^\uFEFF/, "").trim();
	if (!trimmed) {
		return {} as T;
	}
	// Strip optional leading/trailing document markers so we can wrap cleanly
	let inner = trimmed;
	if (inner.startsWith("---\n") || inner.startsWith("---\r\n")) {
		inner = inner.slice(inner.indexOf("\n") + 1);
	}
	if (inner.endsWith("\n---") || inner.endsWith("\n...")) {
		inner = inner.slice(0, inner.lastIndexOf("\n"));
	}
	const wrapped = `---\n${inner}\n---\n`;
	const { frontmatter } = parseFrontmatter<Record<string, unknown>>(wrapped);
	return frontmatter as T;
}
