import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentLimits } from "./agents.ts";

/** One glyph per settled state. Unicode by default; swap in Nerd Font glyphs here. */
export interface Glyphs {
	queued: string;
	done: string;
	failed: string;
	stopped: string;
}

export const DEFAULT_GLYPHS: Glyphs = {
	queued: "◌",
	done: "✓",
	failed: "✗",
	stopped: "■",
};

/** Currently-running indicator: one frame means a static glyph. */
export interface Animation {
	frames: string[];
	intervalMs: number;
}

export const DEFAULT_ANIMATION: Animation = { frames: ["●"], intervalMs: 1000 };

export interface SubagentsConfig {
	/** Key that focuses the Agent List. Extension shortcuts are literal strings in Pi, so this cannot live in keybindings.json. */
	key: string;
	/** Running Subagents allowed at once per Parent. Further Tasks queue. */
	concurrency: number;
	/** Rows the Agent List shows before collapsing the rest into a summary row. */
	maxRows: number;
	/** Per-state glyphs, so a font with icon glyphs can be used without editing code. */
	glyphs: Glyphs;
	/** Optional animation for a running Task; a single frame keeps it static. */
	animation: Animation;
	/** A message to a running Subagent steers it now, or queues until it finishes. */
	messageMode: "steer" | "queue";
	/** Named model roles, e.g. { "fast": "provider/cheap-model" }. */
	models: Record<string, string>;
	/** Model role or id per agent name; `"*"` sets the default for unnamed agents. */
	agentModels: Record<string, string>;
	/** Force every Subagent onto this role or id, ignoring files and per-Task requests. */
	forceModel?: string;
	/** Stop a Task that spends more than this many tokens, delivering what it produced. */
	maxTokensPerTask?: number;
	/** Per-agent limits; beats the agent file. `"*"` is the default for agents without an entry. */
	agentLimits: Record<string, Partial<AgentLimits>>;
	/** Worktree isolation for agents that ask for it. */
	worktree: WorktreeConfig;
	/** How deep Subagents may delegate. 1 means they cannot; 2 allows one nested level. */
	nesting: { maxDepth: number };
	/**
	 * How a Subagent runs. `pty` is the default: a real interactive child on a
	 * pseudo-terminal, so its own TUI can be attached to. `rpc` is the headless
	 * fallback whose events are reconstructed in Pi, and needs no native module.
	 */
	transport: "rpc" | "pty";
	/** When transport is `pty`, Enter on a running Subagent hands it the terminal. */
	handoff: boolean;
}

export interface WorktreeConfig {
	/** Kill switch: false runs every Task in the Parent's directory, whatever the agent asks for. */
	enabled: boolean;
	/**
	 * When the working directory is reclaimed. The branch always survives, so
	 * `always` discards the checkout, not the work.
	 */
	cleanup: "when-clean" | "always" | "never";
	/** Directory holding the checkouts. Defaults to `<agent dir>/worktrees`. */
	dir?: string;
}

export const DEFAULT_CONFIG: SubagentsConfig = {
	key: "ctrl+shift+a",
	concurrency: 4,
	maxRows: 8,
	glyphs: DEFAULT_GLYPHS,
	animation: DEFAULT_ANIMATION,
	messageMode: "steer",
	models: {},
	agentModels: {},
	agentLimits: {},
	worktree: { enabled: true, cleanup: "when-clean" },
	nesting: { maxDepth: 2 },
	transport: "pty",
	handoff: true,
};

function readStringMap(value: unknown): Record<string, string> {
	if (typeof value !== "object" || value === null) return {};
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry === "string" && entry.trim()) result[key] = entry.trim();
	}
	return result;
}

export type ModelSource = "forced" | "request" | "agent-mapping" | "frontmatter" | "default-mapping" | "inherit";

export interface ModelResolution {
	/** The model id to pass to the child, or undefined when it inherits the Parent's. */
	model?: string;
	/** Which layer decided, so a failure can name it. */
	source: ModelSource;
	/** The role as written (e.g. "fast"), for display. */
	role?: string;
	/** True when the request was an exact provider/model-id rather than a declared role. */
	exact?: boolean;
	/** Set when the request cannot be honoured. Callers must fail instead of falling back. */
	error?: string;
}

/** The declared model roles, for an error that tells the caller what would have worked. */
function roleHint(config: Pick<SubagentsConfig, "models">): string {
	const roles = Object.keys(config.models);
	return roles.length > 0 ? `a declared role (${roles.join(", ")})` : "a declared role (none are configured)";
}

/**
 * A per-Task model must be a declared role or an exact `provider/model-id`.
 * Bare model ids are deliberately rejected here: Pi's own `--model` falls back
 * to fuzzy matching when the exact id is not found, which is the silent
 * substitution this request is meant to avoid.
 */
function exactRequestProblem(value: string, config: Pick<SubagentsConfig, "models">): string | undefined {
	if (!value) return `The task model is empty. Use ${roleHint(config)} or an exact provider/model-id.`;
	if (/\s/.test(value)) {
		return `Malformed model "${value}": a provider/model-id cannot contain whitespace. Use ${roleHint(config)} or an exact provider/model-id.`;
	}
	const slash = value.indexOf("/");
	if (slash <= 0 || slash === value.length - 1) {
		return `Unknown model "${value}". Use ${roleHint(config)} or an exact provider/model-id (provider/model).`;
	}
	return undefined;
}

/**
 * Which model a Subagent runs on. Roles keep machine-specific model ids out of
 * agent files: an agent asks for `fast`, the config decides what fast means.
 *
 * Order, matching Claude Code's layering: the Parent's per-Task request, an
 * explicit config entry for this agent, the agent file, the `*` default, then
 * inheritance. `inherit` at any layer stops the search.
 *
 * Unlike earlier releases, an unrecognised per-Task request is an error, not a
 * warning with a fallback, and a per-Task request that `forceModel` would
 * override is an error instead of being silently replaced.
 */
export function resolveModel(
	agentName: string,
	agentModel: string | undefined,
	config: Pick<SubagentsConfig, "models" | "agentModels" | "forceModel">,
	requested?: string,
): ModelResolution {
	const layer = (value: string, source: ModelSource): ModelResolution =>
		value === "inherit" ? { source: "inherit", role: "inherit" } : { model: config.models[value] ?? value, source, role: value };

	const forced = config.forceModel ? layer(config.forceModel, "forced") : undefined;

	if (requested !== undefined) {
		const written = requested.trim();
		let requestedResolution: ModelResolution;
		if (written === "inherit") {
			requestedResolution = { source: "inherit", role: "inherit" };
		} else if (config.models[written]) {
			requestedResolution = layer(written, "request");
		} else {
			const problem = exactRequestProblem(written, config);
			requestedResolution = problem
				? { source: "request", role: written, exact: true, error: problem }
				: { model: written, source: "request", exact: true };
		}

		if (requestedResolution.error) return requestedResolution;

		if (forced) {
			// Roles keep their historical behavior: forceModel is a deliberate
			// "one model for everyone" switch. An exact id is different: it names
			// a specific model, so a conflict is an error, never a replacement.
			if (!requestedResolution.exact) return forced;
			const sameModel = forced.source === "inherit"
				? false
				: requestedResolution.source !== "inherit" && requestedResolution.model === forced.model;
			if (!sameModel) {
				const forcedText = forced.source === "inherit" ? "inherit" : `"${forced.model}"`;
				return {
					source: "request",
					role: requestedResolution.role,
					exact: true,
					error: `Cannot use model "${written}": forceModel is ${forcedText} and would override it. Remove forceModel or request the forced model explicitly.`,
				};
			}
			return { ...forced, role: requestedResolution.role, exact: true };
		}
		return requestedResolution;
	}

	if (forced) return forced;

	const mapped = config.agentModels[agentName];
	if (mapped) return layer(mapped, "agent-mapping");
	if (agentModel) return layer(agentModel, "frontmatter");
	if (config.agentModels["*"]) return layer(config.agentModels["*"], "default-mapping");
	return { source: "inherit" };
}

function readAnimation(value: unknown): Animation {
	if (typeof value !== "object" || value === null) return DEFAULT_ANIMATION;
	const raw = value as Record<string, unknown>;
	const frames = Array.isArray(raw.frames)
		? raw.frames.filter((frame): frame is string => typeof frame === "string" && frame.length > 0)
		: DEFAULT_ANIMATION.frames;
	const intervalMs = typeof raw.intervalMs === "number" && raw.intervalMs >= 100 ? Math.floor(raw.intervalMs) : DEFAULT_ANIMATION.intervalMs;
	return { frames: frames.length > 0 ? frames : DEFAULT_ANIMATION.frames, intervalMs };
}

function readAgentLimits(value: unknown): Record<string, Partial<AgentLimits>> {
	if (typeof value !== "object" || value === null) return {};
	const result: Record<string, Partial<AgentLimits>> = {};
	for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
		result[name] = entry as Partial<AgentLimits>;
	}
	return result;
}

function readWorktree(value: unknown): WorktreeConfig {
	const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
	const cleanup = raw.cleanup === "always" || raw.cleanup === "never" ? raw.cleanup : "when-clean";
	const dir = typeof raw.dir === "string" && raw.dir.trim() ? raw.dir.trim() : undefined;
	return dir ? { enabled: raw.enabled !== false, cleanup, dir } : { enabled: raw.enabled !== false, cleanup };
}

function positiveInteger(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Where pi-attach looks for configuration, most specific first. */
export function configPaths(extensionDir: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const paths: string[] = [];
	if (env.PI_ATTACH_CONFIG) paths.push(env.PI_ATTACH_CONFIG);
	const home = env.HOME ?? env.USERPROFILE;
	if (home) paths.push(path.join(home, ".pi", "agent", "pi-attach.json"));
	paths.push(path.join(extensionDir, "config.json"));
	return paths;
}

export function loadConfig(extensionDir: string, env: NodeJS.ProcessEnv = process.env): SubagentsConfig {
	let raw: Record<string, unknown> | undefined;
	for (const file of configPaths(extensionDir, env)) {
		try {
			raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, unknown>;
			break;
		} catch {
			// Missing or unreadable file: fall through to the next location.
		}
	}
	if (!raw) return DEFAULT_CONFIG;
	const glyphs = typeof raw.glyphs === "object" && raw.glyphs !== null ? (raw.glyphs as Record<string, unknown>) : {};
	const pick = (name: keyof Glyphs): string => {
		const value = glyphs[name];
		return typeof value === "string" && value.length > 0 ? value : DEFAULT_GLYPHS[name];
	};

	return {
		key: typeof raw.key === "string" && raw.key.trim() ? raw.key.trim() : DEFAULT_CONFIG.key,
		concurrency: positiveInteger(raw.concurrency, DEFAULT_CONFIG.concurrency),
		maxRows: positiveInteger(raw.maxRows, DEFAULT_CONFIG.maxRows),
		glyphs: { queued: pick("queued"), done: pick("done"), failed: pick("failed"), stopped: pick("stopped") },
		animation: readAnimation(raw.animation),
		messageMode: raw.messageMode === "queue" ? "queue" : "steer",
		models: readStringMap(raw.models),
		agentModels: readStringMap(raw.agentModels),
		forceModel: typeof raw.forceModel === "string" && raw.forceModel.trim() ? raw.forceModel.trim() : undefined,
		agentLimits: readAgentLimits(raw.agentLimits),
		worktree: readWorktree(raw.worktree),
		nesting: {
			maxDepth: Math.max(1, positiveInteger((raw.nesting as Record<string, unknown> | undefined)?.maxDepth, DEFAULT_CONFIG.nesting.maxDepth)),
		},
		transport: raw.transport === "rpc" ? "rpc" : DEFAULT_CONFIG.transport,
		handoff: raw.handoff !== false,
		maxTokensPerTask:
			typeof (raw.budget as Record<string, unknown> | undefined)?.maxTokensPerTask === "number"
				? Math.max(1_000, Math.floor((raw.budget as Record<string, number>).maxTokensPerTask))
				: undefined,
	};
}
