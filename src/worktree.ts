import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { WorktreeConfig } from "./config.ts";
import type { TaskEnvironment } from "./environment.ts";
import type { TerminalState } from "./tasks.ts";

export interface WorktreeInfo {
	/** Repository that owns the worktree, so cleanup runs from a directory that exists. */
	repo: string;
	/** The repository's common git directory, so reaping only touches its own worktrees. */
	repoCommon: string;
	path: string;
	branch: string;
	/** Commit the worktree started from, so changes can be measured against it. */
	base: string;
	marker: string;
	root: string;
}

interface Marker {
	taskId: string;
	branch: string;
	path: string;
	base: string;
	pid: number;
	createdAt: number;
	sessionFile?: string;
	repoCommon?: string;
}

function git(cwd: string, args: string[], allowFailure = true): string | undefined {
	try {
		const output = execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
		return output.trim();
	} catch (error) {
		if (allowFailure) return undefined;
		const stderr = (error as { stderr?: Buffer | string }).stderr;
		const detail = Buffer.isBuffer(stderr) ? stderr.toString("utf-8") : String(stderr ?? "");
		throw new Error(`git ${args.join(" ")} failed in ${cwd}${detail.trim() ? `: ${detail.trim()}` : ""}`);
	}
}

/** The repository's common git directory, or undefined when the cwd is not in one. */
export function gitCommonDir(cwd: string): string | undefined {
	const output = git(cwd, ["rev-parse", "--git-common-dir"]);
	if (!output) return undefined;
	return path.resolve(cwd, output);
}

export function isGitRepo(cwd: string): boolean {
	return gitCommonDir(cwd) !== undefined;
}

/**
 * Where checkouts live. By default outside every repository, under Pi's agent
 * directory, so a project tree is never touched; `worktree.dir` overrides it.
 */
export function worktreeRoot(dir?: string): string {
	if (!dir) return path.join(getAgentDir(), "worktrees");
	const expanded = dir.replace(/^~(?=$|[/\\])/, os.homedir());
	return path.resolve(expanded);
}

export function worktreeBranchName(title: string, taskId: string): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 24)
		.replace(/-+$/, "");
	const suffix = taskId.replace(/[^a-z0-9]/gi, "").slice(-6) || "task";
	return `pi-attach/${slug ? `${slug}-` : ""}${suffix}`;
}

function readMarker(file: string): Marker | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf-8")) as Marker;
	} catch {
		return undefined;
	}
}

function pidAlive(pid: number): boolean {
	if (!Number.isFinite(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * Create the worktree a Task runs in. Throws with a message that is useful to
 * the Parent: a failed launch is better than writes in an unexpected place.
 */
export function createWorktree(options: {
	cwd: string;
	taskId: string;
	title: string;
	sessionFile?: string;
	pid?: number;
	root?: string;
}): WorktreeInfo {
	const repoCommon = gitCommonDir(options.cwd);
	if (!repoCommon) throw new Error(`Worktree isolation needs git, and ${options.cwd} is not inside a repository.`);
	const root = worktreeRoot(options.root);
	const base = git(options.cwd, ["rev-parse", "--verify", "HEAD"]);
	if (!base) throw new Error(`Could not read HEAD in ${options.cwd}. Worktree isolation needs at least one commit.`);

	fs.mkdirSync(root, { recursive: true });
	const target = path.join(root, options.taskId);
	const branch = worktreeBranchName(options.title, options.taskId);
	const marker = path.join(root, `${options.taskId}.json`);

	// A resumed Task reuses its checkout when it survived the previous run.
	const existing = fs.existsSync(target) ? readMarker(marker) : undefined;
	if (existing) {
		return { repo: options.cwd, repoCommon, path: target, branch: existing.branch, base: existing.base, marker, root };
	}

	const added = git(options.cwd, ["worktree", "add", "--quiet", "-b", branch, target, base]);
	if (added === undefined) {
		// The branch can already exist when an earlier attempt at this Task left it behind.
		const attached = git(options.cwd, ["worktree", "add", "--quiet", target, branch]);
		if (attached === undefined) throw new Error(`Could not create a worktree at ${target} for branch ${branch}.`);
	}

	const markerData: Marker = {
		taskId: options.taskId,
		branch,
		path: target,
		base,
		pid: options.pid ?? process.pid,
		createdAt: Date.now(),
		sessionFile: options.sessionFile,
		repoCommon,
	};
	fs.writeFileSync(marker, JSON.stringify(markerData, null, 2), { encoding: "utf-8", mode: 0o600 });
	return { repo: options.cwd, repoCommon, path: target, branch, base, marker, root };
}

export interface ReleaseResult {
	note: string[];
	kept: boolean;
}

/**
 * Reclaim the working directory according to policy, and describe what is left
 * behind. The branch survives unless the Task produced nothing at all, so work
 * is never discarded by a cleanup setting.
 */
export function releaseWorktree(info: WorktreeInfo, options: { cleanup: WorktreeConfig["cleanup"]; title: string; outcome: TerminalState }): ReleaseResult {
	if (!fs.existsSync(info.path)) {
		fs.rmSync(info.marker, { force: true });
		return { note: [`Worktree ${info.branch} is gone; the branch is unchanged.`], kept: false };
	}

	const status = git(info.path, ["status", "--porcelain"]) ?? "";
	const commits = (git(info.path, ["log", "--oneline", `${info.base}..HEAD`]) ?? "").split("\n").filter(Boolean);
	const dirty = status.length > 0;
	const untrackedPaths = status
		.split("\n")
		.filter((line) => line.startsWith("??"))
		.map((line) => line.slice(3).trim());
	const untracked = untrackedPaths.length;
	const hasChanges = dirty || commits.length > 0;

	const note: string[] = [`Ran in worktree ${info.branch} (${info.path}).`];
	if (hasChanges) {
		const stat = (git(info.path, ["diff", "--stat", info.base]) ?? "").split("\n").filter(Boolean).pop();
		if (stat) note.push(`Changes: ${stat}`);
		if (untracked > 0) {
			const shown = untrackedPaths.slice(0, 5).join(", ");
			note.push(`New files: ${shown}${untracked > 5 ? ` (+${untracked - 5} more)` : ""}.`);
		}
		if (stat === undefined && untracked === 0 && commits.length > 0) note.push(`Commits on the branch: ${commits.length}.`);
	} else {
		note.push("No changes.");
	}

	const reclaim = options.cleanup === "always" || (options.cleanup === "when-clean" && !hasChanges);
	if (!reclaim) {
		note.push(`Merge with: git merge ${info.branch}`);
		return { note, kept: true };
	}

	// Reclaiming a dirty worktree must not lose the work: commit it to the branch first.
	if (dirty) {
		git(info.path, ["add", "-A"]);
		const message = `pi-attach: ${options.title}`.replace(/"/g, "'");
		git(info.path, ["-c", "user.name=pi-attach", "-c", "user.email=pi-attach@localhost", "commit", "--quiet", "-m", message]);
		note.push(`Committed to ${info.branch} before removing the checkout.`);
	}

	git(info.repo, ["worktree", "remove", "--force", info.path]);
	if (!hasChanges) {
		git(info.repo, ["branch", "-D", info.branch]);
		note.push("Worktree removed; nothing was left to keep.");
	} else {
		note.push("Worktree removed; the branch is kept.");
	}
	fs.rmSync(info.marker, { force: true });
	return { note, kept: hasChanges };
}

/**
 * Reap worktrees whose owning process is gone. A killed Parent cannot clean up
 * after itself, and a repository full of stale checkouts is worse than a branch
 * nobody asked for.
 */
export function reapWorktrees(cwd: string, options: { isAlive?: (pid: number) => boolean; root?: string } = {}): string[] {
	const repoCommon = gitCommonDir(cwd);
	if (!repoCommon) return [];
	const root = worktreeRoot(options.root);
	const isAlive = options.isAlive ?? pidAlive;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}

	const reaped: string[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".json")) continue;
		const marker = path.join(root, entry.name);
		const data = readMarker(marker);
		if (!data) {
			fs.rmSync(marker, { force: true });
			continue;
		}
		if (data.pid === process.pid || isAlive(data.pid)) continue;
		// Only this repository's worktrees: the default directory is shared.
		if (data.repoCommon !== repoCommon) continue;

		const target = typeof data.path === "string" ? data.path : path.join(root, data.taskId);

		// Reaping must never discard work: uncommitted edits go onto the branch first.
		if (fs.existsSync(target) && (git(target, ["status", "--porcelain"]) ?? "").length > 0) {
			git(target, ["add", "-A"]);
			git(target, ["-c", "user.name=pi-attach", "-c", "user.email=pi-attach@localhost", "commit", "--quiet", "-m", "pi-attach: reaped"]);
		}

		git(cwd, ["worktree", "remove", "--force", target]);
		git(cwd, ["worktree", "prune"]);
		fs.rmSync(marker, { force: true });
		if (fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
		reaped.push(target);
	}
	return reaped;
}

/** A Task environment backed by a git worktree. */
export function worktreeEnvironment(options: {
	cwd: string;
	taskId: string;
	title: string;
	sessionFile?: string;
	cleanup: WorktreeConfig["cleanup"];
	pid?: number;
	root?: string;
}): TaskEnvironment {
	const info = createWorktree(options);
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: info.path,
		branch: info.branch,
		describe: () => ({ cwd: info.path, branch: info.branch }),
		release: (outcome) => {
			try {
				return releaseWorktree(info, { cleanup: options.cleanup, title: options.title, outcome });
			} catch (error) {
				return { note: [`Worktree ${info.branch} at ${info.path} could not be reclaimed: ${error instanceof Error ? error.message : String(error)}`] };
			}
		},
	};
	return environment;
}
