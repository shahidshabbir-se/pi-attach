import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

/** Server definitions Pi would read for this directory: global first, then the project. */
export function readServers(cwd: string, agentDir = getAgentDir()): Record<string, unknown> {
	const servers: Record<string, unknown> = {};
	for (const file of [path.join(agentDir, "mcp.json"), path.join(cwd, ".pi", "mcp.json")]) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(fs.readFileSync(file, "utf-8"));
		} catch {
			continue;
		}
		const entries = (parsed as { mcpServers?: unknown })?.mcpServers;
		if (typeof entries !== "object" || entries === null) continue;
		Object.assign(servers, entries as Record<string, unknown>);
	}
	return servers;
}

export function serverNames(cwd: string, agentDir = getAgentDir()): string[] {
	return Object.keys(readServers(cwd, agentDir));
}

/** The servers an agent asked for that no config defines, so a launch can fail naming them. */
export function missingServers(wanted: readonly string[], cwd: string, agentDir = getAgentDir()): string[] {
	const known = new Set(serverNames(cwd, agentDir));
	return wanted.filter((name) => !known.has(name.trim()) || !name.trim());
}

/**
 * A mirror of the agent directory whose `mcp.json` holds only the named
 * servers. Everything else — auth, settings, extensions, skills, models — is a
 * symlink to the real file, so the child behaves normally but connects only to
 * the servers its agent asked for.
 */
export function createFilteredAgentDir(target: string, wanted: readonly string[], cwd: string, agentDir = getAgentDir()): string {
	fs.rmSync(target, { recursive: true, force: true });
	fs.mkdirSync(target, { recursive: true });

	for (const entry of fs.readdirSync(agentDir, { withFileTypes: true })) {
		if (entry.name === "mcp.json") continue;
		const from = path.join(agentDir, entry.name);
		const to = path.join(target, entry.name);
		try {
			fs.symlinkSync(from, to, entry.isDirectory() ? "dir" : "file");
		} catch {
			// Filesystems without symlinks still work for plain files.
			if (entry.isFile()) fs.copyFileSync(from, to);
		}
	}

	const all = readServers(cwd, agentDir);
	const wantedSet = new Set(wanted.map((name) => name.trim()));
	const filtered: Record<string, unknown> = {};
	for (const [name, config] of Object.entries(all)) {
		if (wantedSet.has(name)) filtered[name] = config;
	}

	fs.writeFileSync(path.join(target, "mcp.json"), `${JSON.stringify({ mcpServers: filtered }, null, 2)}\n`, {
		encoding: "utf-8",
		mode: 0o600,
	});
	return target;
}
