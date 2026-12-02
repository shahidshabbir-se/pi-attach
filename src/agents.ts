import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { missingServers } from "./mcp.ts";

/** Thinking levels Pi accepts for `--thinking`. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
	return typeof value === "string" && THINKING_LEVELS.includes(value as ThinkingLevel);
}

/**
 * What an agent file may bound. Every field maps onto something a child Pi can
 * actually be told at launch, so none of them is decorative.
 */
export interface AgentLimits {
	/** Stop the child after this many assistant turns, delivering what it produced. */
	maxTurns?: number;
	/** `--thinking` level for this agent. */
	effort?: ThinkingLevel;
	/** Skills to preload by path, or "none" to start the child without skills. */
	skills?: string[] | "none";
	/** MCP servers this agent may use, or "none". Others are excluded by tool pattern. */
	mcpServers?: string[] | "none";
	/** Extension files loaded into the child, in order. */
	hooks?: string[];
	/** Files whose contents are appended to the agent's system prompt. */
	memory?: string[];
	/** "none" starts the child without AGENTS.md / CLAUDE.md discovery. */
	contextFiles?: "inherit" | "none";
}

/** The limits a single Task launches with, after agent files and config are merged. */
export type LaunchLimits = AgentLimits;

export interface AgentDefinition {
	name: string;
	description: string;
	/** Tool selection passed to the child. Undefined means the child's default selection. */
	tools?: string[];
	/** Model override. Undefined means the child inherits the Parent's model. */
	model?: string;
	/** "none" starts the child without discovered extensions, skills, templates, or MCP. */
	extensions: "inherit" | "none";
	/** Bounds and capabilities this agent asks for. Absent means "no limits". */
	limits?: AgentLimits;
	/** Run this agent in its own git worktree. */
	worktree?: boolean;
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
	maxTurns?: unknown;
	effort?: unknown;
	skills?: unknown;
	mcpServers?: unknown;
	hooks?: unknown;
	memory?: unknown;
	context?: unknown;
	worktree?: unknown;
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
		limits: {},
		worktree: false,
		source: "builtin",
		systemPrompt:
			"You are a subagent working on a delegated task. Work autonomously, use the tools you have, and finish by reporting what you did and what you found. Do not ask follow-up questions; the caller cannot reply.",
	},
	{
		name: "explore",
		description: "Codebase exploration: locate code, summarize structure, answer questions about a repository. Read-only instructions are not a sandbox.",
		tools: ["read", "grep", "find", "ls", "bash"],
		extensions: "inherit",
		limits: {},
		worktree: false,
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

/** A list field that also accepts the literal `none`. */
function parseListOrNone(value: unknown): string[] | "none" | undefined {
	if (typeof value === "string" && value.trim().toLowerCase() === "none") return "none";
	if (Array.isArray(value) && value.length === 0) return "none";
	return parseToolList(value);
}

function parseLimits(frontmatter: Frontmatter): AgentLimits {
	const limits: AgentLimits = {};
	const turns = typeof frontmatter.maxTurns === "number" ? frontmatter.maxTurns : Number.parseInt(String(frontmatter.maxTurns ?? ""), 10);
	if (Number.isFinite(turns) && turns > 0) limits.maxTurns = Math.floor(turns);
	if (typeof frontmatter.effort === "string" && frontmatter.effort.trim()) limits.effort = frontmatter.effort.trim() as ThinkingLevel;

	const skills = parseListOrNone(frontmatter.skills);
	if (skills) limits.skills = skills;
	const mcpServers = parseListOrNone(frontmatter.mcpServers);
	if (mcpServers) limits.mcpServers = mcpServers;
	const hooks = parseToolList(frontmatter.hooks);
	if (hooks) limits.hooks = hooks;
	const memory = parseToolList(frontmatter.memory);
	if (memory) limits.memory = memory;
	if (frontmatter.context === "none") limits.contextFiles = "none";
	else if (frontmatter.context === "inherit") limits.contextFiles = "inherit";

	return limits;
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
			limits: parseLimits(frontmatter),
			worktree: frontmatter.worktree === true || frontmatter.worktree === "true",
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
	for (const agent of bundled) byName.set(agent.name.toLowerCase(), agent);
	for (const agent of user) byName.set(agent.name.toLowerCase(), agent);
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
			const limits = agent.limits ?? {};
			const details: string[] = [];
			if (model) details.push(`model: ${model}`);
			if (agent.worktree) details.push("isolated worktree");
			if (limits.maxTurns) details.push(`≤${limits.maxTurns} turns`);
			if (limits.effort) details.push(`effort ${limits.effort}`);
			if (limits.skills === "none") details.push("no skills");
			if (limits.contextFiles === "none") details.push("no context files");
			return `- ${agent.name}: ${agent.description}${details.length > 0 ? ` (${details.join("; ")})` : ""}`;
		})
		.join("\n");
}

export function findAgent(name: string): AgentDefinition | undefined {
	const wanted = name.toLowerCase();
	return discoverAgents().find((agent) => agent.name.toLowerCase() === wanted);
}

function isDefined<T>(value: T | undefined): value is T {
	return value !== undefined;
}

/**
 * Merge config over an agent file and check what can only be checked against a
 * working directory: paths that must exist, and a level Pi would reject.
 * Config wins, matching the model layer.
 */
export function resolveLimits(
	agent: AgentDefinition,
	override: Partial<AgentLimits> | undefined,
	cwd: string,
): { limits: LaunchLimits } | { error: string } {
	const merged: AgentLimits = { ...(agent.limits ?? {}) };
	for (const key of Object.keys(override ?? {}) as Array<keyof AgentLimits>) {
		const value = override?.[key];
		if (isDefined(value)) (merged as Record<string, unknown>)[key] = value;
	}

	if (merged.maxTurns !== undefined && (!Number.isFinite(merged.maxTurns) || merged.maxTurns <= 0)) {
		return { error: `${agent.name}: maxTurns must be a positive number, got ${JSON.stringify(merged.maxTurns)}.` };
	}
	if (merged.effort !== undefined && !isThinkingLevel(merged.effort)) {
		return { error: `${agent.name}: effort "${merged.effort}" is not a thinking level. Use one of ${THINKING_LEVELS.join(", ")}.` };
	}

	const check = (field: keyof AgentLimits, values: string[] | "none" | undefined, kind: "path" | "file"): string | undefined => {
		if (!values || values === "none") return undefined;
		for (const value of values) {
			const resolved = path.resolve(cwd, value);
			if (!fs.existsSync(resolved)) return `${agent.name}: ${field} "${value}" does not exist (looked for ${resolved}).`;
			if (kind === "file" && !fs.statSync(resolved).isFile()) return `${agent.name}: ${field} "${value}" is not a file.`;
		}
		return undefined;
	};

	if (Array.isArray(merged.mcpServers)) {
		const missing = missingServers(merged.mcpServers, cwd);
		if (missing.length > 0) return { error: `${agent.name}: mcpServers ${missing.map((name) => `"${name}"`).join(", ")} not found in mcp.json.` };
	}

	const errors = [
		check("skills", merged.skills, "path"),
		check("hooks", merged.hooks, "file"),
		check("memory", merged.memory, "file"),
	].filter((entry): entry is string => Boolean(entry));
	if (errors.length > 0) return { error: errors[0]! };

	// Absolute paths, because the child may run in a worktree where a relative
	// path would resolve somewhere else.
	const absolute = (values: string[] | undefined) => values?.map((value) => path.resolve(cwd, value));
	return {
		limits: {
			...merged,
			skills: merged.skills === "none" ? "none" : absolute(merged.skills),
			hooks: absolute(merged.hooks),
			memory: absolute(merged.memory),
		},
	};
}

/** Memory files, capped so an agent's prompt cannot be swamped by notes. */
export function readMemory(files: readonly string[] | undefined, cwd: string, maxChars = 16_000): { text?: string; error?: string } {
	if (!files || files.length === 0) return {};
	const parts: string[] = [];
	let budget = maxChars;
	for (const file of files) {
		let content: string;
		try {
			content = fs.readFileSync(path.resolve(cwd, file), "utf-8").trim();
		} catch (error) {
			return { error: `${file}: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (!content) continue;
		const slice = content.length > budget ? `${content.slice(0, budget)}\n[memory truncated]` : content;
		budget -= slice.length;
		parts.push(`From ${file}:\n${slice}`);
		if (budget <= 0) break;
	}
	if (parts.length === 0) return {};
	return { text: `# Memory\n\nThe following notes were provided with your agent definition.\n\n${parts.join("\n\n")}` };
}
