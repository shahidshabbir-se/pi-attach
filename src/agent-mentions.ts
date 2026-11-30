import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
} from "@earendil-works/pi-tui";
import type { AgentDefinition } from "./agents.ts";

/** How many declared agents a single `@` menu offers. */
const MAX_AGENT_SUGGESTIONS = 20;

/** The longest agent description a menu row shows before it is clipped. */
const MAX_AGENT_DESCRIPTION = 72;

/**
 * The instruction that turns an `@Name` mention into delegation. It lives on
 * the `task` tool so the Parent sees it whenever the tool is available, not only
 * while the editor menu happens to be open.
 */
export const AGENT_MENTION_GUIDELINE =
	'An agent mention such as @explore or @agent-explore selects that declared agent for the task: call task with that agent and write a complete, self-contained prompt from the user\'s request. The mention chooses the agent; it is not the prompt, and you must not answer the request yourself.';

/** Add an explicit parent-facing instruction only for a bare, declared agent mention. */
export function expandBareAgentMention(text: string, agents: readonly AgentDefinition[]): string | undefined {
	const match = /^\s*@(?:agent-)?([^\s@]+)\s*$/iu.exec(text);
	if (!match) return undefined;
	const agent = agents.find((entry) => entry.name.toLowerCase() === match[1]!.toLowerCase());
	if (!agent) return undefined;
	return `${text.trim()}\n\nDelegate to the ${agent.name} agent using the task tool. Write a complete task prompt based on the most recent actionable user request and relevant conversation context; do not investigate or perform that task yourself. If there is no actionable request in the conversation, ask what to delegate.`;
}

export interface AgentMention {
	/** The canonical agent name written after `@`, before any `agent-` alias. */
	query: string;
	/** The `@` token as it appears before the cursor, including the `@`. */
	prefix: string;
}

/**
 * The `@` token ending at the cursor, if any. Matches Pi's built-in file
 * mention shape: the token starts at the beginning of a line or after a
 * boundary character, and ends at whitespace or another `@`.
 */
export function findAgentMention(lines: readonly string[], cursorLine: number, cursorCol: number): AgentMention | undefined {
	const line = lines[cursorLine] ?? "";
	const beforeCursor = line.slice(0, cursorCol);
	const match = /(?:^|[\s([{<`])@([^\s@]*)$/u.exec(beforeCursor);
	if (!match) return undefined;

	const raw = match[1] ?? "";
	// `@agent-Explore` is the explicit form Claude Code accepts when the menu
	// is not used; it is an alias, not a second agent name.
	const query = raw.toLowerCase().startsWith("agent-") ? raw.slice("agent-".length) : raw;
	return { query, prefix: `@${raw}` };
}

/** A token with a path separator is a file mention, even if a name would prefix-match it. */
function looksLikePath(query: string): boolean {
	return /[\\/]/u.test(query);
}

/**
 * One short line for a menu row. Agents carry a written-for-the-model paragraph;
 * the menu needs the opening sentence, not the briefing.
 */
function shortDescription(description: string): string {
	const sentence = description.trim().split(/(?<=[.!?])\s+/u)[0] ?? "";
	if (sentence.length <= MAX_AGENT_DESCRIPTION) return sentence;
	const clipped = sentence.slice(0, MAX_AGENT_DESCRIPTION - 1);
	const lastSpace = clipped.lastIndexOf(" ");
	return `${(lastSpace > MAX_AGENT_DESCRIPTION / 2 ? clipped.slice(0, lastSpace) : clipped).trimEnd()}…`;
}

/**
 * Agents whose name begins with the mention query, shortest name first.
 *
 * Claude's `@` menu ranks peer mentions by prefix alone rather than by fuzzy
 * score, which keeps a partly-typed filename from surfacing a dozen agents
 * above the file rows; a mention is a name, so a name prefix is the whole test.
 */
export function matchingAgents(agents: readonly AgentDefinition[], query: string): AgentDefinition[] {
	if (looksLikePath(query)) return [];
	const prefix = query.trim().toLowerCase();
	return [...agents]
		.filter((agent) => agent.name.toLowerCase().startsWith(prefix))
		.sort((left, right) => left.name.length - right.name.length || left.name.localeCompare(right.name))
		.slice(0, MAX_AGENT_SUGGESTIONS);
}

/** One autocomplete row per declared agent, named the way the user will type it. */
export function agentMentionItems(agents: readonly AgentDefinition[], query: string): AutocompleteItem[] {
	return matchingAgents(agents, query).map((agent) => ({
		value: `@${agent.name}`,
		label: `@${agent.name}`,
		description: `agent · ${shortDescription(agent.description)}`,
	}));
}

/**
 * Stack agent mentions on Pi's built-in `@` file provider. Agent rows come
 * first, then the file rows the built-in provider found, so `@` still attaches
 * files and an agent whose name merely looks like a path wins only when the
 * user picks its row.
 */
export function createAgentMentionProvider(
	current: AutocompleteProvider,
	getAgents: () => readonly AgentDefinition[],
): AutocompleteProvider {
	return {
		triggerCharacters: ["@"],
		async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
			const mention = findAgentMention(lines, cursorLine, cursorCol);
			const inherited = await current.getSuggestions(lines, cursorLine, cursorCol, options);
			if (!mention || options.signal.aborted) return inherited;

			const agentItems = agentMentionItems(getAgents(), mention.query);
			if (agentItems.length === 0) return inherited;

			// A file suggestion with the same value would be a duplicate row. An
			// agent named like a path is still reachable by typing the full name.
			const agentValues = new Set(agentItems.map((item) => item.value));
			const fileItems = inherited?.items.filter((item) => !agentValues.has(item.value)) ?? [];
			return {
				prefix: mention.prefix,
				items: [...agentItems, ...fileItems],
			};
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			// The built-in provider already replaces an `@` token and adds the
			// trailing space that makes the mention a word the Parent can read.
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}
