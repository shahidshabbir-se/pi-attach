import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_ANIMATION, DEFAULT_CONFIG, loadConfig, resolveModel } from "../src/config.ts";

test("missing or broken config falls back to the defaults", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-config-"));
	try {
		assert.deepEqual(loadConfig(dir, { HOME: dir }), DEFAULT_CONFIG);
		writeFileSync(join(dir, "config.json"), "{ not json");
		assert.deepEqual(loadConfig(dir, { HOME: dir }), DEFAULT_CONFIG);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("user config beats the package config, and PI_ATTACH_CONFIG beats both", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-config-"));
	const home = mkdtempSync(join(tmpdir(), "pi-attach-home-"));
	const userFile = join(home, ".pi", "agent", "pi-attach.json");
	const explicit = join(home, "explicit.json");
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ concurrency: 2 }));
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(userFile, JSON.stringify({ concurrency: 5 }));
		assert.equal(loadConfig(dir, { HOME: home }).concurrency, 5);
		writeFileSync(explicit, JSON.stringify({ concurrency: 9 }));
		assert.equal(loadConfig(dir, { HOME: home, PI_ATTACH_CONFIG: explicit }).concurrency, 9);
		rmSync(userFile);
		assert.equal(loadConfig(dir, { HOME: home }).concurrency, 2, "falls back to the package config");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(home, { recursive: true, force: true });
	}
});

test("PTY is the default transport, with RPC as an explicit fallback", () => {
	assert.equal(DEFAULT_CONFIG.transport, "pty");
	assert.equal(DEFAULT_CONFIG.handoff, true);
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-config-"));
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ transport: "rpc", handoff: false }));
		const config = loadConfig(dir, { HOME: dir });
		assert.equal(config.transport, "rpc");
		assert.equal(config.handoff, false);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ transport: "something-else" }));
		assert.equal(loadConfig(dir, { HOME: dir }).transport, "pty", "an unknown transport keeps the default");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("animation defaults to a single static frame", () => {
	assert.deepEqual(DEFAULT_CONFIG.animation, { frames: ["●"], intervalMs: 1000 });
});

test("animation frames and interval are configurable", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-config-"));
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ animation: { frames: ["·", "•"], intervalMs: 600 } }));
		assert.deepEqual(loadConfig(dir, { HOME: dir }).animation, { frames: ["·", "•"], intervalMs: 600 });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ animation: { frames: [], intervalMs: 5 } }));
		assert.deepEqual(loadConfig(dir, { HOME: dir }).animation, DEFAULT_ANIMATION, "invalid values fall back");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("glyphs and limits are read from config.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-config-"));
	try {
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ key: "ctrl+alt+s", concurrency: 2, maxRows: 3, glyphs: { done: "DONE", failed: "" } }),
		);
		const config = loadConfig(dir, { HOME: dir });
		assert.equal(config.key, "ctrl+alt+s");
		assert.equal(config.concurrency, 2);
		assert.equal(config.maxRows, 3);
		assert.equal(config.glyphs.done, "DONE");
		assert.equal(config.glyphs.failed, DEFAULT_CONFIG.glyphs.failed, "an empty glyph keeps the default");
		assert.equal(config.glyphs.queued, DEFAULT_CONFIG.glyphs.queued);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("model roles resolve in Claude's layer order", () => {
	const config = {
		models: { fast: "cliproxyapi/gemini-3-flash", deep: "cliproxyapi/gpt-6-sol" },
		agentModels: { Explore: "fast", Reviewer: "inherit", "*": "deep" },
	};
	// 1. the Parent's per-Task request wins
	assert.deepEqual(resolveModel("Explore", "deep", config, "deep"), { model: "cliproxyapi/gpt-6-sol", source: "request", role: "deep" });
	// 2. an explicit config entry for this agent
	assert.equal(resolveModel("Explore", "deep", config).model, "cliproxyapi/gemini-3-flash");
	// 3. the agent file, above the "*" default
	assert.equal(resolveModel("Solo", "fast", config).model, "cliproxyapi/gemini-3-flash");
	// 4. the "*" default fills agents that say nothing
	assert.equal(resolveModel("Solo", undefined, config).model, "cliproxyapi/gpt-6-sol");
	// 5. inherit stops the search, even with a "*" default
	assert.deepEqual(resolveModel("Reviewer", undefined, config), { source: "inherit", role: "inherit" });
	assert.deepEqual(resolveModel("Solo", "inherit", { models: {}, agentModels: { "*": "fast" } }), { source: "inherit", role: "inherit" });
	assert.deepEqual(resolveModel("Solo", undefined, { models: {}, agentModels: {} }), { source: "inherit" });
});

test("a per-Task model is either a declared role or an exact provider/model-id", () => {
	const config = { models: { fast: "provider/fast" }, agentModels: {} };
	assert.deepEqual(resolveModel("Solo", undefined, config, "fast"), { model: "provider/fast", source: "request", role: "fast" });
	assert.deepEqual(resolveModel("Solo", undefined, config, "provider/exact"), { model: "provider/exact", source: "request", exact: true });
	assert.deepEqual(resolveModel("Solo", undefined, config, " vendor/model-id "), { model: "vendor/model-id", source: "request", exact: true });
	assert.deepEqual(resolveModel("Solo", undefined, config, "provider/model:high"), { model: "provider/model:high", source: "request", exact: true });
});

test("an unknown or malformed per-Task model fails instead of falling back", () => {
	const config = { models: { fast: "provider/fast" }, agentModels: {} };
	for (const request of ["turbo", "provider/", "/model", "provider/model with space", ""]) {
		const resolution = resolveModel("Solo", undefined, config, request);
		assert.equal(resolution.model, undefined, `${JSON.stringify(request)} must not resolve to a fallback model`);
		assert.match(resolution.error ?? "", /role|provider\/model-id|thinking-level|whitespace|empty/i);
	}
});

test("forceModel keeps forcing roles but refuses to override an explicit exact model", () => {
	const config = {
		models: { fast: "cliproxyapi/gemini-3-flash", forced: "cliproxyapi/gpt-6-sol" },
		agentModels: { Explore: "fast" },
		forceModel: "forced",
	};
	// Role requests are still forced, preserving the original forceModel contract.
	assert.deepEqual(resolveModel("Explore", "inherit", config, "fast"), {
		model: "cliproxyapi/gpt-6-sol",
		source: "forced",
		role: "forced",
	});
	assert.deepEqual(resolveModel("Explore", "inherit", config, "inherit"), {
		model: "cliproxyapi/gpt-6-sol",
		source: "forced",
		role: "forced",
	});

	const exactConflict = resolveModel("Explore", "inherit", config, "provider/exact");
	assert.equal(exactConflict.model, undefined);
	assert.match(exactConflict.error ?? "", /forceModel.*would override/i);

	const same = resolveModel("Explore", "inherit", config, "cliproxyapi/gpt-6-sol");
	assert.equal(same.model, "cliproxyapi/gpt-6-sol");
	assert.equal(same.source, "forced");
	assert.equal(same.exact, true);
});

test("a token budget is read from config.json", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-config-"));
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ budget: { maxTokensPerTask: 50000 } }));
		assert.equal(loadConfig(dir, { HOME: dir }).maxTokensPerTask, 50000);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("worktrees are on by default, with a policy that keeps work", () => {
	assert.deepEqual(DEFAULT_CONFIG.worktree, { enabled: true, cleanup: "when-clean" });
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-worktree-config-"));
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ worktree: { enabled: false, cleanup: "never" } }));
		assert.deepEqual(loadConfig(dir, { HOME: dir }).worktree, { enabled: false, cleanup: "never" });
		writeFileSync(join(dir, "config.json"), JSON.stringify({ worktree: { cleanup: "sometimes" } }));
		assert.deepEqual(loadConfig(dir, { HOME: dir }).worktree, { enabled: true, cleanup: "when-clean" }, "unknown policies fall back");
		writeFileSync(join(dir, "config.json"), JSON.stringify({ worktree: { dir: "~/checkouts" } }));
		assert.equal(loadConfig(dir, { HOME: dir }).worktree.dir, "~/checkouts", "the checkout root can be moved");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("nesting defaults to one level and never goes below it", () => {
	assert.equal(DEFAULT_CONFIG.nesting.maxDepth, 2);
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-nesting-config-"));
	try {
		writeFileSync(join(dir, "config.json"), JSON.stringify({ nesting: { maxDepth: 3 } }));
		assert.equal(loadConfig(dir, { HOME: dir }).nesting.maxDepth, 3);
		writeFileSync(join(dir, "config.json"), JSON.stringify({ nesting: { maxDepth: 0 } }));
		assert.equal(loadConfig(dir, { HOME: dir }).nesting.maxDepth, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("per-agent limits are read from config and keep their shape", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-agent-limits-"));
	try {
		writeFileSync(
			join(dir, "config.json"),
			JSON.stringify({ agentLimits: { Explore: { maxTurns: 10 }, "*": { effort: "low" }, broken: "nope" } }),
		);
		const config = loadConfig(dir, { HOME: dir });
		assert.deepEqual(config.agentLimits.Explore, { maxTurns: 10 });
		assert.deepEqual(config.agentLimits["*"], { effort: "low" });
		assert.equal(config.agentLimits.broken, undefined, "a non-object entry is ignored");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
