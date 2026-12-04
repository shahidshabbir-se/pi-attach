import { AGENT_MENTION_GUIDELINE } from "./agent-mentions.ts";
import { formatRoster, type AgentDefinition } from "./agents.ts";

/** The one-line entry for the `task` tool in Pi's Available tools section. */
export const TASK_PROMPT_SNIPPET = "Delegate broad exploration or independent substantial work to a background subagent";

export const TASK_WAIT_GUIDANCE = "While a task is pending, do not repeat its work or start fixes that depend on its findings. Continue only work that is independent. If nothing independent remains, end your turn and let the completion notification restart it. Do not poll or re-delegate.";

/**
 * The model-facing description of the `task` tool. It states the two cases that
 * repay a background context — discovery before it starts, and work that can
 * proceed independently — and the direct cases that do not.
 */
export function taskDescription(
	agents: readonly AgentDefinition[],
	modelFor?: (name: string) => string | undefined,
): string {
	return [
		"Delegate a new task to a background Subagent with agent and prompt, or continue a finished Task owned by this session with resume (its handle) and prompt. Returns a handle immediately; the result arrives later as a completion notification. Issue several calls for independent work in parallel.",
		'',
		'Use task before broad codebase exploration (for example "find every caller of X", "locate all implementations of Y across packages", or "trace how Z fits together") and for independent substantial work (a multi-step implementation, review, or research job). For a single known path, one symbol lookup, or a search you can finish in one or two direct calls, use direct tools instead.',
		'',
		"Available agents:",
		formatRoster(agents, modelFor),
	].join("\n");
}

/**
 * Tool-specific rules for the `task` tool. They name the tool in every bullet,
 * because Pi appends them flat to the system prompt's rules with no grouping.
 */
export function taskPromptGuidelines(agents: readonly AgentDefinition[]): string[] {
	const has = (name: string) => agents.some((agent) => agent.name.toLowerCase() === name);
	const exploration = has("explore")
		? 'Before you start exploring a broad request, call task with agent: "explore": when answering needs several searches or reading across multiple files — for example "find every caller of X", "locate all implementations of Y across packages", or "which files define and use Z" — delegate it and name the breadth ("quick", "medium", or "very thorough"). Do this before your first search or file read, not after exploring yourself.'
		: 'Before you start exploring a broad request, delegate it to an exploration agent when answering needs several searches or reading across multiple files — for example "find every caller of X" or "locate all implementations of Y across packages". Do this before your first search or file read, not after exploring yourself.';

	return [
		"Use task for a self-contained piece of work that can run independently; it returns immediately and the result arrives later as a completion notification.",
		exploration,
		"Do not use task for a direct single lookup: a known path, one symbol, or a question one or two direct tool calls can answer should be read or searched directly. If the user asks you to do it yourself or names an agent to use, follow that request.",
		"Use task for independent substantial work — a multi-step implementation, review, or research job — with a complete, self-contained prompt. Do not delegate a small edit, a simple question, or work that depends on decisions you have not made yet.",
		...(has("web-researcher")
			? ["For public pages, use a direct web-fetch tool when available. Otherwise use task with web-researcher, providing full URLs and the question. Use authenticated integrations for private resources."]
			: []),
		TASK_WAIT_GUIDANCE,
		'If a finished Task did not deliver the requested work, verify what is missing and prefer task({ resume: handle, prompt: "focused follow-up" }) to launching a replacement. Reuse its saved context; start a new Task only when resume is unavailable or you need a different worker.',
		"Issue several task calls when the work is independent; they run concurrently.",
		'Pass task a short Title Case name (3-6 words, no trailing period) that says what the Task does, such as "Inspect ADR files"; it labels the Task in the interface.',
		'task\'s optional model argument takes a declared role such as "fast" or an exact provider/model-id such as "provider/model"; it never falls back to another model. Omit it unless the Task genuinely needs a different model from the agent\'s configured one.',
		'task\'s optional reasoning argument sets this Task\'s thinking level (off, minimal, low, medium, high, xhigh, max); an unsupported level fails instead of being clamped. Omit it to use the agent\'s configured effort.',
		"Pass isolate: true only when a Task writes files that must not land in the Parent's working tree; the Delivery then names the branch and how to merge it.",
		AGENT_MENTION_GUIDELINE,
	];
}
