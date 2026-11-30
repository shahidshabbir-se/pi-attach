import assert from "node:assert/strict";
import { test } from "node:test";
import { CombinedAutocompleteProvider, type AutocompleteProvider, type AutocompleteSuggestions } from "@earendil-works/pi-tui";
import { AGENT_MENTION_GUIDELINE, agentMentionItems, createAgentMentionProvider, expandBareAgentMention, findAgentMention, matchingAgents } from "../src/agent-mentions.ts";
import type { AgentDefinition } from "../src/agents.ts";

const agent = (name: string, description = `${name} description`, source: AgentDefinition["source"] = "builtin"): AgentDefinition => ({
	name,
	description,
	extensions: "inherit",
	source,
	systemPrompt: "",
});

const agents = [
	agent("Explore", "Fast read-only search agent for locating code"),
	agent("general-purpose", "General-purpose agent for multi-step work"),
	agent("reviewer", "Reviews changes and reports findings", "user"),
];

test("bare declared agent mention delegates the last actionable request", () => {
	const text = expandBareAgentMention("@Explore", agents);
	assert.match(text!, /Delegate to the Explore agent using the task tool/);
	assert.match(text!, /most recent actionable user request/);
	assert.match(text!, /ask what to delegate/);
	assert.match(expandBareAgentMention("@agent-reviewer", agents)!, /reviewer agent/);
	assert.equal(expandBareAgentMention("@unknown", agents), undefined);
	assert.equal(expandBareAgentMention("@Explore find the bug", agents), undefined);
});

function fakeProvider(suggestions: AutocompleteSuggestions | null): AutocompleteProvider {
	return {
		async getSuggestions() {
			return suggestions;
		},
		applyCompletion(lines, _cursorLine, _cursorCol, item, prefix) {
			const line = lines[0] ?? "";
			const next = `${line.slice(0, line.length - prefix.length)}${item.value} `;
			return { lines: [next], cursorLine: 0, cursorCol: next.length };
		},
	};
}

test("the mention token is only recognized at a word boundary", () => {
	assert.deepEqual(findAgentMention(["@Exp"], 0, 4), { query: "Exp", prefix: "@Exp" });
	assert.deepEqual(findAgentMention(["ask @Exp"], 0, 8), { query: "Exp", prefix: "@Exp" });
	assert.deepEqual(findAgentMention(["(@Exp"], 0, 5), { query: "Exp", prefix: "@Exp" });
	assert.deepEqual(findAgentMention(["`@Exp"], 0, 5), { query: "Exp", prefix: "@Exp" });
	assert.equal(findAgentMention(["mail@Exp"], 0, 8), undefined, "an email address is not a mention");
	assert.equal(findAgentMention(["@Explore a file"], 0, 15), undefined, "whitespace ends the token");
	assert.equal(findAgentMention(["@", "second"], 0, 1)?.query, "");
});

test("@agent-Name is accepted as an alias, as in Claude Code", () => {
	assert.deepEqual(findAgentMention(["@agent-Explore"], 0, 14), { query: "Explore", prefix: "@agent-Explore" });
	assert.deepEqual(agentMentionItems(agents, findAgentMention(["@agent-exp"], 0, 10)!.query), [
		{ value: "@Explore", label: "@Explore", description: "agent · Fast read-only search agent for locating code" },
	]);
});

test("declared agents, including custom ones, are offered case-insensitively", () => {
	assert.deepEqual(
		agentMentionItems(agents, "").map((item) => item.value),
		["@Explore", "@reviewer", "@general-purpose"],
	);
	assert.deepEqual(agentMentionItems(agents, "exp").map((item) => item.value), ["@Explore"]);
	assert.deepEqual(agentMentionItems(agents, "GENERAL").map((item) => item.value), ["@general-purpose"]);
	assert.deepEqual(agentMentionItems(agents, "review").map((item) => item.value), ["@reviewer"]);
	assert.deepEqual(
		matchingAgents(agents, "findings").map((entry) => entry.name),
		[],
		"agents rank by name prefix; a description word is not a mention",
	);
	assert.deepEqual(matchingAgents(agents, "p").map((entry) => entry.name), [], "a mid-name letter is not a prefix");
	assert.match(agentMentionItems(agents, "")[0]!.description!, /^agent · /);
});

test("an agent row shows the opening sentence, not the model briefing", () => {
	const long = [
		agent(
			"researcher",
			"Use this to fetch and read public web pages or URLs. Put the full URL(s) in the prompt along with the question.",
		),
	];
	assert.equal(
		agentMentionItems(long, "res")[0]!.description,
		"agent · Use this to fetch and read public web pages or URLs.",
	);
	const clipped = [agent("wordy", "A description without sentence breaks that runs on past the width a menu row can show")];
	assert.ok(agentMentionItems(clipped, "wor")[0]!.description!.length <= 80);
});

test("agent rows stack above the built-in file suggestions and share their prefix", async () => {
	const base = fakeProvider({ prefix: "@exp", items: [{ value: "@explore/notes.md", label: "explore/notes.md" }] });
	const provider = createAgentMentionProvider(base, () => agents);
	const result = await provider.getSuggestions(["@exp"], 0, 4, { signal: new AbortController().signal });
	assert.equal(result?.prefix, "@exp");
	assert.deepEqual(
		result?.items.map((item) => item.value),
		["@Explore", "@explore/notes.md"],
	);
});

test("without a matching agent the built-in provider is untouched", async () => {
	const fileOnly = { prefix: "@src/", items: [{ value: "@src/index.ts", label: "src/index.ts" }] };
	const provider = createAgentMentionProvider(fakeProvider(fileOnly), () => agents);
	assert.deepEqual(await provider.getSuggestions(["@src/"], 0, 5, { signal: new AbortController().signal }), fileOnly);
	const none = createAgentMentionProvider(fakeProvider(null), () => agents);
	assert.equal(await none.getSuggestions(["@zzz"], 0, 4, { signal: new AbortController().signal }), null);
});

test("a partial filename keeps its own rows and outranks no agent", async () => {
	const files = { prefix: "@run", items: [{ value: "@run.mjs", label: "run.mjs" }] };
	const provider = createAgentMentionProvider(fakeProvider(files), () => agents);
	const result = await provider.getSuggestions(["@run"], 0, 4, { signal: new AbortController().signal });
	assert.deepEqual(result?.items.map((item) => item.value), ["@run.mjs"]);
});

test("an exact file with the same value as an agent is not shown twice", async () => {
	const base = fakeProvider({ prefix: "@Explore", items: [{ value: "@Explore", label: "Explore" }] });
	const provider = createAgentMentionProvider(base, () => agents);
	const result = await provider.getSuggestions(["@Explore"], 0, 8, { signal: new AbortController().signal });
	assert.deepEqual(result?.items.map((item) => item.value), ["@Explore"]);
});

test("choosing an agent inserts the mention and a trailing space", () => {
	const provider = createAgentMentionProvider(new CombinedAutocompleteProvider([], process.cwd()), () => agents);
	const result = provider.applyCompletion(["please @exp"], 0, 11, { value: "@Explore", label: "@Explore" }, "@exp");
	assert.deepEqual(result, { lines: ["please @Explore "], cursorLine: 0, cursorCol: 16 });
});

test("the guideline makes the Parent write the delegated prompt", () => {
	assert.match(AGENT_MENTION_GUIDELINE, /task/);
	assert.match(AGENT_MENTION_GUIDELINE, /write a complete, self-contained prompt from the user's request/);
	assert.match(AGENT_MENTION_GUIDELINE, /not the prompt/);
});
