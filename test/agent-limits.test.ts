import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { join } from "node:path";
import { test } from "node:test";
import { BUILTIN_AGENTS, BUNDLED_AGENTS_DIR, formatRoster, loadAgentsFromDir, readMemory, resolveLimits } from "../src/agents.ts";

test("bundled and fallback general-purpose agents do not request isolation", () => {
	const bundled = loadAgentsFromDir(BUNDLED_AGENTS_DIR, "builtin").find(a => a.name === "general-purpose");
	assert.ok(bundled);
	assert.notEqual(bundled.worktree, true);
	assert.notEqual(BUILTIN_AGENTS.find(a => a.name === "general")?.worktree, true);
});

function scratch(): string {
	return mkdtempSync(join(tmpdir(), "pi-attach-limits-"));
}

function agentFile(extra: string): string {
	return `---\nname: worker\ndescription: does work\n${extra}---\n\nWork.\n`;
}

test("an agent file can bound turns, effort, skills, MCP, hooks, memory and context", () => {
	const dir = scratch();
	try {
		writeFileSync(
			join(dir, "worker.md"),
			agentFile(
				[
					"maxTurns: 12",
					"effort: high",
					"skills: none",
					"mcpServers: [sentry, docs]",
					"hooks: [hook.ts]",
					"memory: [notes.md]",
					"context: none",
					"worktree: true",
					"",
				].join("\n"),
			),
		);
		const agent = loadAgentsFromDir(dir, "user")[0]!;
		assert.deepEqual(agent.limits, {
			maxTurns: 12,
			effort: "high",
			skills: "none",
			mcpServers: ["sentry", "docs"],
			hooks: ["hook.ts"],
			memory: ["notes.md"],
			contextFiles: "none",
		});
		assert.equal(agent.worktree, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a file without limits carries none, and an empty list means none", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "worker.md"), agentFile(""));
		writeFileSync(join(dir, "other.md"), agentFile("skills: []\n").replace("name: worker", "name: other"));
		const agents = loadAgentsFromDir(dir, "user");
		const worker = agents.find((entry) => entry.name === "worker")!;
		const other = agents.find((entry) => entry.name === "other")!;
		assert.deepEqual(worker.limits, {});
		assert.equal(worker.worktree, false);
		assert.equal(other.limits?.skills, "none");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("config overrides win and every field survives the merge", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "worker.md"), agentFile("maxTurns: 5\neffort: low\n"));
		writeFileSync(join(dir, "notes.md"), "remembered\n");
		const agent = loadAgentsFromDir(dir, "user")[0]!;
		const merged = resolveLimits(agent, { maxTurns: 20, memory: ["notes.md"] }, dir);
		assert.ok("limits" in merged);
		if ("limits" in merged) {
			assert.equal(merged.limits.maxTurns, 20, "config wins");
			assert.equal(merged.limits.effort, "low", "unmentioned file fields survive");
			assert.equal(merged.limits.memory?.length, 1);
			assert.ok((merged.limits.memory as string[])[0]!.endsWith("notes.md"));
			assert.ok(path.isAbsolute((merged.limits.memory as string[])[0]!), "paths are absolute, so a worktree child still finds them");
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a bad effort is refused with the levels Pi accepts", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "worker.md"), agentFile("effort: turbo\n"));
		const agent = loadAgentsFromDir(dir, "user")[0]!;
		const result = resolveLimits(agent, undefined, dir);
		assert.ok("error" in result);
		if ("error" in result) assert.match(result.error, /effort "turbo" is not a thinking level.*off, minimal, low, medium, high, xhigh, max/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a skill, hook or memory path that does not exist fails the launch", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "worker.md"), agentFile("skills: [missing-skill]\n"));
		const skill = resolveLimits(loadAgentsFromDir(dir, "user")[0]!, undefined, dir);
		assert.ok("error" in skill);
		if ("error" in skill) assert.match(skill.error, /skills "missing-skill" does not exist/);

		const hook = resolveLimits(loadAgentsFromDir(dir, "user")[0]!, { skills: "none", hooks: ["hook.ts"] }, dir);
		assert.ok("error" in hook);
		if ("error" in hook) assert.match(hook.error, /hooks "hook.ts" does not exist/);

		mkdirSync(join(dir, "notes.md"));
		const memory = resolveLimits(loadAgentsFromDir(dir, "user")[0]!, { skills: "none", memory: ["notes.md"] }, dir);
		assert.ok("error" in memory);
		if ("error" in memory) assert.match(memory.error, /memory "notes.md" is not a file/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a turn cap must be a positive number", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "worker.md"), agentFile(""));
		const agent = loadAgentsFromDir(dir, "user")[0]!;
		const result = resolveLimits(agent, { maxTurns: 0 }, dir);
		assert.ok("error" in result);
		if ("error" in result) assert.match(result.error, /maxTurns must be a positive number/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("memory files are read, labelled, and capped", () => {
	const dir = scratch();
	try {
		writeFileSync(join(dir, "notes.md"), "remember the ADR numbering\n");
		const memory = readMemory(["notes.md"], dir);
		assert.match(memory.text ?? "", /From notes\.md:\nremember the ADR numbering/);
		assert.match(memory.text ?? "", /provided with your agent definition/);

		assert.equal(readMemory([], dir).text, undefined);
		assert.equal(readMemory(undefined, dir).text, undefined);

		writeFileSync(join(dir, "long.md"), "x".repeat(50));
		assert.match(readMemory(["long.md"], dir, 10).text ?? "", /\[memory truncated\]/);

		const missing = readMemory(["nope.md"], dir);
		assert.match(missing.error ?? "", /nope\.md/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the roster tells the Parent which agents run isolated or bounded", () => {
	const roster = formatRoster([
		{ name: "worker", description: "does work", source: "user", extensions: "inherit", worktree: true, limits: { maxTurns: 8, effort: "high" }, systemPrompt: "" },
		{ name: "plain", description: "no limits", source: "user", extensions: "inherit", systemPrompt: "" },
	]);
	assert.match(roster, /- worker: does work \(isolated worktree; ≤8 turns; effort high\)/);
	assert.match(roster, /- plain: no limits$/);
});
