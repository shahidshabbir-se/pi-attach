import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createWorktree, isGitRepo, reapWorktrees, releaseWorktree, worktreeBranchName, worktreeRoot } from "../src/worktree.ts";

test("isolation in a repository without commits reports the requirement", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-unborn-"));
	try {
		execFileSync("git", ["-C", dir, "init", "-q"]);
		assert.throws(() => createWorktree({ cwd: dir, taskId: "sa-test", title: "test" }), /needs at least one commit/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function repository(): string {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-worktree-"));
	execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
	writeFileSync(join(dir, "README.md"), "# init\n");
	execFileSync("git", ["-C", dir, "add", "README.md"]);
	execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "init"]);
	return dir;
}

/** A repository plus a checkout root outside it, which is what the extension uses by default. */
function setup(): { repo: string; root: string; done: () => void } {
	const repo = repository();
	const root = mkdtempSync(join(tmpdir(), "pi-attach-worktree-root-"));
	return {
		repo,
		root,
		done() {
			rmSync(repo, { recursive: true, force: true });
			rmSync(root, { recursive: true, force: true });
		},
	};
}

function branches(dir: string): string[] {
	return execFileSync("git", ["-C", dir, "branch", "--format=%(refname:short)"], { encoding: "utf-8" }).split("\n").filter(Boolean);
}

test("checkouts live outside the repository, on their own branch", () => {
	const { repo, root, done } = setup();
	try {
		assert.equal(isGitRepo(repo), true);
		const info = createWorktree({ cwd: repo, taskId: "sa-abc123", title: "List ADR files", root });
		assert.equal(info.path, join(root, "sa-abc123"));
		assert.equal(info.branch, "pi-attach/list-adr-files-abc123");
		assert.ok(existsSync(join(info.path, ".git")), "the checkout is a real worktree");
		assert.ok(branches(repo).includes(info.branch), "the branch exists in the repository");
		assert.equal(existsSync(join(repo, "sa-abc123")), false, "the project tree is untouched");

		const marker = JSON.parse(readFileSync(info.marker, "utf-8"));
		assert.equal(marker.taskId, "sa-abc123");
		assert.equal(marker.base, info.base);
		assert.equal(marker.pid, process.pid);
		assert.equal(marker.repoCommon, info.repoCommon, "the marker records which repository owns it");
	} finally {
		done();
	}
});

test("the default root is the agent directory, and can be overridden", () => {
	const previous = process.env.HOME;
	const home = mkdtempSync(join(tmpdir(), "pi-attach-home-"));
	process.env.HOME = home;
	try {
		assert.equal(worktreeRoot(), join(home, ".pi", "agent", "worktrees"));
		assert.equal(worktreeRoot("~/checkouts"), join(home, "checkouts"), "~ is expanded");
		assert.equal(worktreeRoot("/tmp/absolute"), "/tmp/absolute");
	} finally {
		process.env.HOME = previous;
		rmSync(home, { recursive: true, force: true });
	}
});

test("a clean worktree is reclaimed and its branch removed", () => {
	const { repo, root, done } = setup();
	try {
		const info = createWorktree({ cwd: repo, taskId: "sa-clean1", title: "Look around", root });
		const result = releaseWorktree(info, { cleanup: "when-clean", title: "Look around", outcome: "done" });
		assert.equal(result.kept, false);
		assert.equal(existsSync(info.path), false);
		assert.equal(existsSync(info.marker), false);
		assert.deepEqual(branches(repo), ["main"], "an empty branch is not left behind");
		assert.match(result.note.join("\n"), /No changes\./);
	} finally {
		done();
	}
});

test("a worktree with edits is kept, and says how to merge it", () => {
	const { repo, root, done } = setup();
	try {
		const info = createWorktree({ cwd: repo, taskId: "sa-dirty1", title: "Write the docs", root });
		writeFileSync(join(info.path, "notes.md"), "# notes\n");
		writeFileSync(join(info.path, "README.md"), "# changed in the worktree\n");
		const result = releaseWorktree(info, { cleanup: "when-clean", title: "Write the docs", outcome: "done" });
		assert.equal(result.kept, true);
		assert.ok(existsSync(info.path), "the checkout survives");
		assert.ok(branches(repo).includes(info.branch), "so does the branch");
		const text = result.note.join("\n");
		assert.match(text, /Ran in worktree pi-attach\/write-the-docs-dirty1/);
		assert.match(text, /Changes:/);
		assert.match(text, /New files: notes\.md/);
		assert.match(text, new RegExp(`Merge with: git merge ${info.branch}`));

		// The Parent's own tree never saw the file.
		assert.equal(existsSync(join(repo, "notes.md")), false);
		assert.equal(readFileSync(join(repo, "README.md"), "utf-8"), "# init\n", "the Parent's tree is untouched");
	} finally {
		done();
	}
});

test("cleanup: always reclaims the checkout but keeps the work as a commit", () => {
	const { repo, root, done } = setup();
	try {
		const info = createWorktree({ cwd: repo, taskId: "sa-always", title: "Commit and go", root });
		writeFileSync(join(info.path, "done.txt"), "done\n");
		const result = releaseWorktree(info, { cleanup: "always", title: "Commit and go", outcome: "done" });
		assert.equal(result.kept, true);
		assert.equal(existsSync(info.path), false, "the directory is reclaimed");
		assert.ok(branches(repo).includes(info.branch), "the branch keeps the work");
		const log = execFileSync("git", ["-C", repo, "log", "--oneline", info.branch], { encoding: "utf-8" });
		assert.match(log, /pi-attach: Commit and go/);
		assert.match(result.note.join("\n"), /Committed to pi-attach\/commit-and-go-always/);
	} finally {
		done();
	}
});

test("a resumed Task reuses the worktree it already has", () => {
	const { repo, root, done } = setup();
	try {
		const first = createWorktree({ cwd: repo, taskId: "sa-reuse1", title: "Keep going", root });
		writeFileSync(join(first.path, "state.txt"), "v1\n");
		const again = createWorktree({ cwd: repo, taskId: "sa-reuse1", title: "Keep going", root });
		assert.equal(again.path, first.path);
		assert.equal(again.branch, first.branch);
		assert.equal(readFileSync(join(again.path, "state.txt"), "utf-8"), "v1\n", "the earlier work is still there");
	} finally {
		done();
	}
});

test("worktrees whose owner is gone are reaped, and live ones are left alone", () => {
	const { repo, root, done } = setup();
	try {
		const dead = createWorktree({ cwd: repo, taskId: "sa-dead01", title: "Killed", pid: 999_999, root });
		const live = createWorktree({ cwd: repo, taskId: "sa-live01", title: "Running", pid: process.pid, root });
		const reaped = reapWorktrees(repo, { isAlive: (pid) => pid === process.pid, root });
		assert.deepEqual(reaped, [dead.path]);
		assert.equal(existsSync(dead.path), false);
		assert.equal(existsSync(dead.marker), false);
		assert.ok(existsSync(live.path), "a live owner keeps its checkout");
		assert.ok(branches(repo).includes(dead.branch), "reaping keeps the branch");
	} finally {
		done();
	}
});

test("reaping a dirty orphan commits its work before removing the checkout", () => {
	const { repo, root, done } = setup();
	try {
		const dead = createWorktree({ cwd: repo, taskId: "sa-dirty9", title: "Left behind", pid: 999_999, root });
		writeFileSync(join(dead.path, "unsaved.txt"), "important\n");
		const reaped = reapWorktrees(repo, { isAlive: () => false, root });
		assert.deepEqual(reaped, [dead.path]);
		assert.equal(existsSync(dead.path), false);
		const log = execFileSync("git", ["-C", repo, "log", "--oneline", dead.branch], { encoding: "utf-8" });
		assert.match(log, /pi-attach: reaped/);
		const files = execFileSync("git", ["-C", repo, "ls-tree", "--name-only", dead.branch], { encoding: "utf-8" });
		assert.match(files, /unsaved\.txt/, "the file survives on the branch");
	} finally {
		done();
	}
});

test("another repository's worktrees in the shared root are left alone", () => {
	const first = setup();
	const second = setup();
	try {
		const foreign = createWorktree({ cwd: second.repo, taskId: "sa-foreign", title: "Other project", pid: 999_999, root: first.root });
		const reaped = reapWorktrees(first.repo, { isAlive: () => false, root: first.root });
		assert.deepEqual(reaped, [], "a shared root does not mean shared cleanup");
		assert.ok(existsSync(foreign.path), "the other repository's checkout is untouched");
	} finally {
		first.done();
		second.done();
	}
});

test("a directory that is not a repository refuses instead of writing elsewhere", () => {
	const plain = mkdtempSync(join(tmpdir(), "pi-attach-plain-"));
	try {
		assert.equal(isGitRepo(plain), false);
		assert.throws(() => createWorktree({ cwd: plain, taskId: "sa-x", title: "x" }), /not inside a repository/);
		assert.deepEqual(reapWorktrees(plain), []);
	} finally {
		rmSync(plain, { recursive: true, force: true });
	}
});

test("branch names are safe, unique, and short", () => {
	assert.equal(worktreeBranchName("Inspect ADR files!", "sa-abc123"), "pi-attach/inspect-adr-files-abc123");
	const long = worktreeBranchName("A".repeat(80), "sa-abcdef");
	assert.ok(long.length <= "pi-attach/".length + 24 + 1 + 6);
	assert.notEqual(worktreeBranchName("same", "sa-aaaaaa"), worktreeBranchName("same", "sa-bbbbbb"));
});
