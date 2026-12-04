import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { AgentDefinition } from "../src/agents.ts";
import { inheritEnvironment } from "../src/environment.ts";
import { ledgerPath, writeLedger } from "../src/ledger.ts";
import {
	CONTROL_SOCKET_ENV,
	CONTROL_TOKEN_ENV,
	PTY_PROTOCOL_VERSION,
	createControlDecoder,
	encodeControlMessage,
	isPtyCommand,
	type ChildToParentMessage,
	type PtyCommand,
} from "../src/pty-protocol.ts";
import {
	createNodePtySpawner,
	createPtyLauncher,
	ptyChildArgs,
	type PtyExitEvent,
	type PtyLaunchHandle,
	type PtyProcess,
	type PtySpawnOptions,
} from "../src/pty-child.ts";
import type { ChildEvent, LaunchLimits, LaunchRequest, Task } from "../src/tasks.ts";
import { readSessionHeader } from "../src/session-tree.ts";

class FakePty implements PtyProcess {
	readonly pid = 4242;
	readonly writes: string[] = [];
	readonly resized: Array<[number, number]> = [];
	readonly killed: string[] = [];
	private readonly dataListeners = new Set<(data: string) => void>();
	private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
	private exited = false;

	write(data: string): void {
		this.writes.push(data);
	}

	resize(cols: number, rows: number): void {
		this.resized.push([cols, rows]);
	}

	kill(signal?: NodeJS.Signals | string): void {
		this.killed.push(signal ?? "SIGTERM");
		queueMicrotask(() => this.exit({ exitCode: signal === "SIGKILL" ? 137 : 0, signal }));
	}

	onData(listener: (data: string) => void): () => void {
		this.dataListeners.add(listener);
		return () => this.dataListeners.delete(listener);
	}

	onExit(listener: (event: PtyExitEvent) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}

	emitData(data: string): void {
		for (const listener of this.dataListeners) listener(data);
	}

	exit(event: PtyExitEvent): void {
		if (this.exited) return;
		this.exited = true;
		for (const listener of this.exitListeners) listener(event);
	}
}

interface SimOptions {
	token?: string;
	ready?: boolean;
	sessionFile?: string;
	stats?: Record<string, unknown>;
	lastText?: string | (() => string);
	/** Answer to `get_state`; tests can report a streaming or queued delivery. */
	state?: Record<string, unknown> | (() => Record<string, unknown>);
	pid?: number;
	onPrompt?(child: SimChild): void;
}

class SimChild {
	readonly commands: PtyCommand[] = [];
	private readonly env: NodeJS.ProcessEnv;
	private readonly options: SimOptions;
	private readonly decoder = createControlDecoder((message) => {
		if (isPtyCommand(message)) {
			this.commands.push(message);
			this.handle(message);
		}
	});
	private socket: net.Socket | undefined;

	constructor(env: NodeJS.ProcessEnv, options: SimOptions = {}) {
		this.env = env;
		this.options = options;
	}

	async connect(): Promise<void> {
		const socketPath = this.env[CONTROL_SOCKET_ENV]!;
		await new Promise<void>((resolve, reject) => {
			const socket = net.connect(socketPath);
			this.socket = socket;
			socket.on("data", (chunk) => this.decoder.push(chunk));
			socket.once("error", reject);
			socket.once("connect", () => {
				socket.removeListener("error", reject);
				this.send({
					type: "hello",
					version: PTY_PROTOCOL_VERSION,
					token: this.options.token ?? this.env[CONTROL_TOKEN_ENV]!,
					pid: this.options.pid ?? 4242,
					cwd: "/work",
				});
				if (this.options.ready !== false) {
					this.send({
						type: "ready",
						sessionFile: this.options.sessionFile ?? "/tmp/child.jsonl",
						sessionId: "child-session",
						cwd: "/work",
						mode: "tui",
						model: "test/model",
					});
				}
				resolve();
			});
		});
	}

	event(event: Parameters<typeof encodeControlMessage>[0] extends never ? never : Record<string, unknown>): void {
		this.send({ type: "event", event } as never);
	}

	close(): void {
		this.socket?.destroy();
	}

	private send(message: ChildToParentMessage): void {
		this.socket?.write(encodeControlMessage(message));
	}

	private respond(id: string, data?: Record<string, unknown>): void {
		this.send({ type: "response", id, success: true, ...(data ? { data } : {}) });
	}

	private handle(command: PtyCommand): void {
		switch (command.type) {
			case "prompt":
				this.respond(command.id, { disposition: "started" });
				this.options.onPrompt?.(this);
				return;
			case "steer":
			case "follow_up":
				this.respond(command.id, { disposition: "queued" });
				return;
			case "abort":
			case "shutdown":
			case "ping":
				this.respond(command.id, {});
				return;
			case "get_session_stats":
				this.respond(
					command.id,
					this.options.stats ?? {
						sessionFile: this.options.sessionFile ?? "/tmp/child.jsonl",
						sessionId: "child-session",
						assistantMessages: 2,
						tokens: { input: 10, output: 4 },
						cost: 0.02,
						contextUsage: { tokens: 20, contextWindow: 100, percent: 20 },
					},
				);
				return;
			case "get_last_assistant_text": {
				const lastText = typeof this.options.lastText === "function" ? this.options.lastText() : this.options.lastText;
				this.respond(command.id, { text: lastText ?? "the answer" });
				return;
			}
			case "get_state": {
				const state = typeof this.options.state === "function" ? this.options.state() : this.options.state;
				this.respond(command.id, state ?? { isStreaming: false, hasPendingMessages: false });
				return;
			}
		}
	}
}

function requestBase(dir: string, agent: Partial<AgentDefinition> = {}, limits: LaunchLimits = {}, id = "sa-pty"): LaunchRequest {
	const task: Task = { id, agent: "explore", title: "Map the repo", name: "Map the repo", prompt: "Map the repo", state: "running", createdAt: 0, transcript: [] };
	return {
		task,
		agent: { name: "explore", description: "", systemPrompt: "Explore.", extensions: "inherit", source: "builtin", ...agent },
		sessionDir: path.join(dir, "sessions"),
		parentCwd: dir,
		environment: inheritEnvironment(dir),
		limits,
		emit() {},
	};
}

async function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 4000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

/** Connect a raw peer that may be dropped before or right after it connects. */
function connectRaw(socketPath: string): Promise<net.Socket> {
	return new Promise((resolve) => {
		const socket = net.connect(socketPath);
		socket.on("error", () => undefined);
		socket.once("connect", () => resolve(socket));
		socket.once("close", () => resolve(socket));
	});
}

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

test("the child runs the interactive TUI, not RPC, with the same session and limits", () => {
	const request = requestBase("/tmp/pty-args", { tools: ["read", "grep"], model: "anthropic/claude" }, {
		effort: "high",
		skills: ["/skills/review"],
		contextFiles: "none",
		hooks: ["/hooks/guard.ts"],
	});
	const args = ptyChildArgs(request, {
		promptFile: "/tmp/prompt.md",
		parentModel: "x/y",
		controlExtension: "/ext/pty-control.ts",
		guardExtension: "/ext/session-guard.ts",
	});

	assert.deepEqual(args.slice(0, 2), ["--tui-mode", "fullscreen"]);
	assert.equal(args.includes("--mode"), false);
	assert.equal(valueOf(args, "--name"), "explore: Map the repo");
	assert.equal(valueOf(args, "--session-dir"), "/tmp/pty-args/sessions");
	assert.equal(valueOf(args, "--append-system-prompt"), "/tmp/prompt.md");
	assert.equal(valueOf(args, "--model"), "anthropic/claude");
	assert.equal(valueOf(args, "--tools"), "read,grep");
	assert.equal(valueOf(args, "--thinking"), "high");
	assert.deepEqual(allValues(args, "--skill"), ["/skills/review"]);
	assert.deepEqual(allValues(args, "--extension"), ["/hooks/guard.ts", "/ext/pty-control.ts", "/ext/session-guard.ts"]);
	assert.equal(args.includes("--no-context-files"), true);
});

test("a resumed PTY child keeps its session and loads the control extension", () => {
	const request = { ...requestBase("/tmp/pty-resume"), resumeSessionFile: "/tmp/child.jsonl" };
	const args = ptyChildArgs(request, {
		promptFile: "/p.md",
		controlExtension: "/ext/pty-control.ts",
		guardExtension: "/ext/session-guard.ts",
	});
	assert.equal(valueOf(args, "--session"), "/tmp/child.jsonl");
	assert.equal(args.includes("--session-dir"), false);
	assert.equal(args.includes("--append-system-prompt"), false);
	assert.deepEqual(allValues(args, "--extension"), ["/ext/pty-control.ts", "/ext/session-guard.ts"]);
});

test("a resumed PTY child still receives its exact model and reasoning level", () => {
	const request = {
		...requestBase("/tmp/pty-resume-flags", { model: "provider/exact" }, { effort: "high" }),
		resumeSessionFile: "/tmp/child.jsonl",
	};
	const args = ptyChildArgs(request, {
		promptFile: "/p.md",
		parentModel: "parent/model",
		controlExtension: "/ext/pty-control.ts",
		guardExtension: "/ext/session-guard.ts",
	});
	assert.equal(valueOf(args, "--model"), "provider/exact");
	assert.equal(valueOf(args, "--thinking"), "high");
	assert.equal(valueOf(args, "--session"), "/tmp/child.jsonl");
});

test("a resumed PTY session without a recorded prompt keeps the agent prompt", () => {
	const request = { ...requestBase("/tmp/pty-resume"), resumeSessionFile: "/tmp/child.jsonl" };
	const args = ptyChildArgs(request, { promptFile: "/p.md", appendPrompt: true, controlExtension: "/ext/pty-control.ts" });
	assert.equal(valueOf(args, "--append-system-prompt"), "/p.md");
});

test("a PTY session directory is passed once, even without a session file", () => {
	const request = { ...requestBase("/tmp/pty-session"), sessionFileDir: "/tmp/pty-session/sessions" };
	const args = ptyChildArgs(request, { promptFile: "/p.md", controlExtension: "/ext/pty-control.ts" });
	assert.deepEqual(allValues(args, "--session-dir"), ["/tmp/pty-session/sessions"]);
});

test("a prepared PTY child opens its session in the Parent's session directory", () => {
	const request = { ...requestBase("/tmp/pty-session"), sessionFileDir: "/tmp/pty-session/sessions" };
	const args = ptyChildArgs(request, {
		promptFile: "/p.md",
		controlExtension: "/ext/pty-control.ts",
		sessionFile: "/tmp/pty-session/sessions/child.jsonl",
	});
	assert.equal(valueOf(args, "--session"), "/tmp/pty-session/sessions/child.jsonl");
	assert.equal(valueOf(args, "--session-dir"), "/tmp/pty-session/sessions");
	assert.equal(valueOf(args, "--append-system-prompt"), "/p.md");
});

test("the PTY launcher prepares a discoverable session before spawning", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-session-"));
	const sessions = path.join(dir, "sessions");
	fs.mkdirSync(sessions, { recursive: true });
	const parent = path.join(sessions, "parent.jsonl");
	fs.writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: dir })}\n`);
	const fake = new FakePty();
	let spawned: { args: string[]; options: PtySpawnOptions } | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: (_command, args, options) => {
			spawned = { args, options };
			return fake;
		},
	});
	const handle = launcher.launch({
		...requestBase(dir),
		sessionFileDir: sessions,
		parentSessionFile: parent,
	});

	try {
		await waitFor(() => spawned, "spawn");
		const file = valueOf(spawned!.args, "--session");
		assert.ok(file, "the child opens its prepared session");
		assert.equal(path.dirname(file!), sessions);
		assert.equal(valueOf(spawned!.args, "--session-dir"), sessions);
		assert.equal(readSessionHeader(file!).parentSession, parent);
	} finally {
		handle.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a PTY launch that fails before spawning removes its header-only session", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-orphan-"));
	const sessions = path.join(dir, "sessions");
	fs.mkdirSync(sessions, { recursive: true });
	const parent = path.join(sessions, "parent.jsonl");
	fs.writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: dir })}\n`);
	const events: ChildEvent[] = [];
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: () => {
			throw new Error("spawn failed");
		},
	});

	try {
		launcher.launch({
			...requestBase(dir),
			sessionFileDir: sessions,
			parentSessionFile: parent,
			emit: (event) => events.push(event),
		});
		await waitFor(() => events.find((event) => event.kind === "failed"), "spawn failure");
		assert.deepEqual(fs.readdirSync(sessions).filter((name) => name.endsWith(".jsonl")), ["parent.jsonl"]);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a PTY spawn failure removes a non-empty prepared copy, not just a header", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-copy-orphan-"));
	const sessions = path.join(dir, "sessions");
	const legacyDir = path.join(sessions, "subagents");
	fs.mkdirSync(legacyDir, { recursive: true });
	const parent = path.join(sessions, "parent.jsonl");
	fs.writeFileSync(parent, `${JSON.stringify({ type: "session", version: 3, id: "parent", timestamp: new Date().toISOString(), cwd: dir })}\n`);
	const legacy = path.join(legacyDir, "child.jsonl");
	fs.writeFileSync(
		legacy,
		`${JSON.stringify({ type: "session", version: 3, id: "legacy", timestamp: new Date().toISOString(), cwd: dir })}\n${JSON.stringify({ type: "message", message: { role: "user", content: "keep" } })}\n`,
	);
	const events: ChildEvent[] = [];
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: () => {
			throw new Error("spawn failed");
		},
	});

	try {
		launcher.launch({
			...requestBase(dir),
			sessionDir: legacyDir,
			sessionFileDir: sessions,
			parentSessionFile: parent,
			resumeSessionFile: legacy,
			emit: (event) => events.push(event),
		});
		await waitFor(() => events.find((event) => event.kind === "failed"), "spawn failure");
		assert.deepEqual(fs.readdirSync(sessions).filter((name) => name.endsWith(".jsonl")), ["parent.jsonl"], "the prepared copy is gone");
		assert.deepEqual(fs.readdirSync(legacyDir).filter((name) => name.endsWith(".jsonl")), ["child.jsonl"], "the source is untouched");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an agent that disables extensions still gets the control and session-guard extensions", () => {
	const args = ptyChildArgs(requestBase("/tmp/pty-none", { extensions: "none" }), {
		promptFile: "/p.md",
		controlExtension: "/ext/pty-control.ts",
		guardExtension: "/ext/session-guard.ts",
	});
	assert.equal(args.includes("--no-extensions"), true);
	assert.deepEqual(allValues(args, "--extension"), ["/ext/pty-control.ts", "/ext/session-guard.ts"]);
});

test("the Parent's project-trust decision is not left to an invisible child dialog", () => {
	const trusted = ptyChildArgs(requestBase("/tmp/pty-trust"), { promptFile: "/p.md", projectTrust: true });
	assert.equal(trusted.includes("--approve"), true);
	assert.equal(trusted.includes("--no-approve"), false);

	const untrusted = ptyChildArgs(requestBase("/tmp/pty-trust"), { promptFile: "/p.md", projectTrust: false });
	assert.equal(untrusted.includes("--no-approve"), true);
	assert.equal(untrusted.includes("--approve"), false);

	// An unknown decision keeps Pi's normal resolution instead of guessing.
	const unknown = ptyChildArgs(requestBase("/tmp/pty-trust"), { promptFile: "/p.md" });
	assert.equal(unknown.some((arg) => arg === "--approve" || arg === "--no-approve"), false);
});

test("the launcher preserves worktree cwd, model, nesting depth and the ledger", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-launch-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let spawned: { command: string; args: string[]; options: PtySpawnOptions } | undefined;
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;

	const originalDepth = process.env.PI_SUBAGENT_DEPTH;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: ["--from-test"] },
		parentModel: "parent/model",
		stopGraceMs: 20,
		env: {
			PI_SESSION_ID: "parent-session",
			PI_SESSION_FILE: "/tmp/parent.jsonl",
			PI_PROVIDER: "parent",
			PI_MODEL: "parent/model",
			PI_REASONING_LEVEL: "high",
			OSC7577_TOKEN: "parent-token",
			KEEP: "yes",
		},
		spawnPty: (command, args, options) => {
			spawned = { command, args, options };
			sim = new SimChild(options.env, { stats: { sessionFile: "/tmp/child.jsonl", assistantMessages: 3, tokens: { input: 11, output: 7 }, contextUsage: { percent: 5 } } });
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({
			...requestBase(dir, { model: "agent/model" }),
			environment: inheritEnvironment(path.join(dir, "worktree")),
			emit: (event) => events.push(event),
		});
		// Steering may arrive before the child has opened its session.
		const earlySteer = handle.steer("steer now", "steer");

		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");
		assert.ok(spawned);
		assert.equal(spawned!.command, "pi");
		assert.equal(spawned!.args[0], "--from-test");
		assert.equal(spawned!.args.includes("--tui-mode"), true);
		assert.equal(valueOf(spawned!.args, "--model"), "agent/model");
		assert.equal(spawned!.options.cwd, path.join(dir, "worktree"));
		assert.equal(spawned!.options.cols, 120);
		assert.equal(spawned!.options.rows, 40);
		assert.equal(spawned!.options.env.PI_SUBAGENT_CHILD, "1");
		assert.equal(spawned!.options.env.PI_SUBAGENT_DEPTH, String((Number.parseInt(originalDepth ?? "0", 10) || 0) + 1));
		assert.equal(spawned!.options.env.PI_ATTACH_TASK_ID, "sa-pty");
		assert.equal(spawned!.options.env.PI_ATTACH_LEDGER, ledgerPath(path.join(dir, "sessions"), "sa-pty"));
		assert.ok(spawned!.options.env[CONTROL_SOCKET_ENV]);
		assert.equal(spawned!.options.env[CONTROL_TOKEN_ENV]?.length, 64);
		// Parent-session metadata would make the child treat itself as the same
		// conversation; it must not cross the PTY boundary.
		for (const key of ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL", "OSC7577_TOKEN"]) {
			assert.equal(spawned!.options.env[key], undefined, `${key} is stripped`);
		}
		assert.equal(spawned!.options.env.KEEP, "yes");

		assert.ok(events.some((event) => event.kind === "started" && event.sessionFile === "/tmp/child.jsonl"));

		await earlySteer;
		await handle.steer("queue this", "queue");
		assert.deepEqual(
			sim!.commands.filter((entry) => entry.type === "steer" || entry.type === "follow_up").map((entry) => entry.type),
			["steer", "follow_up"],
		);
		assert.equal((sim!.commands.find((entry) => entry.type === "steer") as { message: string }).message, "steer now");

		sim!.event({ type: "message_start", message: { role: "assistant" } });
		sim!.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hel" }, usage: { input: 3, output: 1, cost: { total: 0.01 } } });
		sim!.event({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } });
		sim!.event({ type: "tool_execution_end", toolCallId: "t1", result: { content: [{ type: "text", text: "file" }] }, isError: false, durationMs: 4 });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Hello" }], usage: { input: 10, output: 4, cost: { total: 0.02 } } } });
		sim!.event({ type: "agent_settled", aborted: false });

		const settled = await waitFor(
			() => events.find((event) => event.kind === "settled" || event.kind === "failed"),
			"settled",
		);
		assert.equal(settled.kind, "settled");
		if (settled.kind === "settled") {
			assert.equal(settled.answer, "the answer");
			assert.equal(settled.usage?.turns, 3);
			assert.equal(settled.usage?.inputTokens, 11);
			assert.equal(settled.usage?.contextPercent, 5);
		}
		assert.ok(events.some((event) => event.kind === "assistantDelta" && event.delta === "Hel"));
		assert.ok(events.some((event) => event.kind === "transcript" && event.item.text === "read a.ts"));
		assert.ok(events.some((event) => event.kind === "usage" && event.usage.inputTokens === 3));
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a replacement child session reconnects by PID and updates the Task's session", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-reconnect-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let env: NodeJS.ProcessEnv | undefined;
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;

	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		readyTimeoutMs: 1000,
		reconnectTimeoutMs: 500,
		promptStartTimeoutMs: 1000,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			sim = new SimChild(options.env, { pid: 4242, sessionFile: "/tmp/first-session.jsonl" });
			void sim.connect();
			return fake;
		},
	});

	let attacker: net.Socket | undefined;
	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");
		sim!.event({ type: "agent_start" });
		await waitFor(
			() => (events.some((event) => event.kind === "started" && event.sessionFile === "/tmp/first-session.jsonl") ? true : undefined),
			"first session",
		);

		// `/new`, `/reload` and `/resume` tear down the old extension instance.
		sim!.close();

		// A different process must not take over by reconnecting with a stolen token.
		attacker = net.connect(env![CONTROL_SOCKET_ENV]!);
		attacker.on("error", () => undefined);
		await new Promise<void>((resolve, reject) => {
			attacker!.once("connect", () => resolve());
			attacker!.once("error", reject);
		});
		attacker.write(encodeControlMessage({ type: "hello", version: PTY_PROTOCOL_VERSION, token: env![CONTROL_TOKEN_ENV]!, pid: 9999 }));
		await waitFor(() => (attacker!.destroyed ? true : undefined), "foreign reconnect rejection");

		const replacement = new SimChild(env!, { pid: 4242, sessionFile: "/tmp/second-session.jsonl" });
		await replacement.connect();
		await waitFor(
			() => (events.some((event) => event.kind === "started" && event.sessionFile === "/tmp/second-session.jsonl") ? true : undefined),
			"replacement session",
		);
		assert.equal(events.some((event) => event.kind === "failed"), false);

		await handle.steer("continue in the replacement session");
		assert.ok(replacement.commands.some((command) => command.type === "steer"));
		assert.equal(sim!.commands.some((command) => command.type === "steer"), false, "the old channel is no longer used");
	} finally {
		attacker?.destroy();
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		// The launch's prepared file is tracked separately from the session the
		// child switched to; when it stayed empty it is removed on exit.
		assert.deepEqual(fs.readdirSync(path.join(dir, "sessions")).filter((name) => name.endsWith(".jsonl")), []);
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a child that never reconnects after a session replacement fails instead of hanging", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-reconnect-lost-"));
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;

	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		readyTimeoutMs: 1000,
		reconnectTimeoutMs: 100,
		promptStartTimeoutMs: 1000,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env);
			void sim.connect();
			return new FakePty();
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");
		sim!.event({ type: "agent_start" });
		await waitFor(() => (events.some((event) => event.kind === "started") ? true : undefined), "started");
		sim!.close();

		const failed = await waitFor(() => events.find((event) => event.kind === "failed"), "lost reconnection");
		assert.equal(failed.kind, "failed");
		if (failed.kind === "failed") assert.match(failed.error, /did not reconnect/);
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a reconnect before the first ready still has a deadline", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-reconnect-first-"));
	const events: ChildEvent[] = [];
	let env: NodeJS.ProcessEnv | undefined;
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		readyTimeoutMs: 150,
		reconnectTimeoutMs: 500,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			sim = new SimChild(options.env, { ready: false });
			void sim.connect();
			return new FakePty();
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim ? true : undefined), "first control connection");
		await new Promise((resolve) => setTimeout(resolve, 30));
		sim!.close();

		// A replacement connects but never reaches a session. Clearing the
		// reconnect timer without arming a first-ready deadline would hang here.
		const replacement = new SimChild(env!, { ready: false });
		await replacement.connect();
		const failed = await waitFor(() => events.find((event) => event.kind === "failed"), "ready deadline after reconnect");
		assert.equal(failed.kind, "failed");
		if (failed.kind === "failed") assert.match(failed.error, /did not open its control channel|did not report/i);
		replacement.close();
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a prompt accepted without an agent run fails instead of hanging", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-no-agent-"));
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;

	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		readyTimeoutMs: 1000,
		promptStartTimeoutMs: 50,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env);
			void sim.connect();
			return new FakePty();
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");
		const failed = await waitFor(() => events.find((event) => event.kind === "failed"), "missing agent run");
		assert.equal(failed.kind, "failed");
		if (failed.kind === "failed") assert.match(failed.error, /accepted the prompt but did not start an agent run/);
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a child dialog is reported as waiting and does not look like a swallowed prompt", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-dialog-"));
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		readyTimeoutMs: 1000,
		promptStartTimeoutMs: 50,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env);
			void sim.connect();
			return new FakePty();
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		sim!.event({ type: "ui_prompt_start", kind: "confirm", title: "Allow bash?" });
		const activity = await waitFor(
			() => events.find((event) => event.kind === "activity" && /waiting for input/.test(event.text)),
			"waiting activity",
		);
		assert.match(activity.kind === "activity" ? activity.text : "", /confirm.*Allow bash\?/);

		// Longer than promptStartTimeoutMs: a human answering a dialog is not a
		// prompt that an input handler swallowed.
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(events.some((event) => event.kind === "failed"), false, "the dialog did not fail the Task");

		sim!.event({ type: "ui_prompt_end" });
		sim!.event({ type: "agent_start" });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "the answer" }] } });
		sim!.event({ type: "agent_settled", aborted: false });
		const settled = await waitFor(
			() => events.find((event) => event.kind === "settled" || event.kind === "failed"),
			"settled after the dialog",
		);
		assert.equal(settled.kind, "settled");
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a child that delegated is held until its nested turn delivers", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-nested-"));
	const sessionDir = path.join(dir, "sessions");
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;

	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, { lastText: "nested answer" });
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir, {}, {}, "sa-nested"), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		writeLedger(ledgerPath(sessionDir, "sa-nested"), {
			taskId: "sa-nested",
			depth: 1,
			updatedAt: Date.now(),
			tasks: [{ id: "sa-child", agent: "Explore", name: "Nested", state: "running" }],
		});
		sim!.event({ type: "agent_settled", aborted: false });
		await waitFor(() => (events.some((event) => event.kind === "activity" && /nested task/.test(event.text)) ? true : undefined), "nested wait");
		assert.equal(events.some((event) => event.kind === "settled"), false);

		writeLedger(ledgerPath(sessionDir, "sa-nested"), {
			taskId: "sa-nested",
			depth: 1,
			updatedAt: Date.now(),
			tasks: [{ id: "sa-child", agent: "Explore", name: "Nested", state: "done" }],
		});
		sim!.event({ type: "agent_settled", aborted: false });

		const settled = await waitFor(
			() => events.find((event) => event.kind === "settled" || event.kind === "failed"),
			"settled after nested turn",
		);
		assert.equal(settled.kind, "settled");
		if (settled.kind === "settled") assert.equal(settled.answer, "nested answer");
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the launch handle is available before the child spawns, and reports its exit", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-handle-"));
	const fake = new FakePty();
	let launched: { taskId: string; handle: PtyLaunchHandle } | undefined;
	let spawned = false;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		onLaunch(taskId, handle) {
			launched = { taskId, handle };
		},
		spawnPty: () => {
			spawned = true;
			return fake;
		},
	});
	try {
		const handle = launcher.launch({ ...requestBase(dir), emit() {} });
		assert.equal(spawned, false, "onLaunch runs before the PTY is spawned");
		assert.equal(launched?.taskId, "sa-pty");
		assert.equal(launched?.handle, handle);

		const exits: PtyExitEvent[] = [];
		handle.onExit((event) => exits.push(event));
		// Accepted before a child exists, and simply dropped: no throw.
		handle.write("early bytes");
		await waitFor(() => (spawned ? true : undefined), "spawn");

		handle.stop();
		await waitFor(() => (exits.length > 0 ? true : undefined), "exit event");
		assert.equal(exits[0]?.exitCode, 0);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("stopping before the PTY spawns still reports an exit", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-pre-spawn-"));
	const events: ChildEvent[] = [];
	let spawned = false;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: () => {
			spawned = true;
			return new FakePty();
		},
	});
	try {
		const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		const exits: PtyExitEvent[] = [];
		handle.onExit((event) => exits.push(event));
		handle.stop();

		await waitFor(() => (exits.length > 0 ? true : undefined), "no-child exit");
		assert.equal(spawned, false, "the stop landed before the PTY was spawned");
		assert.equal(exits[0]?.exitCode, 0);
		assert.equal(events.some((event) => event.kind === "failed"), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing PTY implementation fails the Task without stranding the control server", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-missing-"));
	const events: ChildEvent[] = [];
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		spawnPty: () => {
			throw new Error("node-pty is not installed");
		},
	});
	try {
		const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		const exits: PtyExitEvent[] = [];
		handle.onExit((event) => exits.push(event));
		const failed = await waitFor(() => events.find((event) => event.kind === "failed"), "failure");
		assert.equal(failed.kind, "failed");
		if (failed.kind === "failed") assert.match(failed.error, /node-pty is not installed/);
		// A spawn that never produced a process must still report an exit, or a
		// worktree would be retained as if a child were alive.
		await waitFor(() => (exits.length > 0 ? true : undefined), "spawn-failure exit");
		assert.equal(exits[0]?.exitCode, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("stop aborts the child, escalates, and never emits a terminal event", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-stop-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env);
			void sim.connect();
			return fake;
		},
	});

	const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
	await waitFor(() => (events.some((event) => event.kind === "started") ? true : undefined), "started");
	handle.stop();
	await waitFor(() => (sim?.commands.some((entry) => entry.type === "abort") ? true : undefined), "abort");
	await waitFor(() => (fake.killed.includes("SIGTERM") ? true : undefined), "SIGTERM");
	await new Promise((resolve) => setTimeout(resolve, 40));

	assert.equal(events.some((event) => event.kind === "settled" || event.kind === "failed"), false);
	fs.rmSync(dir, { recursive: true, force: true });
});

test("an invalid control token never becomes a usable child", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-token-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		readyTimeoutMs: 200,
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, { token: "not-the-token", ready: false });
			void sim.connect();
			return fake;
		},
	});
	try {
		launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		const failed = await waitFor(() => events.find((event) => event.kind === "failed"), "handshake failure");
		assert.equal(failed.kind, "failed");
		if (failed.kind === "failed") assert.match(failed.error, /control channel|did not open/i);
	} finally {
		sim?.close();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a second authenticated connection cannot take over the child", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-takeover-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let env: NodeJS.ProcessEnv | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			sim = new SimChild(options.env);
			void sim.connect();
			return fake;
		},
	});
	const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
	let attacker: net.Socket | undefined;
	try {
		await waitFor(() => (events.some((event) => event.kind === "started") ? true : undefined), "started");

		attacker = net.connect(env![CONTROL_SOCKET_ENV]!);
		attacker.on("error", () => undefined);
		const closed = new Promise<void>((resolve) => attacker!.once("close", () => resolve()));
		await new Promise<void>((resolve, reject) => {
			attacker!.once("connect", () => resolve());
			attacker!.once("error", reject);
		});
		attacker.write(
			encodeControlMessage({ type: "hello", version: PTY_PROTOCOL_VERSION, token: env![CONTROL_TOKEN_ENV]!, pid: 1 }),
		);
		await Promise.race([
			closed,
			new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error("the second connection stayed open")), 1000)),
		]);

		// The original channel is untouched: commands still reach the real child.
		await handle.steer("still connected");
		assert.ok(
			sim!.commands.some((command) => command.type === "steer" && (command as { message?: string }).message === "still connected"),
			"the authenticated child still owns the channel",
		);
	} finally {
		attacker?.destroy();
		sim?.close();
		handle.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a stolen token cannot claim the Task before the spawned child connects", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-first-pid-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let env: NodeJS.ProcessEnv | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		readyTimeoutMs: 1000,
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			return fake;
		},
	});
	const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
	let attacker: net.Socket | undefined;
	let sim: SimChild | undefined;
	try {
		await waitFor(() => (env ? true : undefined), "control endpoint");
		attacker = net.connect(env![CONTROL_SOCKET_ENV]!);
		attacker.on("error", () => undefined);
		const closed = new Promise<void>((resolve) => attacker!.once("close", () => resolve()));
		await new Promise<void>((resolve, reject) => {
			attacker!.once("connect", () => resolve());
			attacker!.once("error", reject);
		});
		// The token is valid; only the PID proves this is not the spawned child.
		attacker.write(
			encodeControlMessage({
				type: "hello",
				version: PTY_PROTOCOL_VERSION,
				token: env![CONTROL_TOKEN_ENV]!,
				pid: 777,
			}),
		);
		await Promise.race([
			closed,
			new Promise<void>((_resolve, reject) => setTimeout(() => reject(new Error("the spoofed first connection stayed open")), 1000)),
		]);

		// The rejection is not latched: the real child can still open its channel.
		sim = new SimChild(env!, { pid: 4242 });
		await sim.connect();
		await waitFor(() => (events.some((event) => event.kind === "started") ? true : undefined), "started after spoof");
		assert.equal(events.some((event) => event.kind === "failed"), false, "a rejected peer does not fail the Task");
		await handle.steer("through the real child");
		assert.ok(sim.commands.some((command) => command.type === "steer"));
	} finally {
		attacker?.destroy();
		sim?.close();
		handle.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("unauthenticated connections are bounded and cannot starve the real child", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-pending-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let env: NodeJS.ProcessEnv | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		readyTimeoutMs: 1000,
		stopGraceMs: 20,
		maxPendingConnections: 3,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			return fake;
		},
	});
	const handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
	const sockets: net.Socket[] = [];
	let sim: SimChild | undefined;
	try {
		await waitFor(() => (env ? true : undefined), "control endpoint");
		for (let index = 0; index < 5; index += 1) sockets.push(await connectRaw(env![CONTROL_SOCKET_ENV]!));

		await waitFor(
			() => (sockets.filter((socket) => socket.destroyed).length >= 2 ? true : undefined),
			"evicted unauthenticated sockets",
		);

		sim = new SimChild(env!);
		await sim.connect();
		await waitFor(() => (events.some((event) => event.kind === "started") ? true : undefined), "started");
		await handle.steer("through the real channel");
		assert.ok(sim.commands.some((command) => command.type === "steer"));
	} finally {
		for (const socket of sockets) socket.destroy();
		sim?.close();
		handle.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an idle unauthenticated connection is dropped at the handshake deadline", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-handshake-"));
	let env: NodeJS.ProcessEnv | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		readyTimeoutMs: 5000,
		handshakeTimeoutMs: 50,
		stopGraceMs: 20,
		spawnPty: (_command, _args, options) => {
			env = options.env;
			return new FakePty();
		},
	});
	const handle = launcher.launch({ ...requestBase(dir), emit: () => undefined });
	let socket: net.Socket | undefined;
	try {
		await waitFor(() => (env ? true : undefined), "control endpoint");
		socket = await connectRaw(env![CONTROL_SOCKET_ENV]!);
		await waitFor(() => (socket!.destroyed ? true : undefined), "handshake deadline", 2000);
	} finally {
		socket?.destroy();
		handle.stop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the node-pty adapter maps its lifecycle onto PtyProcess", () => {
	let spawned: { file: string; argv: string[]; options: Record<string, unknown> } | undefined;
	let dataListener: ((data: string) => void) | undefined;
	let exitListener: ((event: { exitCode: number; signal?: number }) => void) | undefined;
	const writes: string[] = [];
	const resizes: Array<[number, number]> = [];
	const kills: string[] = [];

	const spawner = createNodePtySpawner(() => ({
		spawn(file: string, argv: string[], options: Record<string, unknown>) {
			spawned = { file, argv, options };
			return {
				pid: 77,
				write: (data: string) => writes.push(data),
				resize: (cols: number, rows: number) => resizes.push([cols, rows]),
				kill: (signal?: string) => kills.push(signal ?? "SIGTERM"),
				onData: (listener: (data: string) => void) => {
					dataListener = listener;
					return { dispose() {} };
				},
				onExit: (listener: (event: { exitCode: number; signal?: number }) => void) => {
					exitListener = listener;
					return { dispose() {} };
				},
			};
		},
	}));

	const child = spawner("pi", ["--tui-mode", "fullscreen"], { cols: 100, rows: 30, cwd: "/work", env: { A: "1" }, name: "xterm-256color" });
	child.write("hello");
	child.resize(120, 40);
	child.kill("SIGTERM");
	const seen: PtyExitEvent[] = [];
	const output: string[] = [];
	child.onData((data) => output.push(data));
	child.onExit((event) => seen.push(event));
	dataListener!("output");
	exitListener!({ exitCode: 0, signal: 15 });

	assert.deepEqual(spawned, {
		file: "pi",
		argv: ["--tui-mode", "fullscreen"],
		options: { name: "xterm-256color", cols: 100, rows: 30, cwd: "/work", env: { A: "1" } },
	});
	assert.deepEqual(writes, ["hello"]);
	assert.deepEqual(resizes, [[120, 40]]);
	assert.deepEqual(kills, ["SIGTERM"]);
	assert.deepEqual(output, ["output"]);
	assert.deepEqual(seen, [{ exitCode: 0, signal: 15 }]);
});

test("a nested delivery that starts after the grace period is not truncated", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-late-delivery-"));
	const sessionDir = path.join(dir, "sessions");
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	const latest = { text: "STANDARDS_ONLY", streaming: false, pending: false };
	let probes = 0;
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		nestedGraceMs: 60,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, {
				lastText: () => latest.text,
				state: () => {
					probes += 1;
					return { isStreaming: latest.streaming, hasPendingMessages: latest.pending };
				},
			});
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir, {}, {}, "sa-pty-late"), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		// The nested Task is already done in the ledger, so the first turn's end
		// takes the grace path rather than the hold path.
		writeLedger(ledgerPath(sessionDir, "sa-pty-late"), {
			taskId: "sa-pty-late",
			depth: 1,
			updatedAt: Date.now(),
			tasks: [{ id: "sa-child", agent: "Explore", name: "Nested", state: "done" }],
		});
		sim!.event({ type: "agent_start" });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "STANDARDS_ONLY" }] } });
		sim!.event({ type: "agent_settled", aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 15));

		// The Delivery starts a follow-up run while the old grace timer would fire.
		latest.streaming = true;
		latest.text = "PARTIAL_CORRECTION_STILL_STREAMING";
		sim!.event({ type: "agent_start" });
		await new Promise((resolve) => setTimeout(resolve, 120));
		assert.equal(events.some((event) => event.kind === "settled" || event.kind === "failed"), false, "no settle while the follow-up streams");

		latest.streaming = false;
		latest.text = "FULL_FEEDBACK_SECOND_TURN";
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FULL_FEEDBACK_SECOND_TURN" }] } });
		sim!.event({ type: "agent_end" });
		sim!.event({ type: "agent_settled", aborted: false });

		const settled = await waitFor(() => events.find((event) => event.kind === "settled" || event.kind === "failed"), "settled after the follow-up");
		assert.equal(settled.kind, "settled");
		if (settled.kind === "settled") assert.equal(settled.answer, "FULL_FEEDBACK_SECOND_TURN");
		assert.ok(probes > 0, "the launcher asked the child for control status");
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a queued nested delivery keeps the PTY Task open before its run starts", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-pending-delivery-"));
	const sessionDir = path.join(dir, "sessions");
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	const latest = { text: "STANDARDS_ONLY", streaming: false, pending: true };
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		nestedGraceMs: 40,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, {
				lastText: () => latest.text,
				state: () => ({ isStreaming: latest.streaming, hasPendingMessages: latest.pending }),
			});
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir, {}, {}, "sa-pty-pending"), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		writeLedger(ledgerPath(sessionDir, "sa-pty-pending"), {
			taskId: "sa-pty-pending",
			depth: 1,
			updatedAt: Date.now(),
			tasks: [{ id: "sa-child", agent: "Explore", name: "Nested", state: "done" }],
		});
		sim!.event({ type: "agent_start" });
		sim!.event({ type: "agent_settled", aborted: false });
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.equal(events.some((event) => event.kind === "settled" || event.kind === "failed"), false, "a pending delivery blocks settlement");

		latest.pending = false;
		latest.streaming = true;
		latest.text = "PARTIAL_CORRECTION_STILL_STREAMING";
		sim!.event({ type: "agent_start" });
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.equal(events.some((event) => event.kind === "settled" || event.kind === "failed"), false, "the queued run is not truncated");

		latest.streaming = false;
		latest.text = "FULL_FEEDBACK_SECOND_TURN";
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "FULL_FEEDBACK_SECOND_TURN" }] } });
		sim!.event({ type: "agent_end" });
		sim!.event({ type: "agent_settled", aborted: false });
		const settled = await waitFor(() => events.find((event) => event.kind === "settled" || event.kind === "failed"), "settled after the queued delivery");
		assert.equal(settled.kind, "settled");
		if (settled.kind === "settled") assert.equal(settled.answer, "FULL_FEEDBACK_SECOND_TURN");
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a terminal length stop fails the PTY Task instead of reporting completed", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-length-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		nestedGraceMs: 30,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, { lastText: "" });
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		// The real repro: a final assistant message with no text, no tool calls
		// and stopReason "length" must fail, not settle as completed.
		sim!.event({ type: "agent_start" });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [], stopReason: "length" } });
		sim!.event({ type: "agent_end" });
		sim!.event({ type: "agent_settled", aborted: false });

		const settled = await waitFor(() => events.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.kind, "failed", "a token-limit stop is not a completed answer");
		assert.equal(events.some((event) => event.kind === "settled"), false);
		if (settled.kind === "failed") {
			assert.match(settled.error, /response was truncated .*output token limit/);
			assert.match(settled.error, /higher max output limit or split the Task/);
			assert.equal(settled.partial, "");
		}
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a successful PTY message after a length stop preserves recovery", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-length-recovery-"));
	const fake = new FakePty();
	const events: ChildEvent[] = [];
	const latest = { text: "" };
	let sim: SimChild | undefined;
	let handle: PtyLaunchHandle | undefined;
	const launcher = createPtyLauncher({
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		nestedGraceMs: 30,
		spawnPty: (_command, _args, options) => {
			sim = new SimChild(options.env, { lastText: () => latest.text });
			void sim.connect();
			return fake;
		},
	});

	try {
		handle = launcher.launch({ ...requestBase(dir), emit: (event) => events.push(event) });
		await waitFor(() => (sim?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		sim!.event({ type: "agent_start" });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [], stopReason: "length" } });
		// Pi retries after the cut-off. That later run owns the outcome, so the
		// terminal length must not stick once a complete message arrives.
		latest.text = "RECOVERED_ANSWER";
		sim!.event({ type: "agent_start" });
		sim!.event({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "RECOVERED_ANSWER" }], stopReason: "stop" } });
		sim!.event({ type: "agent_end" });
		sim!.event({ type: "agent_settled", aborted: false });

		const settled = await waitFor(() => events.find((event) => event.kind === "settled" || event.kind === "failed"), "settlement");
		assert.equal(settled.kind, "settled");
		if (settled.kind === "settled") assert.equal(settled.answer, "RECOVERED_ANSWER");
		assert.equal(events.some((event) => event.kind === "failed"), false);
	} finally {
		handle?.stop();
		await new Promise((resolve) => setTimeout(resolve, 50));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
