import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition } from "../src/agents.ts";
import { childArgs, createLineSplitter } from "../src/rpc-child.ts";
import type { LaunchRequest, Task } from "../src/tasks.ts";

const request = (agent: Partial<AgentDefinition> = {}): LaunchRequest => {
	const task: Task = {
		id: "sa-1",
		agent: "explore",
		title: "Map the repo",
		prompt: "Map the repo",
		state: "running",
		createdAt: 0,
		transcript: [],
	};
	return {
		task,
		agent: { name: "explore", description: "", systemPrompt: "Explore.", extensions: "inherit", source: "builtin", ...agent },
		sessionDir: "/sessions/project/subagents",
		cwd: "/work",
		emit() {},
	};
};

test("records split only on LF", () => {
	const records: string[] = [];
	const push = createLineSplitter((line) => records.push(line));

	push('{"a":1}\n{"b":');
	push('2}\n');
	assert.deepEqual(records, ['{"a":1}', '{"b":2}']);
});

test("a carriage return before LF is stripped", () => {
	const records: string[] = [];
	createLineSplitter((line) => records.push(line))('{"a":1}\r\n');
	assert.deepEqual(records, ['{"a":1}']);
});

test("Unicode line separators inside a JSON string do not split the record", () => {
	const records: string[] = [];
	const push = createLineSplitter((line) => records.push(line));
	push('{"text":"a\u2028b\u2029c"}\n');
	assert.deepEqual(records, ['{"text":"a\u2028b\u2029c"}']);
});

test("the child gets RPC mode, its own session directory, and its system prompt", () => {
	const args = childArgs(request(), { promptFile: "/tmp/prompt.md" });
	assert.deepEqual(args.slice(0, 2), ["--mode", "rpc"]);
	assert.equal(args[args.indexOf("--session-dir") + 1], "/sessions/project/subagents");
	assert.ok(args.includes("--name"));
	assert.ok(args.includes("--append-system-prompt"));
	assert.equal(args[args.indexOf("--append-system-prompt") + 1], "/tmp/prompt.md");
});

test("an agent's model wins over the Parent's", () => {
	const withModel = childArgs(request({ model: "anthropic/claude" }), { promptFile: "/p", parentModel: "x/y" });
	assert.equal(withModel[withModel.indexOf("--model") + 1], "anthropic/claude");

	const inherited = childArgs(request(), { promptFile: "/p", parentModel: "x/y" });
	assert.equal(inherited[inherited.indexOf("--model") + 1], "x/y");
});

test("a resumed child continues its session and skips the system prompt", () => {
	const resumed = childArgs({ ...request(), resumeSessionFile: "/sessions/subagents/child.jsonl" }, { promptFile: "/p" });
	assert.equal(resumed[resumed.indexOf("--session") + 1], "/sessions/subagents/child.jsonl");
	assert.ok(!resumed.includes("--session-dir"));
	assert.ok(!resumed.includes("--append-system-prompt"), "the restored session already has its prompt");
});

test("tool selection and the extension opt-out are passed through", () => {
	const args = childArgs(request({ tools: ["read", "grep"], extensions: "none" }), { promptFile: "/p" });
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep");
	assert.ok(args.includes("--no-extensions"));

	const inherited = childArgs(request(), { promptFile: "/p" });
	assert.ok(!inherited.includes("--tools"));
	assert.ok(!inherited.includes("--no-extensions"));
});
