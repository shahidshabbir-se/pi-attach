import { DEFAULT_GLYPHS, type Glyphs } from "./config.ts";
import type { Task, TaskState, TranscriptItem, Usage } from "./tasks.ts";

/** The slice of Pi's Theme the presentation code needs. */
export interface RenderStyle {
	fg(token: string, text: string): string;
	bold(text: string): string;
	/** Optional background painting, used for message blocks. */
	bg?(token: string, text: string): string;
}

export interface RenderEnv {
	style: RenderStyle;
	/** Truncate one line to `width` visible columns. */
	fit(text: string, width: number): string;
	/** Wrap text into lines that each fit `width` visible columns. */
	wrap(text: string, width: number): string[];
	/** Render assistant Markdown with Pi's current theme. */
	markdown?(text: string, width: number): readonly string[];
	measure?(text: string): number;
	tool?(item: TranscriptItem, width: number): readonly string[];
}

export type AgentRow =
	| { kind: "main"; selected: boolean; active?: boolean; hovered?: boolean }
	| {
			kind: "task";
			task: Task;
			selected: boolean;
			active?: boolean;
			hovered?: boolean;
			/** 1 for a nested Task, drawn under its Parent's row. */
			depth?: number;
			/**
			 * The Agent List key this row selects. Direct Tasks use their id; a
			 * nested row names its owner and the nested Task, because the Parent
			 * has to route Enter and x through that owner.
			 */
			hitId?: string;
			/** How many Tasks this one spawned, shown as `(+N)` on its own row. */
			descendants?: number;
	  };

/** Rendered rows plus the row each line belongs to ("main", a Task id, or null). */
export interface AgentListLayout {
	lines: string[];
	hit: Array<string | null>;
}

/** Default frames for a running Task: a single frame means no animation. */
export const DEFAULT_RUNNING_FRAMES = ["●"];

/**
 * The glyph for a state. `running` cycles through the configured frames, so a
 * calm single frame (the default) and a spinner are the same code path.
 */
export function stateGlyph(
	state: TaskState,
	options: { spin?: number; glyphs?: Glyphs; frames?: string[] } = {},
): string {
	if (state === "running") {
		const frames = options.frames && options.frames.length > 0 ? options.frames : DEFAULT_RUNNING_FRAMES;
		return frames[(options.spin ?? 0) % frames.length] ?? frames[0]!;
	}
	const glyphs = options.glyphs ?? DEFAULT_GLYPHS;
	return glyphs[state];
}

const STATE_COLOR: Record<TaskState, string> = {
	running: "accent",
	queued: "dim",
	done: "success",
	failed: "error",
	stopped: "warning",
};

const STATE_WORD: Record<TaskState, string> = {
	running: "running",
	queued: "queued",
	done: "done",
	failed: "failed",
	stopped: "stopped",
};

export function formatElapsed(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
	const hours = Math.floor(minutes / 60);
	return `${hours}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** A short, human-readable description of a tool call, in the style of the built-in rows. */
export function formatToolCall(toolName: string, args: unknown): string {
	const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const first = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const value = record[key];
			if (typeof value === "string" && value.trim()) return value.split("\n")[0].trim();
		}
		return undefined;
	};

	switch (toolName) {
		case "bash": {
			const command = first("command");
			return command ? `$ ${command}` : "$ (command)";
		}
		case "read":
		case "write":
		case "edit":
		case "ls":
			return `${toolName} ${first("path", "file_path") ?? "(path)"}`;
		case "grep":
			return `grep ${first("pattern") ?? ""}`.trim();
		case "find":
			return `find ${first("pattern", "glob") ?? ""}`.trim();
		case "task":
			return `task ${first("agent") ?? ""}`.trim();
		default: {
			const value = first("path", "command", "pattern", "query", "prompt");
			return value ? `${toolName} ${value}` : toolName;
		}
	}
}

/**
 * A short phrase for the one-line status, e.g. `read tasks.ts` or `bash rg`.
 * The full tool call stays in the transcript's native card.
 */
export function formatActivity(toolName: string, args: unknown): string {
	const record = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const text = (key: string): string | undefined =>
		typeof record[key] === "string" && (record[key] as string).trim() ? (record[key] as string).trim() : undefined;
	const base = (value: string) => value.split(/[\\/]/).filter(Boolean).pop() ?? value;
	const clip = (value: string) => (value.length <= 42 ? value : `${value.slice(0, 41)}…`);

	switch (toolName) {
		case "bash": {
			const command = text("command");
			const head = command?.split(/\s+/).slice(0, 2).join(" ") ?? "";
			return clip(head ? `bash ${head}` : "bash");
		}
		case "read":
		case "write":
		case "edit":
		case "ls": {
			const path = text("path") ?? text("file_path");
			return clip(path ? `${toolName} ${base(path)}` : toolName);
		}
		case "grep": {
			const pattern = text("pattern");
			return clip(pattern ? `grep ${pattern}` : "grep");
		}
		case "find": {
			const pattern = text("pattern") ?? text("glob");
			return clip(pattern ? `find ${pattern}` : "find");
		}
		case "task": {
			const agent = text("agent");
			return clip(agent ? `task ${agent}` : "task");
		}
		default:
			return clip(toolName);
	}
}

export function usageLine(usage: Usage | undefined): string | undefined {
	if (!usage) return undefined;
	const parts: string[] = [];
	if (usage.turns !== undefined) parts.push(`${usage.turns} ${usage.turns === 1 ? "turn" : "turns"}`);
	if (usage.inputTokens !== undefined) parts.push(`${compactTokens(usage.inputTokens)} in`);
	if (usage.outputTokens !== undefined) parts.push(`${compactTokens(usage.outputTokens)} out`);
	if (usage.costUsd !== undefined) parts.push(`$${usage.costUsd.toFixed(3)}`);
	if (usage.contextPercent !== undefined) parts.push(`ctx ${Math.round(usage.contextPercent)}%`);
	if (usage.model) parts.push(usage.model);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

/** The shortest honest summary of a finished Task's cost. */
export function compactUsage(usage: Usage | undefined): string | undefined {
	if (!usage) return undefined;
	const parts: string[] = [];
	if (usage.turns !== undefined) parts.push(`${usage.turns}t`);
	if (usage.inputTokens !== undefined) parts.push(`${compactTokens(usage.inputTokens)} in`);
	if (usage.outputTokens !== undefined) parts.push(`${compactTokens(usage.outputTokens)} out`);
	if (usage.costUsd !== undefined && usage.costUsd > 0) parts.push(`$${usage.costUsd.toFixed(3)}`);
	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function compactTokens(tokens: number): string {
	if (tokens < 1000) return String(tokens);
	if (tokens < 1_000_000) return `${(tokens / 1000).toFixed(1)}k`;
	return `${(tokens / 1_000_000).toFixed(1)}M`;
}

/**
 * What a row says about a Task: the live activity while it works, and the
 * delegated title once it is finished.
 */
export function rowLabel(task: Task): string {
	return `${task.agent}  ${task.name || task.title}`;
}

/** Right-aligned row metadata, degraded for narrow terminals. */
export function rowMeta(task: Task, options: { now: number; width: number; detailed: boolean }): string {
	const reference = task.startedAt ?? task.createdAt;
	const elapsed = formatElapsed(Math.max(0, (task.endedAt ?? options.now) - reference));
	const parts: string[] = [];
	if (options.width >= 48) parts.push(`${STATE_WORD[task.state]} · ${elapsed}`);
	else parts.push(STATE_WORD[task.state]);
	if (task.transcriptMissing && options.width >= 60) parts.push("transcript missing");
	const tokens = (task.usage?.inputTokens ?? 0) + (task.usage?.outputTokens ?? 0);
	if (tokens > 0 && options.width >= 56) parts.push(`${compactTokens(tokens)} tok`);
	if (options.detailed && options.width >= 72 && task.usage?.costUsd) parts.push(`$${task.usage.costUsd.toFixed(3)}`);
	return parts.join(" · ");
}

/** One line in the /agents picker: agent, name, state, elapsed and tokens. */
export function pickerLine(task: Task, now: number): string {
	const elapsed = formatElapsed(Math.max(0, (task.endedAt ?? now) - (task.startedAt ?? task.createdAt)));
	const tokens = (task.usage?.inputTokens ?? 0) + (task.usage?.outputTokens ?? 0);
	const parts = [agentLabel(task.agent), task.name || task.title, STATE_WORD[task.state], elapsed];
	if (tokens > 0) parts.push(`${compactTokens(tokens)} tok`);
	return parts.join(" · ");
}

/** The Agent List drawn below the editor. Absent rows produce no lines at all. */
export function agentListLines(
	rows: AgentRow[],
	options: { width: number; now: number; maxRows: number; env: RenderEnv; spin?: number; glyphs?: Glyphs; frames?: string[] },
): string[] {
	return agentListLayout(rows, options).lines;
}

/** Same rendering, plus the mapping the mouse needs to hit-test a row. */
export function agentListLayout(
	rows: AgentRow[],
	options: { width: number; now: number; maxRows: number; env: RenderEnv; spin?: number; glyphs?: Glyphs; frames?: string[] },
): AgentListLayout {
	const { width, now, maxRows, env, spin, glyphs, frames } = options;
	const tasks = rows.filter((row): row is Extract<AgentRow, { kind: "task" }> => row.kind === "task");
	if (tasks.length === 0) return { lines: [], hit: [] };

	const selectedIndex = Math.max(
		0,
		tasks.findIndex((row) => row.selected),
	);
	const windowSize = Math.max(1, maxRows);
	const start = Math.min(Math.max(0, selectedIndex - windowSize + 1), Math.max(0, tasks.length - windowSize));
	const visible = tasks.slice(start, start + windowSize);

	// The Parent row shows whether main is the active view. Task glyphs still
	// describe Task state, so the active marker is the same shape Claude uses.
	const main = rows.find((row) => row.kind === "main");
	const mainMarker = main?.selected ? env.style.fg("accent", "❯ ") : "  ";
	const mainGlyph = main?.active ? env.style.fg("accent", "●") : env.style.fg("dim", "◯");
	const mainLabel = main?.active ? env.style.fg("accent", env.style.bold("main")) : env.style.fg("dim", "main");
	const measure = env.measure ?? ((text: string) => text.length);
	// Keyboard selection is the `❯` marker alone. Mouse hover keeps Pi's native
	// selected-row background, so pointer feedback is not lost.
	const highlight = (line: string, enabled: boolean): string => {
		if (!enabled || !env.style.bg) return line;
		return env.style.bg("selectedBg", line + " ".repeat(Math.max(0, width - measure(line))));
	};
	const lines: string[] = [highlight(env.fit(`${mainMarker}${mainGlyph} ${mainLabel}`, width), Boolean(main?.hovered))];
	const hit: Array<string | null> = ["main"];
	if (start > 0) {
		lines.push(env.fit(env.style.fg("dim", `  +${start} more`), width));
		hit.push(null);
	}

	for (const row of visible) {
		const task = row.task;
		const depth = row.depth ?? 0;
		const marker = row.selected ? env.style.fg("accent", "❯ ") : "  ";
		const glyph = env.style.fg(STATE_COLOR[task.state], stateGlyph(task.state, { spin, glyphs, frames }));
		const color = row.selected || row.active || row.hovered ? "accent" : "text";
		const agentName = env.style.fg(depth > 0 ? "dim" : color, task.agent);
		const rest = rowLabel(task).slice(task.agent.length);
		const label = env.style.fg(depth > 0 ? "dim" : color, rest);
		const meta = env.style.fg("dim", rowMeta(task, { now, width, detailed: row.selected || Boolean(row.active) }));
		const suffixWidth = measure(meta);
		// Nested rows indent and state their own descendant count, as Claude's panel does.
		const indent = depth > 0 ? `${"  ".repeat(depth - 1)}└ ` : "";
		const count = row.descendants ? env.style.fg("dim", ` (+${row.descendants})`) : "";
		const left = env.fit(`${marker}${indent}${glyph} ${agentName}${label}${count}`, Math.max(1, width - suffixWidth - 2));
		const gap = " ".repeat(Math.max(2, width - measure(left) - suffixWidth));
		lines.push(highlight(env.fit(`${left}${gap}${meta}`, width), Boolean(row.hovered)));
		hit.push(row.hitId ?? task.id);
	}

	const hiddenBelow = tasks.length - (start + visible.length);
	if (hiddenBelow > 0) {
		lines.push(env.fit(env.style.fg("dim", `  +${hiddenBelow} more`), width));
		hit.push(null);
	}

	return { lines, hit };
}

/**
 * Contextual key hints for the Agent List, drawn above its rows.
 *
 * Focus is separate from the active view: the list owns the arrows after a
 * child opens, and Esc only blurs it. When the child owns input, the hint says
 * that Esc is destructive so the stop is never a surprise.
 */
export interface AgentListHintOptions {
	/** The list owns the keyboard. */
	focused: boolean;
	/** An inline child view is open below the list. */
	childOpen?: boolean;
	/** The child, not the list, owns the keyboard. */
	childFocused?: boolean;
	/** The selected Task (or viewed child) is running or queued. */
	liveSelection?: boolean;
	/** The selected row is a finished nested Task whose owner can resume it. */
	resumeSelection?: boolean;
	/** Number of live Tasks, for the unfocused summary. */
	activeCount?: number;
}

export function agentListHint(options: AgentListHintOptions): string | undefined {
	const live = options.liveSelection === true;
	if (options.focused) {
		const enter = options.resumeSelection ? "enter resume" : options.childOpen ? "enter switch" : "enter view";
		const parts = ["↑↓ select", enter];
		if (live) parts.push("x stop");
		parts.push(options.childOpen ? "esc focus child" : "esc close list");
		return parts.join(" · ");
	}
	if (options.childOpen && options.childFocused) {
		return live ? "esc stop agent · ↓ list" : "↓ list";
	}
	const active = options.activeCount ?? 0;
	return active > 0 ? `${active} running · ↓ to manage` : undefined;
}

/**
 * The Attach view's header and rule. Kept separate from `attachedLines` so a
 * repaint can refresh the clock and spinner without rendering the transcript.
 */
export function attachedHeader(
	task: Task,
	options: { width: number; env: RenderEnv; now?: number; spin?: number; glyphs?: Glyphs; frames?: string[] },
): [string, string] {
	const { width, env } = options;
	const now = options.now ?? Date.now();
	const reference = task.startedAt ?? task.createdAt;

	const glyph = env.style.fg(
		STATE_COLOR[task.state],
		stateGlyph(task.state, { spin: options.spin, glyphs: options.glyphs, frames: options.frames }),
	);
	const meta = env.style.fg("dim", `${STATE_WORD[task.state]} · ${formatElapsed(Math.max(0, (task.endedAt ?? now) - reference))}`);
	const agentName = env.style.fg("accent", env.style.bold(task.agent));
	return [
		env.fit(`${glyph} ${agentName} ${env.style.fg("dim", "·")} ${task.name || task.title} ${env.style.fg("dim", "—")} ${meta}`, width),
		env.fit(env.style.fg("borderMuted", "─".repeat(Math.max(0, width))), width),
	];
}

/**
 * The Subagent transcript shown while Attached. The first two lines are the
 * header and its rule; the rest is the conversation.
 */
export function attachedLines(
	task: Task,
	options: { width: number; env: RenderEnv; maxItems?: number; now?: number; spin?: number; glyphs?: Glyphs; frames?: string[] },
): string[] {
	const { width, env } = options;
	const lines = attachedHeader(task, options);

	if (task.transcriptMissing) {
		lines.push(env.fit(env.style.fg("warning", "Transcript file is missing; nothing to show."), width));
	} else {
		if (task.state === "queued") lines.push(env.fit(env.style.fg("dim", "Queued; it starts when a slot frees up."), width));
		if (task.transcript.length === 0 && task.state !== "queued") {
			lines.push(env.fit(env.style.fg("dim", "Waiting for output…"), width));
		}

		const items = options.maxItems ? task.transcript.slice(-options.maxItems) : task.transcript;
		for (const item of items) {
			lines.push(...transcriptLines(item, width, env));
		}

		if (task.state === "failed" && task.error) {
			lines.push(...env.wrap(env.style.fg("error", `Error: ${task.error}`), width));
		}

		// Pi's own footer reports the Parent's model and context, which would be
		// misleading here, so the child's usage is shown in its own transcript.
		const usage = usageLine(task.usage);
		if (usage && task.state !== "running") {
			lines.push("");
			lines.push(env.fit(env.style.fg("dim", usage), width));
		}

		if (task.state === "running") {
			lines.push("");
			const spinner = stateGlyph("running", { spin: options.spin, glyphs: options.glyphs, frames: options.frames });
			lines.push(env.fit(`${env.style.fg("accent", spinner)} ${env.style.fg("dim", task.activity ?? "working")}`, width));
		}
	}

	return lines;
}

/**
 * A message block: Pi paints user content on a background, so a delegated
 * prompt matches. Every line is padded to the full width first, so the
 * background is a block rather than a ragged run behind the words.
 */
function messageBlock(text: string, width: number, env: RenderEnv): string[] {
	const inner = Math.max(1, width - 2);
	const measure = env.measure ?? ((value: string) => value.length);
	return env.wrap(text, inner).map((line) => {
		const clipped = env.fit(line, inner);
		const padded = ` ${clipped}${" ".repeat(Math.max(0, width - 2 - measure(clipped)))} `;
		return env.style.bg ? env.style.bg("userMessageBg", env.fit(padded, width)) : padded;
	});
}

function transcriptLines(item: TranscriptItem, width: number, env: RenderEnv): string[] {
	if (item.kind === "prompt" || item.kind === "steering") {
		const label = item.kind === "prompt" ? "From main" : "From you";
		return [
			env.style.fg("dim", label),
			...messageBlock(item.text, width, env),
			"",
		];
	}
	if (item.kind === "assistant") {
		const body = env.markdown ? [...env.markdown(item.text, width)] : env.wrap(item.text, width);
		return [...body, ""];
	}
	if (item.kind === "tool") {
		if (env.tool && item.toolName) return [...env.tool(item, width), ""];
		const glyph = item.status === "error" ? env.style.fg("error", "✗") : env.style.fg("success", "·");
		return [env.fit(`  ${glyph} ${env.style.fg("muted", item.text)}`, width)];
	}
	return env.wrap(env.style.fg("warning", item.text), width);
}

/** Display name for an agent: the definition name, capitalised, without touching the rest. */
export function agentLabel(name: string): string {
	return name.length === 0 ? name : `${name[0]?.toUpperCase() ?? ""}${name.slice(1)}`;
}

/** The launch entry offers navigation only while its Task is live. */
export function launchLine(agent: string, title: string, env: RenderEnv, state?: TaskState): string {
	const hint = state === "running" || state === "queued" ? env.style.fg("dim", " · ↓ to manage") : "";
	return `${env.style.fg("accent", "◇")} ${env.style.bold(agentLabel(agent))} ${env.style.fg("dim", "·")} ${title}${hint}`;
}

/**
 * One line per Delivery: outcome, agent, task, duration and usage. The answer
 * itself is only rendered when the message is expanded.
 */
export function deliveryHeadline(
	state: "done" | "failed" | "stopped",
	agent: string,
	title: string,
	env: RenderEnv,
	options: { expanded: boolean; usage?: Usage; elapsedMs?: number; glyphs?: Glyphs },
): string {
	const glyphs = options.glyphs ?? DEFAULT_GLYPHS;
	const glyph =
		state === "done"
			? env.style.fg("success", glyphs.done)
			: state === "failed"
				? env.style.fg("error", glyphs.failed)
				: env.style.fg("warning", glyphs.stopped);
	const word = state === "done" ? "completed" : state === "failed" ? "failed" : "stopped";
	const parts = [word];
	if (options.expanded) {
		if (options.elapsedMs !== undefined) parts.push(formatElapsed(options.elapsedMs));
		const usage = compactUsage(options.usage);
		if (usage) parts.push(usage);
	} else {
		parts.push("ctrl+o");
	}
	parts.push("/agents to view");
	const tail = parts.join(" · ");
	return `${glyph} ${env.style.bold(agentLabel(agent))} ${env.style.fg("dim", "·")} ${title} ${env.style.fg("dim", `— ${tail}`)}`;
}
