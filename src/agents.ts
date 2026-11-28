import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export interface AgentDefinition {
	name: string;
	description: string;
	/** Tool selection passed to the child. Undefined means the child's default selection. */
	tools?: string[];
	/** Model override. Undefined means the child inherits the Parent's model. */
	model?: string;
	/** "none" starts the child without discovered extensions, skills, templates, or MCP. */
	extensions: "inherit" | "none";
	systemPrompt: string;
	source: "builtin" | "user";
	filePath?: string;
}

type Frontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
	extensions?: unknown;
};

/** Where the extension ships its own definitions, next to src/. */
export const BUNDLED_AGENTS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "agents");

/**
 * Last-resort definitions if the bundled agent files are missing, so a broken
 * install still offers something to delegate to.
 */
export const BUILTIN_AGENTS: AgentDefinition[] = [
	{
		name: "general",
		description: "General-purpose subagent with every default tool.",
		extensions: "inherit",
		source: "builtin",
		systemPrompt:
			"You are a subagent working on a delegated task. Work autonomously, use the tools you have, and finish by reporting what you did and what you found. Do not ask follow-up questions; the caller cannot reply.",
	},
	{
		name: "explore",
		description: "Codebase exploration: locate code, summarize structure, answer questions about a repository. Read-only instructions are not a sandbox.",
		tools: ["read", "grep", "find", "ls", "bash"],
		extensions: "inherit",
		source: "builtin",
		systemPrompt:
			"You are a read-only exploration subagent. Find and report facts about the codebase. Never modify files. Finish with a compact report: what you looked at, what you found, and file paths worth opening.",
	},
];

/** YAML gives both shapes for a list; accept either and never throw on a bad file. */
function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

export function loadAgentsFromDir(dir: string, source: "builtin" | "user"): AgentDefinition[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}

	const agents: AgentDefinition[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Frontmatter>(content);
		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") continue;

		agents.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" && frontmatter.model.trim() ? frontmatter.model.trim() : undefined,
			extensions: frontmatter.extensions === "none" ? "none" : "inherit",
			systemPrompt: body,
			source,
			filePath,
		});
	}
	return agents;
}

/** User definitions win over bundled ones with the same name. */
export function mergeAgents(bundled: readonly AgentDefinition[], user: readonly AgentDefinition[]): AgentDefinition[] {
	const byName = new Map<string, AgentDefinition>();
	for (const agent of bundled) byName.set(agent.name, agent);
	for (const agent of user) byName.set(agent.name, agent);
	return Array.from(byName.values());
}

export function discoverAgents(): AgentDefinition[] {
	const bundled = loadAgentsFromDir(BUNDLED_AGENTS_DIR, "builtin");
	const user = loadAgentsFromDir(path.join(getAgentDir(), "agents"), "user");
	return mergeAgents(bundled.length > 0 ? bundled : BUILTIN_AGENTS, user);
}

/** The agent menu the Parent sees: names with the descriptions that choose them. */
export function formatRoster(agents: readonly AgentDefinition[], modelFor?: (name: string) => string | undefined): string {
	return agents
		.map((agent) => {
			const model = modelFor?.(agent.name);
			return `- ${agent.name}: ${agent.description}${model ? ` (model: ${model})` : ""}`;
		})
		.join("\n");
}

export function findAgent(name: string): AgentDefinition | undefined {
	const wanted = name.toLowerCase();
	return discoverAgents().find((agent) => agent.name.toLowerCase() === wanted);
}
