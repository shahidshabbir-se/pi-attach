import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BUNDLED_AGENTS_DIR, findAgent, formatRoster, loadAgentsFromDir, mergeAgents } from "../src/agents.ts";

const agentFile = (name: string, description: string, extra = "") =>
	`---\nname: ${name}\ndescription: ${description}\n${extra}---\n\nPrompt for ${name}.\n`;

test("the extension ships Explore and general-purpose definitions", () => {
	const bundled = loadAgentsFromDir(BUNDLED_AGENTS_DIR, "builtin");
	assert.deepEqual(bundled.map((agent) => agent.name).sort(), ["Explore", "general-purpose"]);

	const explore = bundled.find((agent) => agent.name === "Explore")!;
	assert.equal(explore.source, "builtin");
	assert.deepEqual(explore.tools, ["read", "grep", "find", "ls", "bash"]);
	assert.match(explore.systemPrompt, /READ-ONLY/);

	const general = bundled.find((agent) => agent.name === "general-purpose")!;
	assert.equal(general.tools, undefined, "general-purpose keeps every default tool");
});

test("a user definition overrides a bundled one with the same name", () => {
	const dir = mkdtempSync(join(tmpdir(), "subagents-agents-"));
	try {
		writeFileSync(join(dir, "explore.md"), agentFile("Explore", "My own explorer", "tools: read\n"));
		const user = loadAgentsFromDir(dir, "user");
		const bundled = loadAgentsFromDir(BUNDLED_AGENTS_DIR, "builtin");
		const merged = mergeAgents(bundled, user);
		const explore = merged.find((agent) => agent.name === "Explore")!;
		assert.equal(explore.description, "My own explorer");
		assert.equal(explore.source, "user");
		assert.deepEqual(explore.tools, ["read"]);
		assert.equal(merged.length, bundled.length, "an override does not add a row");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agent names resolve case-insensitively", () => {
	assert.equal(findAgent("explore")?.name, "Explore");
	assert.equal(findAgent("GENERAL-PURPOSE")?.name, "general-purpose");
	assert.equal(findAgent("nope"), undefined);
});

test("the roster carries every name with the description that picks it", () => {
	const roster = formatRoster([
		{ name: "Explore", description: "find code", source: "builtin", extensions: "inherit", systemPrompt: "" },
		{ name: "general-purpose", description: "do the work", source: "builtin", extensions: "inherit", systemPrompt: "" },
	]);
	assert.equal(roster, "- Explore: find code\n- general-purpose: do the work");
	assert.equal(
		formatRoster(
			[{ name: "Explore", description: "find code", source: "builtin", extensions: "inherit", systemPrompt: "" }],
			() => "fast",
		),
		"- Explore: find code (model: fast)",
	);
});
