import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ledgerPath, writeLedger } from "../src/ledger.ts";
import { test } from "node:test";
import type { AgentDefinition } from "../src/agents.ts";
import { inheritEnvironment } from "../src/environment.ts";
import { childArgs, createLineSplitter, createRpcLauncher } from "../src/rpc-child.ts";
import { readSessionHeader } from "../src/session-tree.ts";
import type { ChildEvent, LaunchLimits, LaunchRequest, Task } from "../src/tasks.ts";

const request = (agent: Partial<AgentDefinition> = {}, limits: LaunchLimits = {}): LaunchRequest => {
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
		parentCwd: "/work",
		environment: inheritEnvironment("/work"),
		limits,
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

test("a resumed child still receives its exact model and reasoning level", () => {
	const resumed = childArgs(
		{ ...request({ model: "provider/exact" }, { effort: "high" }), resumeSessionFile: "/sessions/subagents/child.jsonl" },
		{ promptFile: "/p", parentModel: "parent/model" },
	);
	assert.equal(valueOf(resumed, "--model"), "provider/exact");
	assert.equal(valueOf(resumed, "--thinking"), "high");
	assert.equal(valueOf(resumed, "--session"), "/sessions/subagents/child.jsonl");
});

test("tool selection and the extension opt-out are passed through", () => {
	const args = childArgs(request({ tools: ["read", "grep"], extensions: "none" }), { promptFile: "/p", guardExtension: "/ext/session-guard.ts" });
	assert.equal(args[args.indexOf("--tools") + 1], "read,grep");
	assert.ok(args.includes("--no-extensions"));
	assert.deepEqual(allValues(args, "--extension"), ["/ext/session-guard.ts"], "the guard survives the extension opt-out");

	const inherited = childArgs(request(), { promptFile: "/p" });
	assert.ok(!inherited.includes("--tools"));
	assert.ok(!inherited.includes("--no-extensions"));
});

/** The value that follows a flag, so a test reads like the command line. */
function valueOf(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);
	return index === -1 ? undefined : args[index + 1];
}

function allValues(args: string[], flag: string): string[] {
	const values: string[] = [];
	args.forEach((arg, index) => {
		if (arg === flag) values.push(args[index + 1]!);
	});
	return values;
}

test("no limits means only the session guard is loaded", () => {
	const args = childArgs(request(), { promptFile: "/p.md", guardExtension: "/ext/session-guard.ts" });
	assert.equal(valueOf(args, "--thinking"), undefined);
	assert.equal(args.includes("--no-skills"), false);
	assert.equal(args.includes("--no-mcp"), false);
	assert.equal(args.includes("--no-context-files"), false);
	assert.deepEqual(allValues(args, "--extension"), ["/ext/session-guard.ts"]);
});

test("effort, skills, context and hooks become child flags", () => {
	const args = childArgs(request({}, { effort: "high", skills: ["skills/review", "skills/wiki.md"], contextFiles: "none", hooks: ["hooks/guard.ts"] }), {
		promptFile: "/p.md",
		guardExtension: "/ext/session-guard.ts",
	});
	assert.equal(valueOf(args, "--thinking"), "high");
	assert.deepEqual(allValues(args, "--skill"), ["skills/review", "skills/wiki.md"]);
	assert.equal(args.includes("--no-context-files"), true);
	assert.deepEqual(allValues(args, "--extension"), ["hooks/guard.ts", "/ext/session-guard.ts"]);
});

test("skills: none and mcpServers: none disable both entirely", () => {
	const args = childArgs(request({}, { skills: "none", mcpServers: "none" }), { promptFile: "/p.md" });
	assert.equal(args.includes("--no-skills"), true);
	assert.equal(args.includes("--no-mcp"), true);
	assert.equal(args.includes("--skill"), false);
});

test("an explicit MCP list is filtered by agent directory at launch, not by flags", () => {
	const args = childArgs(request({}, { mcpServers: ["wanted"] }), { promptFile: "/p.md" });
	assert.equal(args.includes("--no-mcp"), false);
	assert.equal(args.includes("--exclude-tools"), false, "the server never connects, so no tool patterns are needed");
	assert.equal(args.includes("--agent-dir"), false, "the mirrored directory is added by launch(), after it is built");
});

test("a resumed child keeps its session and relies on its persisted system prompt", () => {
	const resumed = { ...request(), resumeSessionFile: "/sessions/child.jsonl" };
	const args = childArgs(resumed, { promptFile: "/p.md" });
	assert.equal(valueOf(args, "--session"), "/sessions/child.jsonl");
	assert.equal(args.includes("--append-system-prompt"), false);
	assert.equal(args.includes("--session-dir"), false);
});

test("a resumed session without a recorded prompt still gets the agent prompt", () => {
	const resumed = { ...request(), resumeSessionFile: "/sessions/child.jsonl" };
	const args = childArgs(resumed, { promptFile: "/p.md", appendPrompt: true });
	assert.equal(valueOf(args, "--append-system-prompt"), "/p.md");
});

test("a session directory is passed once, even without a session file", () => {
	const args = childArgs({ ...request(), sessionFileDir: "/sessions/project" }, { promptFile: "/p.md" });
	assert.deepEqual(allValues(args, "--session-dir"), ["/sessions/project"]);
});

test("a prepared child session is passed with the Parent's session directory", () => {
	const prepared = {
		...request(),
		sessionDir: "/sessions/project/subagents",
		sessionFileDir: "/sessions/project",
		parentSessionFile: "/sessions/project/parent.jsonl",
	};
	const args = childArgs(prepared, { promptFile: "/p.md", sessionFile: "/sessions/project/child.jsonl" });
	assert.equal(valueOf(args, "--session"), "/sessions/project/child.jsonl");
	assert.equal(valueOf(args, "--session-dir"), "/sessions/project");
	assert.equal(valueOf(args, "--append-system-prompt"), "/p.md");
});

test("launching a new child writes a discoverable session linked to the Parent", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-session-"));
	const sessions = join(root, "sessions");
	mkdirSync(sessions, { recursive: true });
	const parent = join(sessions, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const fake = new FakeChild();
	let spawned: string[] | undefined;
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: ((_command: string, args: string[]) => {
			spawned = args;
			return fake;
		}) as never,
	});

	const base = requestBase(root);
	const handle = launcher.launch({
		...base,
		sessionDir: join(sessions, "subagents"),
		sessionFileDir: sessions,
		parentSessionFile: parent,
	});
	try {
		assert.ok(spawned, "the child was spawned");
		const file = valueOf(spawned!, "--session");
		assert.ok(file, "the child opens its prepared session");
		assert.equal(dirname(file!), sessions);
		assert.equal(valueOf(spawned!, "--session-dir"), sessions);
		const header = readSessionHeader(file!);
		assert.equal(header.parentSession, parent);
		assert.ok(header.id);
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a launch that fails before spawning removes its header-only session", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-orphan-"));
	const sessions = join(root, "sessions");
	mkdirSync(sessions, { recursive: true });
	const parent = join(sessions, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => {
			throw new Error("spawn failed");
		}) as never,
	});

	try {
		launcher.launch({
			...requestBase(root),
			sessionDir: join(sessions, "subagents"),
			sessionFileDir: sessions,
			parentSessionFile: parent,
		});
		assert.deepEqual(readdirSync(sessions).filter((name) => name.endsWith(".jsonl")), ["parent.jsonl"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a preparation failure settles once instead of touching a not-yet-defined cleanup", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-prepare-fail-"));
	const sessions = join(root, "sessions");
	mkdirSync(sessions, { recursive: true });
	const parent = join(sessions, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => {
			throw new Error("the launcher must not spawn after a prepare failure");
		}) as never,
	});
	const events: string[] = [];

	try {
		// A missing resume source makes prepareChildSession throw before the
		// prepared-file variables are assigned; finish() still runs its cleanup.
		const handle = launcher.launch({
			...requestBase(root),
			sessionDir: join(sessions, "subagents"),
			sessionFileDir: sessions,
			parentSessionFile: parent,
			resumeSessionFile: join(sessions, "missing.jsonl"),
			emit: (event) => events.push(event.kind),
		});
		handle.stop();
		assert.deepEqual(events, ["failed"], "the prepare failure settles exactly once");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a spawn error followed by an exit settles the Task once", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-double-settle-"));
	const fake = new FakeChild();
	const events: string[] = [];
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
	});

	try {
		launcher.launch({ ...requestBase(root), emit: (event) => events.push(event.kind) });
		fake.emit("error", new Error("spawn failed"));
		fake.emit("exit", 1, null);
		assert.deepEqual(events, ["failed"], "the error and the exit do not settle twice");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("a spawn failure removes a non-empty prepared copy, not just a header", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-copy-orphan-"));
	const sessions = join(root, "sessions");
	const legacyDir = join(sessions, "subagents");
	mkdirSync(legacyDir, { recursive: true });
	const parent = join(sessions, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const legacy = join(legacyDir, "child.jsonl");
	writeFileSync(
		legacy,
		`${JSON.stringify({ type: "session", version: 3, id: "legacy", timestamp: new Date().toISOString(), cwd: root })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "keep" } })}\n`,
	);
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => {
			throw new Error("spawn failed");
		}) as never,
	});

	try {
		launcher.launch({
			...requestBase(root),
			sessionDir: legacyDir,
			sessionFileDir: sessions,
			parentSessionFile: parent,
			resumeSessionFile: legacy,
		});
		assert.deepEqual(readdirSync(sessions).filter((name) => name.endsWith(".jsonl")), ["parent.jsonl"], "the prepared copy is gone");
		assert.deepEqual(readdirSync(legacyDir).filter((name) => name.endsWith(".jsonl")), ["child.jsonl"], "the source is untouched");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("resuming a legacy child gives the launcher a discoverable linked copy", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-rpc-legacy-"));
	const sessions = join(root, "sessions");
	const legacyDir = join(sessions, "subagents");
	mkdirSync(legacyDir, { recursive: true });
	const parent = join(sessions, "parent.jsonl");
	writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const legacy = join(legacyDir, "child.jsonl");
	writeFileSync(legacy, `${JSON.stringify({ type: "session", version: 3, id: "legacy", timestamp: new Date().toISOString(), cwd: root })}\n`);
	const fake = new FakeChild();
	let spawned: string[] | undefined;
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: ((_command: string, args: string[]) => {
			spawned = args;
			return fake;
		}) as never,
	});

	const base = requestBase(root);
	const handle = launcher.launch({
		...base,
		sessionDir: legacyDir,
		sessionFileDir: sessions,
		parentSessionFile: parent,
		resumeSessionFile: legacy,
	});
	try {
		assert.ok(spawned, "the child was spawned");
		const file = valueOf(spawned!, "--session");
		assert.ok(file, "the child opens a session");
		assert.notEqual(file, legacy);
		assert.equal(dirname(file!), sessions);
		assert.equal(readSessionHeader(file!).parentSession, parent);
		assert.equal(valueOf(spawned!, "--append-system-prompt"), join(legacyDir, "prompt-sa-mcp1.md"), "a header-only legacy session gets the agent prompt");
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

class FakeStream extends EventEmitter {
	setEncoding() {}
}

class FakeChild extends EventEmitter {
	stdout = new FakeStream();
	stderr = new FakeStream();
	stdin = { write: () => true, end: () => {} };
	pid = 4242;
	exitCode: number | null = null;
	kill() {}
}

test("launching with an MCP list gives the child a filtered agent directory, and removes it after exit", () => {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-mcp-launch-"));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { alpha: { command: "node" }, beta: { command: "node" } } }));

	let spawned: { args: string[]; cwd?: string } | undefined;
	const fake = new FakeChild();
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		agentDir,
		spawnChild: ((_command: string, args: string[], options: { cwd?: string }) => {
			spawned = { args, cwd: options.cwd };
			return fake;
		}) as never,
	});

	const request = { ...requestBase(root), limits: { mcpServers: ["alpha"] } };
	const handle = launcher.launch(request);
	try {
		assert.ok(spawned, "the child was spawned");
		const index = spawned!.args.indexOf("--agent-dir");
		assert.notEqual(index, -1, "the mirror is passed as --agent-dir");
		const mirror = spawned!.args[index + 1]!;
		assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(mirror, "mcp.json"), "utf-8")).mcpServers), ["alpha"]);
		assert.equal(spawned!.cwd, request.environment.cwd);
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

function requestBase(dir: string): LaunchRequest {
	return {
		task: {
			id: "sa-mcp1",
			agent: "explore",
			title: "Check MCP",
			prompt: "Check MCP",
			state: "running",
			createdAt: 0,
			transcript: [],
		},
		agent: { name: "explore", description: "", systemPrompt: "Explore.", extensions: "inherit", source: "builtin" },
		sessionDir: join(dir, "sessions"),
		parentCwd: dir,
		environment: inheritEnvironment(dir),
		limits: {},
		emit() {},
	};
}

function holdFixture(options: {
	status?: () => { isStreaming: boolean; pendingMessageCount: number };
	lastText?: () => string;
} = {}): { root: string; sessionDir: string; fake: FakeChild; events: string[]; answers: string[] } {
	const root = mkdtempSync(join(tmpdir(), "pi-attach-hold-"));
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	const fake = new FakeChild();
	const events: string[] = [];
	const answers: string[] = [];
	fake.stdin.write = (line: string) => {
		const command = JSON.parse(line) as { type: string; id?: string };
		if (command.type === "get_last_assistant_text") {
			fake.stdout.emit(
				"data",
				`${JSON.stringify({ type: "response", id: command.id, success: true, data: { text: options.lastText?.() ?? "final answer" } })}\n`,
			);
		}
		if (command.type === "get_session_stats") {
			fake.stdout.emit("data", `${JSON.stringify({ type: "response", id: command.id, success: true, data: {} })}\n`);
		}
		if (command.type === "get_state") {
			fake.stdout.emit(
				"data",
				`${JSON.stringify({
					type: "response",
					id: command.id,
					success: true,
					data: options.status?.() ?? { isStreaming: false, pendingMessageCount: 0 },
				})}\n`,
			);
		}
		return true;
	};
	return { root, sessionDir, fake, events, answers };
}

function ledgerWith(sessionDir: string, taskId: string, state: "running" | "done"): void {
	writeLedger(ledgerPath(sessionDir, taskId), {
		taskId: "sa-child",
		depth: 1,
		updatedAt: Date.now(),
		tasks: [{ id: "sa-nested", agent: "Explore", name: "List files", state }],
	});
}

test("a child that delegated is not settled until its nested Task's turn ends", async () => {
	const { root, sessionDir, fake, events } = holdFixture();
	const taskId = "sa-child";
	ledgerWith(sessionDir, taskId, "running");

	const request = { ...requestBase(root), task: { ...requestBase(root).task, id: taskId } };
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
	});
	launcher.launch({ ...request, emit: (event) => events.push(event.kind === "activity" ? `activity:${event.text}` : event.kind) });

	fake.stdout.emit("data", `${JSON.stringify({ type: "agent_settled" })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(events.includes("settled"), false, "the first turn's end is not the Task's end");
	assert.ok(events.some((event) => event.startsWith("activity:waiting for 1 nested task")), "the wait is visible");

	// The nested Task finishes; the child's own follow-up turn is the delivery.
	ledgerWith(sessionDir, taskId, "done");
	fake.stdout.emit("data", `${JSON.stringify({ type: "agent_start" })}\n`);
	fake.stdout.emit("data", `${JSON.stringify({ type: "agent_settled" })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(events.filter((event) => event === "settled").length, 1, "settles once, after the follow-up turn");

	rmSync(root, { recursive: true, force: true });
});

test("a child with no ledger settles after a short grace", async () => {
	const { root, fake, events } = holdFixture();
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
	});
	launcher.launch({ ...requestBase(root), emit: (event) => events.push(event.kind) });

	fake.stdout.emit("data", `${JSON.stringify({ type: "agent_settled" })}\n`);
	await new Promise((resolve) => setTimeout(resolve, 900));
	assert.equal(events.filter((event) => event === "settled").length, 1);

	rmSync(root, { recursive: true, force: true });
});

async function until<T>(read: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

test("a nested delivery that starts after the grace period is not truncated", { timeout: 5000 }, async () => {
	const latest = { text: "STANDARDS_ONLY", streaming: false, pending: 0 };
	let probes = 0;
	const { root, sessionDir, fake } = holdFixture({
		lastText: () => latest.text,
		status: () => {
			probes += 1;
			return { isStreaming: latest.streaming, pendingMessageCount: latest.pending };
		},
	});
	const taskId = "sa-child";
	// The nested Task is already done in the ledger when the first turn ends, so
	// no hold is entered. The old code armed a 600ms grace timer here; the
	// delivery then started a follow-up run and the timer truncated it.
	ledgerWith(sessionDir, taskId, "done");
	const delivered: Array<{ kind: string; answer?: string }> = [];
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
		nestedGraceMs: 60,
	});
	const base = requestBase(root);
	const handle = launcher.launch({
		...base,
		task: { ...base.task, id: taskId },
		emit: (event) => delivered.push(event),
	});
	const record = (value: object) => fake.stdout.emit("data", `${JSON.stringify(value)}\n`);

	try {
		record({ type: "agent_start" });
		record({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "STANDARDS_ONLY" }], stopReason: "stop" } });
		record({ type: "agent_settled", aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 15));

		// The nested Task's Delivery starts a follow-up run, whose answer is still
		// streaming when the old grace timer would have fired.
		latest.streaming = true;
		latest.text = "PARTIAL_CORRECTION_STILL_STREAMING";
		record({ type: "agent_start" });
		record({ type: "message_start", message: { role: "assistant", content: [] } });
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(
			delivered.some((event) => event.kind === "settled" || event.kind === "failed"),
			false,
			"no settle while the follow-up run is streaming",
		);
		latest.streaming = false;
		latest.text = "FULL_FEEDBACK_SECOND_TURN";
		record({
			type: "message_end",
			message: { role: "assistant", content: [{ type: "text", text: "FULL_FEEDBACK_SECOND_TURN" }], stopReason: "stop" },
		});
		record({ type: "agent_end" });
		record({ type: "agent_settled", aborted: false });
		const settled = await until(() => delivered.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.kind, "settled");
		assert.equal(settled.answer, "FULL_FEEDBACK_SECOND_TURN");
		assert.equal(delivered.filter((event) => event.kind === "settled").length, 1, "settles once, with the follow-up answer");
		assert.ok(probes > 0, "the launcher asked Pi for control status instead of trusting the timer");
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a queued delivery keeps the Task open even before its run starts", { timeout: 5000 }, async () => {
	const latest = { text: "STANDARDS_ONLY", streaming: false, pending: 1 };
	const { root, sessionDir, fake } = holdFixture({
		lastText: () => latest.text,
		status: () => ({ isStreaming: latest.streaming, pendingMessageCount: latest.pending }),
	});
	const taskId = "sa-child";
	ledgerWith(sessionDir, taskId, "done");
	const delivered: Array<{ kind: string; answer?: string }> = [];
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
		nestedGraceMs: 40,
	});
	const base = requestBase(root);
	const handle = launcher.launch({ ...base, task: { ...base.task, id: taskId }, emit: (event) => delivered.push(event) });
	const record = (value: object) => fake.stdout.emit("data", `${JSON.stringify(value)}\n`);

	try {
		record({ type: "agent_start" });
		record({ type: "agent_settled", aborted: false });
		// The delivery is queued behind the boundary, so status is the only signal
		// that the Task is not finished. Several grace periods must not settle it.
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(delivered.some((event) => event.kind === "settled" || event.kind === "failed"), false, "a pending delivery blocks settlement");

		latest.pending = 0;
		latest.streaming = true;
		latest.text = "PARTIAL_CORRECTION_STILL_STREAMING";
		record({ type: "agent_start" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(delivered.some((event) => event.kind === "settled" || event.kind === "failed"), false, "the queued run is not truncated");

		latest.streaming = false;
		latest.text = "FULL_FEEDBACK_SECOND_TURN";
		record({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FULL_FEEDBACK_SECOND_TURN" }], stopReason: "stop" } });
		record({ type: "agent_end" });
		record({ type: "agent_settled", aborted: false });
		const settled = await until(() => delivered.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.answer, "FULL_FEEDBACK_SECOND_TURN");
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a terminal length stop fails the Task instead of reporting completed", async () => {
	const { root, fake } = holdFixture({ lastText: () => "" });
	const delivered: Array<{ kind: string; answer?: string; error?: string; partial?: string }> = [];
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
		nestedGraceMs: 30,
	});
	const handle = launcher.launch({ ...requestBase(root), emit: (event) => delivered.push(event) });
	const record = (value: object) => fake.stdout.emit("data", `${JSON.stringify(value)}\n`);

	try {
		record({ type: "agent_start" });
		// The real repro: Pi's final assistant message hit 16,384 output tokens,
		// produced no text or tool calls, and stopReason was "length".
		record({ type: "message_end", message: { role: "assistant", content: [], stopReason: "length" } });
		record({ type: "agent_end" });
		record({ type: "agent_settled", aborted: false });

		const settled = await until(() => delivered.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.kind, "failed", "a token-limit stop is not a completed answer");
		assert.equal(delivered.some((event) => event.kind === "settled"), false);
		if (settled.kind === "failed") {
			assert.match(settled.error, /response was truncated .*output token limit/);
			assert.match(settled.error, /higher max output limit or split the Task/);
			assert.equal(settled.partial, "");
		}
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});

test("a successful assistant message after a length stop preserves recovery", async () => {
	const latest = { text: "" };
	const { root, fake } = holdFixture({ lastText: () => latest.text });
	const delivered: Array<{ kind: string; answer?: string; error?: string }> = [];
	const launcher = createRpcLauncher({
		invocation: { command: "pi", args: [] },
		spawnChild: (() => fake) as never,
		nestedGraceMs: 30,
	});
	const handle = launcher.launch({ ...requestBase(root), emit: (event) => delivered.push(event) });
	const record = (value: object) => fake.stdout.emit("data", `${JSON.stringify(value)}\n`);

	try {
		record({ type: "agent_start" });
		record({ type: "message_end", message: { role: "assistant", content: [], stopReason: "length" } });
		// Pi retries after the cut-off. That later run owns the outcome, so the
		// terminal length must not stick once a complete message arrives.
		latest.text = "RECOVERED_ANSWER";
		record({ type: "agent_start" });
		record({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RECOVERED_ANSWER" }], stopReason: "stop" } });
		record({ type: "agent_end" });
		record({ type: "agent_settled", aborted: false });

		const settled = await until(() => delivered.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.kind, "settled");
		assert.equal(settled.answer, "RECOVERED_ANSWER");
		assert.equal(delivered.some((event) => event.kind === "failed"), false);
	} finally {
		fake.exitCode = 0;
		fake.emit("exit", 0, null);
		handle.stop();
		rmSync(root, { recursive: true, force: true });
	}
});
