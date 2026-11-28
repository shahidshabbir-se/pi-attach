import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTranscript, replayTasks } from "../src/replay.ts";

const toolResult = (details: Record<string, unknown>) => ({
	type: "message",
	message: { role: "toolResult", toolName: "task", details, timestamp: 5_000 },
});

const snapshot = (data: Record<string, unknown>) => ({ type: "custom", customType: "subagents-task", data });

test("a finished Task is reconstructed with its transcript", () => {
	const transcript = [
		JSON.stringify({ type: "session", version: 3 }),
		JSON.stringify({ type: "message", message: { role: "user", content: "Map the repo" } }),
		JSON.stringify({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "Looking now." },
					{ type: "toolCall", name: "read", arguments: { path: "src/a.ts" } },
				],
			},
		}),
	].join("\n");

	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-1", agent: "explore", title: "Map the repo", prompt: "Map the repo", state: "running" }),
			snapshot({ id: "sa-1", agent: "explore", title: "Map the repo", prompt: "Map the repo", state: "done", createdAt: 5_000, sessionFile: "/s/child.jsonl" }),
		],
		readTranscriptFile: (file) => (file === "/s/child.jsonl" ? transcript : undefined),
	});

	assert.equal(tasks.length, 1);
	const task = tasks[0]!;
	assert.equal(task.state, "done");
	assert.deepEqual(
		task.transcript.map((item) => [item.kind, item.text]),
		[
			["prompt", "Map the repo"],
			["assistant", "Looking now."],
			["tool", "read src/a.ts"],
		],
	);
	assert.equal(task.transcriptMissing, undefined);
});

test("a missing transcript file is marked, not silently empty", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-2", agent: "explore", title: "t", prompt: "p" }),
			snapshot({ id: "sa-2", agent: "explore", state: "done", sessionFile: "/gone.jsonl" }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.transcriptMissing, true);
});

test("a Task that was running when the Parent ended is shown as stopped", () => {
	const tasks = replayTasks({
		entries: [toolResult({ handle: "sa-3", agent: "explore", title: "t", prompt: "p", state: "running" })],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.state, "stopped");
	assert.match(tasks[0]?.error ?? "", /Parent session ended/);
});

test("only the latest record for a handle wins, and order follows creation", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "a", agent: "explore", title: "first", prompt: "p" }),
			toolResult({ handle: "b", agent: "explore", title: "second", prompt: "p" }),
			snapshot({ id: "a", agent: "explore", state: "done", createdAt: 1 }),
			snapshot({ id: "a", agent: "explore", state: "failed", createdAt: 1, error: "boom" }),
			snapshot({ id: "b", agent: "explore", state: "done", createdAt: 2 }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.deepEqual(
		tasks.map((task) => [task.id, task.state]),
		[
			["a", "failed"],
			["b", "done"],
		],
	);
});

test("entries that are not Tasks are ignored", () => {
	const tasks = replayTasks({
		entries: [{ type: "message", message: { role: "user", content: "hi" } }, { type: "custom", customType: "other" }, null],
		readTranscriptFile: () => undefined,
	});
	assert.deepEqual(tasks, []);
});

test("replay keeps native tool arguments and output together", () => {
	const items = parseTranscript([
		JSON.stringify({type:"message", message:{role:"assistant", content:[{type:"toolCall",id:"call1",name:"bash",arguments:{command:"echo hi"}}]}}),
		JSON.stringify({type:"message", message:{role:"toolResult",toolCallId:"call1",toolName:"bash",content:[{type:"text",text:"hi"}],isError:false}}),
	].join("\n"));
	assert.equal(items[0]?.toolName, "bash");
	assert.deepEqual(items[0]?.toolArgs, {command:"echo hi"});
	assert.equal(items[0]?.toolResult?.content[0]?.text, "hi");
});

test("transcript parsing survives malformed lines", () => {
	const items = parseTranscript(['not json', "", JSON.stringify({ type: "message", message: { role: "user", content: "hi" } })].join("\n"));
	assert.deepEqual(items, [{ kind: "prompt", text: "hi" }]);
});
