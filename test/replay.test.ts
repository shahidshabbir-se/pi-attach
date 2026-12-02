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

test("a custom Task name survives replay from its persisted entry", () => {
	const tasks = replayTasks({
		entries: [
			// The tool result can be older than the persisted name, or absent.
			toolResult({ handle: "sa-4", agent: "explore", title: "Map the repo", prompt: "Map the repo" }),
			snapshot({ id: "sa-4", agent: "explore", name: "Repo Cartographer", title: "Map the repo", prompt: "Map the repo", state: "done" }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.name, "Repo Cartographer");
});

test("an older persisted entry recovers its custom name from the tool result", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-5", agent: "explore", name: "Inspect ADR files", title: "Show me every ADR in the repo", prompt: "Show me every ADR in the repo" }),
			// Written before names were stored on the terminal entry.
			snapshot({ id: "sa-5", agent: "explore", title: "Show me every ADR in the repo", prompt: "Show me every ADR in the repo", state: "done" }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.name, "Inspect ADR files");
});

test("a Task with no recorded name falls back to its title", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-6", agent: "explore", title: "Map the repo", prompt: "Map the repo" }),
			snapshot({ id: "sa-6", agent: "explore", title: "Map the repo", prompt: "Map the repo", state: "done" }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.name, "Map the repo");
});

test("a persisted Task keeps its model and per-Task reasoning across replay", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-7", agent: "explore", title: "Map the repo", prompt: "Map the repo", model: "provider/exact", reasoning: "high" }),
			snapshot({
				id: "sa-7",
				agent: "explore",
				title: "Map the repo",
				prompt: "Map the repo",
				state: "done",
				model: "provider/exact",
				requestedModel: "fast",
				reasoning: "high",
			}),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.model, "provider/exact");
	assert.equal(tasks[0]?.requestedModel, "fast");
	assert.equal(tasks[0]?.reasoning, "high");
});

test("a live Task's tool result carries model and reasoning when no terminal entry exists", () => {
	const tasks = replayTasks({
		entries: [
			toolResult({ handle: "sa-8", agent: "explore", title: "Map the repo", prompt: "Map the repo", state: "running", model: "provider/exact", reasoning: "low" }),
		],
		readTranscriptFile: () => undefined,
	});

	assert.equal(tasks[0]?.state, "stopped");
	assert.equal(tasks[0]?.model, "provider/exact");
	assert.equal(tasks[0]?.reasoning, "low");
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
