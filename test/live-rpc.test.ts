/**
 * Live RPC boundary check: starts a real `pi --mode rpc` child and asserts the
 * events the Task registry depends on. Skipped unless PI_SUBAGENTS_LIVE=1,
 * because it needs a configured provider and costs a model call.
 *
 * Run: PI_SUBAGENTS_LIVE=1 node --test test/live-rpc.test.ts
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { inheritEnvironment } from "../src/environment.ts";
import { createRpcLauncher } from "../src/rpc-child.ts";
import { readSessionHeader } from "../src/session-tree.ts";
import type { ChildEvent, Task } from "../src/tasks.ts";

const live = process.env.PI_SUBAGENTS_LIVE === "1";

test("a real child settles with an answer and a nested session file", { skip: !live, timeout: 120_000 }, async () => {
	const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "subagents-live-"));
	const sessionDir = path.join(parentDir, "sessions");
	fs.mkdirSync(sessionDir, { recursive: true });
	const parentSession = path.join(sessionDir, "parent.jsonl");
	fs.writeFileSync(
		parentSession,
		`${JSON.stringify({ type: "session", version: 3, id: "live-parent", timestamp: new Date().toISOString(), cwd: process.cwd() })}\n`,
	);
	const events: ChildEvent[] = [];

	const task: Task = {
		id: "sa-live",
		agent: "explore",
		title: "Say OK",
		prompt: "Reply with exactly: OK",
		state: "running",
		createdAt: Date.now(),
		transcript: [],
	};

	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 2_000,
	});

	const outcome = await new Promise<ChildEvent>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("timed out waiting for the child")), 110_000);
		launcher
			.launch({
				task,
				agent: {
					name: "explore",
					description: "live smoke",
					extensions: "none",
					source: "builtin",
					systemPrompt: "You are a terse test subagent. Answer in one word.",
				},
				sessionDir: path.join(sessionDir, "subagents"),
				sessionFileDir: sessionDir,
				parentSessionFile: parentSession,
				environment: inheritEnvironment(process.cwd()),
				limits: {},
				emit(event) {
					events.push(event);
					if (event.kind === "settled" || event.kind === "failed") {
						clearTimeout(timer);
						resolve(event);
					}
				},
			});
	});

	assert.equal(outcome.kind, "settled", outcome.kind === "failed" ? outcome.error : "");
	if (outcome.kind === "settled") {
		assert.match(outcome.answer, /OK/i);
	}

	const started = events.find((event) => event.kind === "started");
	assert.equal(started?.kind, "started");
	const sessionFile = started?.kind === "started" ? started.sessionFile : undefined;
	assert.ok(sessionFile, "the child reported a session file");
	assert.ok(sessionFile.startsWith(sessionDir), `session file ${sessionFile} is inside ${sessionDir}`);
	assert.ok(fs.existsSync(sessionFile), "the session file exists on disk");

	// The normal picker scans session directories flat, so the child must be in
	// the Parent's directory and carry the link that nests it in the tree.
	assert.equal(path.dirname(sessionFile), sessionDir);
	assert.equal(readSessionHeader(sessionFile).parentSession, parentSession);
});
