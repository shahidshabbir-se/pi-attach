import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createFilteredAgentDir, missingServers, readServers, serverNames } from "../src/mcp.ts";

function fixture(): { root: string; cwd: string; agentDir: string } {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-mcp-"));
	const cwd = join(root, "project");
	const agentDir = join(root, "agent");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(agentDir, "mcp.json"),
		JSON.stringify({ mcpServers: { alpha: { command: "node" }, beta: { command: "node" } } }),
	);
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "tokyo-night" }));
	writeFileSync(join(agentDir, "extensions", "guard.ts"), "export default () => {};\n");
	writeFileSync(join(cwd, ".pi", "mcp.json"), JSON.stringify({ mcpServers: { project: { command: "node" } } }));
	return { root, cwd, agentDir };
}

test("user and project servers are both discovered, project last", () => {
	const { root, cwd, agentDir } = fixture();
	try {
		assert.deepEqual(serverNames(cwd, agentDir).sort(), ["alpha", "beta", "project"]);
		assert.deepEqual(Object.keys(readServers(cwd, agentDir)).sort(), ["alpha", "beta", "project"]);
		assert.deepEqual(missingServers(["alpha", "nope", " project"], cwd, agentDir), ["nope"], "names are trimmed, unknown names reported");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("the filtered agent directory holds only the named servers, and links everything else", () => {
	const { root, cwd, agentDir } = fixture();
	try {
		const target = join(root, "mirror");
		createFilteredAgentDir(target, ["alpha"], cwd, agentDir);

		const filtered = JSON.parse(readFileSync(join(target, "mcp.json"), "utf-8"));
		assert.deepEqual(Object.keys(filtered.mcpServers), ["alpha"], "beta never connects");
		assert.equal(filtered.mcpServers.alpha.command, "node");

		assert.ok(lstatSync(join(target, "settings.json")).isSymbolicLink(), "settings stay the real file");
		assert.equal(JSON.parse(readFileSync(join(target, "settings.json"), "utf-8")).theme, "tokyo-night");
		assert.ok(lstatSync(join(target, "extensions")).isSymbolicLink(), "extensions still load, so guardrails survive");
		assert.ok(lstatSync(join(target, "extensions", "guard.ts")).isFile(), "and resolve through the link");

		// Removing the mirror must not touch the real files behind the links.
		rmSync(target, { recursive: true, force: true });
		assert.equal(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf-8")).mcpServers.beta.command, "node");
		assert.ok(lstatSync(join(agentDir, "settings.json")).isFile());
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a project server can be kept by name even though it is not global", () => {
	const { root, cwd, agentDir } = fixture();
	try {
		const target = join(root, "mirror2");
		createFilteredAgentDir(target, ["project"], cwd, agentDir);
		const filtered = JSON.parse(readFileSync(join(target, "mcp.json"), "utf-8"));
		assert.deepEqual(Object.keys(filtered.mcpServers), ["project"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
