import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition } from "../src/agents.ts";
import { TASK_PROMPT_SNIPPET, taskDescription, taskPromptGuidelines } from "../src/task-guidance.ts";

const agent = (name: string, description = `${name} description`): AgentDefinition => ({
	name,
	description,
	extensions: "inherit",
	source: "builtin",
	systemPrompt: "",
});

const fullRoster = [
	agent("explore", "Fast read-only search agent for locating code"),
	agent("general-purpose", "General-purpose agent for multi-step work"),
	agent("web-researcher", "Fetches and reads public web pages"),
];

test("the task description says when to delegate before exploring", () => {
	const description = taskDescription(fullRoster, (name) => (name === "explore" ? "fast" : undefined));

	assert.match(description, /before broad codebase exploration/i);
	assert.match(description, /find every caller of X/);
	assert.match(description, /locate all implementations of Y across packages/);
	assert.match(description, /independent substantial work/i);
	assert.match(description, /multi-step implementation, review, or research job/);
	assert.match(description, /single known path, one symbol lookup, or a search you can finish in one or two direct calls/i);
	assert.match(description, /Available agents:\n- explore: Fast read-only search agent for locating code \(model: fast\)/);
	assert.match(TASK_PROMPT_SNIPPET, /broad exploration/i);
	assert.match(TASK_PROMPT_SNIPPET, /independent substantial work/i);
});

test("the tool advertises same-session resume before replacement", () => {
	assert.match(taskDescription(fullRoster), /finished Task owned by this session with resume/);
	assert.match(taskPromptGuidelines(fullRoster).join("\n"), /prefer task\(\{ resume: handle, prompt:/);
});

test("the task guidance tells the Parent to yield instead of duplicating or acting on pending work", () => {
	const guidance = taskPromptGuidelines(fullRoster).join("\n");
	assert.match(guidance, /do not repeat its work or start fixes that depend on its findings/i);
	assert.match(guidance, /only work that is independent/i);
	assert.match(guidance, /end your turn and let the completion notification restart it/i);
});

test("the guidelines delegate broad discovery before the Parent starts searching", () => {
	const guidelines = taskPromptGuidelines(fullRoster);
	const exploration = guidelines.find((guideline) => guideline.includes("Before you start exploring"));
	assert.ok(exploration, "there is an explicit pre-exploration trigger");
	assert.match(exploration, /call task with agent: "explore"/);
	assert.match(exploration, /several searches or reading across multiple files/);
	assert.match(exploration, /find every caller of X/);
	assert.match(exploration, /locate all implementations of Y across packages/);
	assert.match(exploration, /which files define and use Z/);
	assert.match(exploration, /"quick", "medium", or "very thorough"/);
	assert.match(exploration, /before your first search or file read/);
	assert.match(exploration, /not after exploring yourself/);
});

test("the guidelines keep direct lookups and explicit user choices out of task", () => {
	const guidelines = taskPromptGuidelines(fullRoster);
	const direct = guidelines.find((guideline) => guideline.startsWith("Do not use task"));
	assert.ok(direct, "there is an explicit overdelegation guard");
	assert.match(direct, /direct single lookup/i);
	assert.match(direct, /known path, one symbol/);
	assert.match(direct, /one or two direct tool calls/);
	assert.match(direct, /If the user asks you to do it yourself or names an agent to use, follow that request/);
	assert.ok(
		guidelines.every((guideline) => /task/i.test(guideline)),
		"each flat rule names the tool it applies to",
	);
	assert.doesNotMatch(guidelines.join("\n"), /(?:Always|You must) (?:use|call) task|task for every/i);
});

test("the guidelines cover independent substantial work without turning task into the default", () => {
	const guidelines = taskPromptGuidelines(fullRoster);
	const substantial = guidelines.find((guideline) => guideline.includes("independent substantial work"));
	assert.ok(substantial);
	assert.match(substantial, /multi-step implementation, review, or research job/);
	assert.match(substantial, /complete, self-contained prompt/);
	assert.match(substantial, /Do not delegate a small edit, a simple question, or work that depends on decisions you have not made yet/);
});

test("agent-specific guidance follows the declared roster", () => {
	const withoutExplore = taskPromptGuidelines([agent("general-purpose"), agent("web-researcher")]);
	const generic = withoutExplore.find((guideline) => guideline.includes("Before you start exploring"));
	assert.ok(generic);
	assert.match(generic, /delegate it to an exploration agent/);
	assert.doesNotMatch(generic, /agent: "explore"/, "a missing agent is never named");
	assert.ok(withoutExplore.some((guideline) => guideline.includes("web-researcher")));

	const withoutWeb = taskPromptGuidelines([agent("explore"), agent("general-purpose")]);
	assert.ok(withoutWeb.some((guideline) => guideline.includes('agent: "explore"')));
	assert.ok(!withoutWeb.some((guideline) => guideline.includes("web-researcher")), "a missing researcher is never named");
});
