import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type { WorkspaceMode } from "../types.ts";

const execFileAsync = promisify(execFile);

export interface PreparedWorkspace {
	cwd: string;
	worktreePath?: string;
	branchName?: string;
	isGitWorktree: boolean;
}

async function runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
	try {
		const { stdout, stderr } = await execFileAsync("git", args, {
			cwd,
			maxBuffer: 16 * 1024 * 1024,
		});
		return { stdout: stdout.trim(), stderr: stderr.trim(), code: 0 };
	} catch (err: unknown) {
		const e = err as { stdout?: string; stderr?: string; code?: number; message?: string };
		return {
			stdout: (e.stdout ?? "").toString().trim(),
			stderr: (e.stderr ?? e.message ?? "").toString().trim(),
			code: typeof e.code === "number" ? e.code : 1,
		};
	}
}

export async function isGitRepository(cwd: string): Promise<boolean> {
	const res = await runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
	return res.code === 0 && res.stdout === "true";
}

export async function getGitTopLevel(cwd: string): Promise<string | null> {
	const res = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	return res.code === 0 && res.stdout ? res.stdout : null;
}

async function copyWorkspaceFallback(srcDir: string, destDir: string): Promise<void> {
	await fs.mkdir(destDir, { recursive: true });
	const entries = await fs.readdir(srcDir, { withFileTypes: true });
	const skip = new Set([".git", "node_modules", ".pi-swarm", ".DS_Store", "dist", "build", ".venv", "__pycache__"]);
	for (const entry of entries) {
		if (skip.has(entry.name)) continue;
		const srcPath = path.join(srcDir, entry.name);
		const dstPath = path.join(destDir, entry.name);
		if (entry.isDirectory()) {
			await copyWorkspaceFallback(srcPath, dstPath);
		} else if (entry.isSymbolicLink()) {
			const target = await fs.readlink(srcPath);
			await fs.symlink(target, dstPath).catch(() => {});
		} else if (entry.isFile()) {
			await fs.copyFile(srcPath, dstPath);
		}
	}
}

/**
 * Prepare an isolated or inherited workspace matching agy's workspace modes:
 * - `inherit`: use parent cwd directly
 * - `share`: git worktree (detached) sharing parent object store, or copied dir fallback
 * - `branch`: git worktree on dedicated branch `swarm/<swarmId>/<workerName>`, or copied dir fallback
 */
export async function prepareWorkspace(params: {
	rootCwd: string;
	swarmDir: string;
	swarmId: string;
	workerName: string;
	mode: WorkspaceMode;
}): Promise<PreparedWorkspace> {
	const { rootCwd, swarmDir, swarmId, workerName, mode } = params;

	if (mode === "inherit") {
		return { cwd: rootCwd, isGitWorktree: false };
	}

	const worktreesRoot = path.join(swarmDir, "worktrees");
	await fs.mkdir(worktreesRoot, { recursive: true });
	const targetDir = path.join(worktreesRoot, workerName);

	// Clean up stale dir if leftover
	await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});

	const gitRoot = await getGitTopLevel(rootCwd);
	if (!gitRoot) {
		await copyWorkspaceFallback(rootCwd, targetDir);
		return {
			cwd: targetDir,
			worktreePath: targetDir,
			isGitWorktree: false,
		};
	}

	// Ensure repo has at least one commit (HEAD exists)
	const headCheck = await runGit(gitRoot, ["rev-parse", "--verify", "HEAD"]);
	if (headCheck.code !== 0) {
		await copyWorkspaceFallback(rootCwd, targetDir);
		return {
			cwd: targetDir,
			worktreePath: targetDir,
			isGitWorktree: false,
		};
	}

	const realGitRoot = await fs.realpath(gitRoot).catch(() => gitRoot);
	const realRootCwd = await fs.realpath(rootCwd).catch(() => rootCwd);
	const relSubdir = path.relative(realGitRoot, realRootCwd);
	const safeRelSubdir = relSubdir && !relSubdir.startsWith("..") ? relSubdir : "";

	if (mode === "share") {
		const res = await runGit(realGitRoot, ["worktree", "add", "--detach", targetDir, "HEAD"]);
		if (res.code !== 0) {
			throw new Error(`Failed to create shared git worktree for ${workerName}: ${res.stderr}`);
		}
		const effectiveCwd = safeRelSubdir ? path.join(targetDir, safeRelSubdir) : targetDir;
		return {
			cwd: effectiveCwd,
			worktreePath: targetDir,
			isGitWorktree: true,
		};
	}

	// mode === "branch"
	const baseBranch = `swarm/${swarmId}/${workerName}`;
	let branchName = baseBranch;
	const branchExists = await runGit(realGitRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`]);
	if (branchExists.code === 0) {
		branchName = `${baseBranch}-${Date.now().toString(36)}`;
	}

	const res = await runGit(realGitRoot, ["worktree", "add", "-b", branchName, targetDir, "HEAD"]);
	if (res.code !== 0) {
		throw new Error(`Failed to create branch git worktree for ${workerName}: ${res.stderr}`);
	}

	const effectiveCwd = safeRelSubdir ? path.join(targetDir, safeRelSubdir) : targetDir;
	return {
		cwd: effectiveCwd,
		worktreePath: targetDir,
		branchName,
		isGitWorktree: true,
	};
}

export async function getWorktreeStatus(worktreePath: string): Promise<{
	dirty: boolean;
	summary: string;
	diffStat: string;
}> {
	const statusRes = await runGit(worktreePath, ["status", "--short"]);
	const diffRes = await runGit(worktreePath, ["diff", "--stat"]);
	return {
		dirty: statusRes.stdout.length > 0,
		summary: statusRes.stdout,
		diffStat: diffRes.stdout,
	};
}

/**
 * Commit any uncommitted changes inside a worker's worktree and merge its branch
 * back into the parent repository's current branch.
 */
export async function mergeWorkerWorkspace(params: {
	rootCwd: string;
	worktreePath?: string;
	branchName?: string;
	workerName: string;
	commitMessage?: string;
}): Promise<{ ok: boolean; message: string; diffStat?: string }> {
	const { rootCwd, worktreePath, branchName, workerName, commitMessage } = params;
	if (!worktreePath) {
		return { ok: false, message: `Worker ${workerName} uses inherited workspace; nothing to merge.` };
	}
	const gitRoot = await getGitTopLevel(rootCwd);
	if (!gitRoot || !branchName) {
		return {
			ok: false,
			message: `Worker ${workerName} does not have a git branch worktree (worktreePath=${worktreePath}). Inspect or copy files manually.`,
		};
	}

	// Stage & commit any dirty changes inside the worker's worktree first
	const st = await runGit(worktreePath, ["status", "--porcelain"]);
	if (st.stdout.length > 0) {
		await runGit(worktreePath, ["add", "-A"]);
		const msg = commitMessage ?? `swarm(${workerName}): integrate worker changes`;
		const commitRes = await runGit(worktreePath, ["commit", "-m", msg]);
		if (commitRes.code !== 0 && !commitRes.stdout.includes("nothing to commit")) {
			return { ok: false, message: `Failed to commit worktree changes: ${commitRes.stderr || commitRes.stdout}` };
		}
	}

	const diffStatRes = await runGit(gitRoot, ["diff", "--stat", `HEAD...${branchName}`]);
	if (!diffStatRes.stdout) {
		return { ok: true, message: `Branch ${branchName} has no new changes relative to HEAD.` };
	}

	const mergeRes = await runGit(gitRoot, ["merge", "--no-ff", branchName, "-m", `Merge ${branchName} from swarm worker ${workerName}`]);
	if (mergeRes.code !== 0) {
		return {
			ok: false,
			message: `Merge conflict or error merging ${branchName}: ${mergeRes.stderr || mergeRes.stdout}`,
			diffStat: diffStatRes.stdout,
		};
	}

	return {
		ok: true,
		message: `Merged ${branchName} into current branch.`,
		diffStat: diffStatRes.stdout,
	};
}

export async function cleanupWorkspace(params: {
	rootCwd: string;
	worktreePath?: string;
	branchName?: string;
}): Promise<void> {
	const { rootCwd, worktreePath, branchName } = params;
	if (!worktreePath) return;

	const gitRoot = await getGitTopLevel(rootCwd);
	if (gitRoot) {
		await runGit(gitRoot, ["worktree", "remove", "--force", worktreePath]);
		await runGit(gitRoot, ["worktree", "prune"]);
		if (branchName) {
			await runGit(gitRoot, ["branch", "-D", branchName]);
		}
	}
	await fs.rm(worktreePath, { recursive: true, force: true }).catch(() => {});
}
