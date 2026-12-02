import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

import type { AgentDefinition } from "../src/agents.ts";
import { inheritEnvironment } from "../src/environment.ts";
import { createControlDecoder, encodeControlMessage, isPtyCommand, type ChildToParentMessage, type PtyCommand } from "../src/pty-protocol.ts";
import {
	CONTROL_SOCKET_ENV,
	CONTROL_TOKEN_ENV,
	PTY_PROTOCOL_VERSION,
} from "../src/pty-protocol.ts";
import { PtyAttachView, ENTER_ALT_SCREEN, LEAVE_ALT_SCREEN, type AttachStdinLike, type AttachStdoutLike, type AttachTuiLike } from "../src/pty-attach.ts";
import type { MirrorScreen } from "../src/pty-mirror.ts";
import { checkPtySupport, createPtyRuntime } from "../src/pty-runtime.ts";
import type { PtyExitEvent, PtyProcess, PtySpawnOptions } from "../src/pty-child.ts";
import { TaskRegistry, type LaunchRequest, type Task } from "../src/tasks.ts";

/** The checkout root, so a guard path assertion is not absolute-machine specific. */
function extensionRoot(): string {
	return path.resolve(import.meta.dirname, "..");
}

class FakeScreen implements MirrorScreen {
	readonly writes: string[] = [];
	content = "";
	resizes: Array<[number, number]> = [];
	disposed = false;

	write(data: string, callback?: () => void): void {
		this.writes.push(data);
		this.content += data;
		callback?.();
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}
	serialize(): string {
		return this.content;
	}
	dispose(): void {
		this.disposed = true;
	}
}

class FakePty implements PtyProcess {
	readonly pid = 5150;
	readonly writes: string[] = [];
	readonly resizes: Array<[number, number]> = [];
	readonly killed: string[] = [];
	private readonly dataListeners = new Set<(data: string) => void>();
	private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();
	private exited = false;

	write(data: string): void {
		this.writes.push(data);
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}
	kill(signal?: NodeJS.Signals | string): void {
		this.killed.push(signal ?? "SIGTERM");
		queueMicrotask(() => this.exit({ exitCode: 0, signal }));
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

/** The smallest child that answers the control handshake and a prompt. */
class SimChild {
	readonly commands: PtyCommand[] = [];
	private readonly decoder = createControlDecoder((message) => {
		if (!isPtyCommand(message)) return;
		this.commands.push(message);
		this.respond(message);
	});
	private socket: net.Socket | undefined;
	private readonly env: NodeJS.ProcessEnv;
	private readonly sessionFile: string;

	constructor(env: NodeJS.ProcessEnv, sessionFile: string) {
		this.env = env;
		this.sessionFile = sessionFile;
	}

	async connect(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const socket = net.connect(this.env[CONTROL_SOCKET_ENV]!);
			this.socket = socket;
			socket.on("data", (chunk) => this.decoder.push(chunk));
			socket.once("error", reject);
			socket.once("connect", () => {
				socket.removeListener("error", reject);
				this.send({ type: "hello", version: PTY_PROTOCOL_VERSION, token: this.env[CONTROL_TOKEN_ENV]!, pid: 5150, cwd: "/work" });
				this.send({ type: "ready", sessionFile: this.sessionFile, sessionId: "child", cwd: "/work", mode: "tui" });
				resolve();
			});
		});
	}

	private send(message: ChildToParentMessage): void {
		this.socket?.write(encodeControlMessage(message));
	}

	private respond(command: PtyCommand): void {
		if (command.type === "get_session_stats") {
			this.send({
				type: "response",
				id: command.id,
				success: true,
				data: { sessionFile: this.sessionFile, assistantMessages: 1, tokens: { input: 1, output: 1 } },
			});
			return;
		}
		if (command.type === "get_last_assistant_text") {
			this.send({ type: "response", id: command.id, success: true, data: { text: "answer" } });
			return;
		}
		this.send({ type: "response", id: command.id, success: true, data: { disposition: "started" } });
	}

	close(): void {
		this.socket?.destroy();
	}

	/** End the agent's turn, as the child extension reports it. */
	settle(aborted = false): void {
		this.send({ type: "event", event: { type: "agent_settled", aborted } });
	}
}

class FakeStdin extends EventEmitter implements AttachStdinLike {
	readonly isTTY = true;
	rawModes: boolean[] = [];
	resumes = 0;
	pauses = 0;

	setRawMode(mode: boolean): void {
		this.rawModes.push(mode);
	}
	resume(): void {
		this.resumes += 1;
	}
	pause(): void {
		this.pauses += 1;
	}
	setEncoding(): void {}
	emitData(data: string): void {
		this.emit("data", data);
	}
}

class FakeStdout extends EventEmitter implements AttachStdoutLike {
	readonly isTTY = true;
	columns = 80;
	rows = 24;
	output = "";

	write(data: string): void {
		this.output += data;
	}
	emitResize(): void {
		this.emit("resize");
	}
}

class FakeTui implements AttachTuiLike {
	stops: Array<{ preserveScreen?: boolean }> = [];
	starts = 0;
	renders = 0;
	terminal = { write() {}, setTitle() {}, setProgress() {} };

	stop(options?: { preserveScreen?: boolean }): void {
		this.stops.push(options ?? {});
	}
	start(): void {
		this.starts += 1;
	}
	requestRender(): void {
		this.renders += 1;
	}
}

function agent(): AgentDefinition {
	return {
		name: "explore",
		description: "test",
		systemPrompt: "Explore.",
		extensions: "inherit",
		source: "builtin",
	};
}

function request(dir: string, id = "sa-pty"): LaunchRequest {
	const task: Task = {
		id,
		agent: "explore",
		title: "Map the repo",
		name: "Map the repo",
		prompt: "Map the repo",
		state: "running",
		createdAt: 0,
		transcript: [],
	};
	return {
		task,
		agent: agent(),
		sessionDir: path.join(dir, "sessions"),
		parentCwd: dir,
		environment: inheritEnvironment(dir),
		limits: {},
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

function spawnSimulating(
	dir: string,
	onSpawn?: (options: PtySpawnOptions) => void,
): { pty: FakePty; spawnPty: (command: string, args: string[], options: PtySpawnOptions) => PtyProcess; current: () => SimChild | undefined } {
	const pty = new FakePty();
	let current: SimChild | undefined;
	return {
		pty,
		current: () => current,
		spawnPty: (_command, _args, options) => {
			onSpawn?.(options);
			current = new SimChild(options.env, path.join(dir, "child.jsonl"));
			void current.connect();
			return pty;
		},
	};
}

test("a PTY Task has a live mirrored terminal from the first byte", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-runtime-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const registry = new TaskRegistry({
			concurrency: 1,
			resolveAgent: () => agent(),
			launcher: runtime.runtime.launcher,
			sessionDir: path.join(dir, "sessions"),
			cwd: dir,
			newId: () => "sa-pty",
		});
		const started = registry.start("explore", "Map the repo");
		assert.equal(started.ok, true);

		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		assert.equal(session.alive, true);
		await waitFor(() => (spawned.current() ? true : undefined), "child spawn");
		spawned.pty.emitData("\x1b[?2004hhello from the child\x1b[c");
		assert.match(session.serializedScreen(), /hello from the child/);
		assert.deepEqual(session.takePendingQueries(), "\x1b[c");

		await waitFor(() => (spawned.current()?.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");
		assert.match(screen.content, /hello from the child/);

		registry.shutdown();
		await waitFor(() => (session.alive ? undefined : true), "child exit");
		runtime.runtime.release("sa-pty");
		assert.equal(screen.disposed, true);
		assert.equal(session.alive, false);
		assert.equal(runtime.runtime.terminalFor("sa-pty"), undefined);
		runtime.runtime.release("sa-pty");
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the Parent's project-trust decision reaches the child arguments", { timeout: 5000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-trust-"));
	let spawnedArgs: string[] | undefined;
	const created = createPtyRuntime({
		probe: () => undefined,
		createScreen: () => new FakeScreen(),
		projectTrust: true,
		invocation: { command: "pi", args: [] },
		spawnPty: (_command, args) => {
			spawnedArgs = args;
			return new FakePty();
		},
	});
	assert.ok("runtime" in created);
	try {
		const handle = created.runtime.launcher.launch(request(dir));
		await waitFor(() => spawnedArgs, "spawn");
		assert.ok(spawnedArgs!.includes("--approve"), "a trusted Parent does not let the child ask a hidden trust dialog");
		handle.stop();
	} finally {
		created.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the adopted terminal hands over to a real child TUI and back", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-handoff-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const handle = runtime.runtime.launcher.launch(request(dir));
		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		await waitFor(() => (spawned.current() ? true : undefined), "child spawn");
		spawned.pty.emitData("\x1b[?2004hchild screen\x1b[c");

		const tui = new FakeTui();
		const stdin = new FakeStdin();
		const stdout = new FakeStdout();
		const reasons: string[] = [];
		const view = new PtyAttachView({ session, tui, stdin, stdout, onDetach: (reason) => reasons.push(reason) });

		await view.attach();
		assert.equal(view.attached, true);
		assert.deepEqual(tui.stops, [{ preserveScreen: true }]);
		assert.ok(stdout.output.includes(ENTER_ALT_SCREEN));
		assert.match(stdout.output, /child screen/);
		assert.ok(stdout.output.includes("\x1b[?2004h"));
		assert.equal(stdin.rawModes.at(-1), true);

		stdin.emitData("typed");
		assert.deepEqual(spawned.pty.writes, ["typed"]);

		stdin.emitData("\x1d");
		assert.equal(view.attached, false);
		assert.deepEqual(reasons, ["key"]);
		assert.ok(stdout.output.includes(LEAVE_ALT_SCREEN));
		assert.equal(tui.starts, 1);
		assert.ok(tui.renders >= 1);
		assert.equal(stdin.rawModes.at(-1), false);

		view.dispose();
		handle.stop();
		runtime.runtime.release("sa-pty");
		assert.equal(screen.disposed, true);
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an attached handoff keeps the child alive through settlement, then stops it", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-settle-attached-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const terminal: Task[] = [];
		const registry = new TaskRegistry({
			concurrency: 1,
			resolveAgent: () => agent(),
			launcher: runtime.runtime.launcher,
			sessionDir: path.join(dir, "sessions"),
			cwd: dir,
			newId: () => "sa-pty",
			onTerminal: (task) => {
				terminal.push(task);
				runtime!.runtime.release(task.id);
			},
		});
		assert.equal(registry.start("explore", "Map the repo").ok, true);

		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		const child = await waitFor(() => spawned.current(), "child spawn");
		await waitFor(() => (child.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		// The user owns the terminal: reserve the child before settlement.
		const releaseHold = runtime.runtime.hold("sa-pty");
		child.settle();
		await waitFor(() => (registry.get("sa-pty")?.state === "done" ? true : undefined), "settled Task");
		await new Promise((resolve) => setTimeout(resolve, 50));

		assert.deepEqual(spawned.pty.killed, [], "settlement must not kill an attached child");
		assert.equal(session.alive, true);
		assert.equal(runtime.runtime.terminalFor("sa-pty"), session, "the mirror stays for the attached view");
		assert.equal(terminal.length, 0, "the Delivery and mirror release wait for the child's exit");

		// Detaching releases the hold; the deferred stop reaches the child at once.
		releaseHold();
		await waitFor(() => (terminal.length === 1 ? true : undefined), "terminal callback");
		await waitFor(() => (spawned.pty.killed.includes("SIGTERM") ? true : undefined), "deferred stop");
		await waitFor(() => (session.alive ? undefined : true), "child exit");
		assert.equal(screen.disposed, true);
		assert.equal(runtime.runtime.terminalFor("sa-pty"), undefined);

		// Releasing again is harmless, and a hold after shutdown does nothing.
		runtime.runtime.release("sa-pty");
		assert.equal(typeof runtime.runtime.hold("sa-pty"), "function");
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a stop that arrives while attached waits for the handoff to end", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-stop-attached-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const terminal: Task[] = [];
		const registry = new TaskRegistry({
			concurrency: 1,
			resolveAgent: () => agent(),
			launcher: runtime.runtime.launcher,
			sessionDir: path.join(dir, "sessions"),
			cwd: dir,
			newId: () => "sa-pty",
			onTerminal: (task) => {
				terminal.push(task);
				runtime!.runtime.release(task.id);
			},
		});
		assert.equal(registry.start("explore", "Map the repo").ok, true);

		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		const child = await waitFor(() => spawned.current(), "child spawn");
		await waitFor(() => (child.commands.some((entry) => entry.type === "prompt") ? true : undefined), "prompt");

		const releaseHold = runtime.runtime.hold("sa-pty");
		assert.equal(registry.stop("sa-pty"), true);
		assert.equal(registry.get("sa-pty")?.state, "stopped");
		await new Promise((resolve) => setTimeout(resolve, 50));

		// Neither the PTY signal nor the control-channel shutdown may reach a
		// child that currently owns the user's terminal.
		assert.deepEqual(spawned.pty.killed, []);
		assert.equal(child.commands.some((entry) => entry.type === "shutdown"), false);
		assert.equal(session.alive, true);
		assert.equal(terminal.length, 0, "the stopped Task settles when the child really exits");

		releaseHold();
		await waitFor(() => (child.commands.some((entry) => entry.type === "shutdown") ? true : undefined), "deferred shutdown");
		await waitFor(() => (terminal.length === 1 ? true : undefined), "terminal callback");
		assert.equal(terminal[0]!.state, "stopped");
		assert.equal(screen.disposed, true);
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("release defers while a view is attached, and a later release still stops the child", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-attached-release-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const handle = runtime.runtime.launcher.launch(request(dir));
		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		await waitFor(() => (spawned.current() ? true : undefined), "child spawn");

		session.setAttached(true);
		runtime.runtime.release("sa-pty");
		assert.deepEqual(spawned.pty.killed, [], "an attached view keeps ownership of its child");
		assert.equal(session.alive, true);

		session.setAttached(false);
		runtime.runtime.release("sa-pty");
		await waitFor(() => (spawned.pty.killed.length > 0 ? true : undefined), "stop after detach");
		assert.equal(screen.disposed, true);
		handle.stop();
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("holds are reference-counted and a pending release lands with the last one", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-holds-"));
	const screen = new FakeScreen();
	const spawned = spawnSimulating(dir);
	let runtime: ReturnType<typeof createPtyRuntime> | undefined;

	try {
		runtime = createPtyRuntime({
			probe: () => undefined,
			createScreen: () => screen,
			spawnPty: spawned.spawnPty,
			invocation: { command: "pi", args: [] },
			stopGraceMs: 20,
			cols: 100,
			rows: 30,
		});
		assert.ok("runtime" in runtime);

		const handle = runtime.runtime.launcher.launch(request(dir));
		const session = await waitFor(() => runtime!.runtime.terminalFor("sa-pty"), "adopted terminal");
		await waitFor(() => (spawned.current() ? true : undefined), "child spawn");

		const first = runtime.runtime.hold("sa-pty");
		const second = runtime.runtime.hold("sa-pty");
		runtime.runtime.release("sa-pty");
		first();
		first(); // Idempotent: a second call must not steal the other hold.
		assert.equal(spawned.pty.killed.length, 0);
		assert.equal(session.alive, true, "one hold still owns the child");

		second();
		await waitFor(() => (spawned.pty.killed.length > 0 ? true : undefined), "stop after the last hold");
		assert.equal(session.alive, false);
		assert.equal(screen.disposed, true);
		assert.equal(runtime.runtime.terminalFor("sa-pty"), undefined);
		handle.stop();
	} finally {
		spawned.current()?.close();
		if (runtime && "runtime" in runtime) runtime.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("missing PTY dependencies report an actionable fallback instead of throwing", () => {
	const missing = checkPtySupport((name) => {
		if (name === "node-pty") throw new Error("no native build");
		return {};
	});
	assert.equal(missing.ok, false);
	if (!missing.ok) {
		assert.match(missing.error, /node-pty/);
		assert.match(missing.error, /transport to "rpc"/);
	}

	const created = createPtyRuntime({ probe: () => "node-pty is missing" });
	assert.ok("error" in created);
	if ("error" in created) assert.match(created.error, /node-pty/);
});

test("the real optional PTY packages load or fail with an install hint", () => {
	const result = checkPtySupport();
	if (result.ok) return;
	assert.match(result.error, /node-pty|@xterm/);
});

const realSupport = checkPtySupport();

test(
	"real node-pty output reaches the real xterm mirror",
	{ skip: process.platform === "win32" || !realSupport.ok, timeout: 10_000 },
	async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-real-"));
		const created = createPtyRuntime({
			cols: 60,
			rows: 10,
			stopGraceMs: 100,
			readyTimeoutMs: 1000,
			// A shell ignores the Pi arguments appended after its script.
			invocation: { command: "/bin/sh", args: ["-c", "printf 'hello from real pty'; sleep 0.2"] },
		});
		assert.ok("runtime" in created);
		try {
			const handle = created.runtime.launcher.launch(request(dir));
			const session = await waitFor(() => created.runtime.terminalFor("sa-pty"), "real terminal");
			await waitFor(
				() => (session.serializedScreen().includes("hello from real pty") ? true : undefined),
				"real mirror content",
			);
			await session.whenMirrorIdle(100);
			// The runtime must pass the xterm *screen*, not a whole PtyMirror:
			// a nested mirror would still paint, but its write callbacks would be
			// swallowed and this counter would stay at one forever.
			assert.equal(
				(session as unknown as { mirror: { pendingWrites: number } }).mirror.pendingWrites,
				0,
			);
			handle.stop();
		} finally {
			created.runtime.dispose();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("a finished session reopens as a real Pi TUI with a clean child environment", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-reopen-"));
	const sessionFile = path.join(dir, "child.jsonl");
	const parentSession = path.join(dir, "parent.jsonl");
	fs.writeFileSync(
		sessionFile,
		`${JSON.stringify({ type: "session", version: 3, id: "child", timestamp: "2025-01-01T00:00:00.000Z", cwd: "/work", parentSession, piAttach: { taskId: "sa-pty" } })}\n`,
	);
	const screen = new FakeScreen();
	const spawned: Array<{ command: string; args: string[]; options: PtySpawnOptions }> = [];
	const child = new FakePty();
	const created = createPtyRuntime({
		probe: () => undefined,
		createScreen: () => screen,
		spawnPty: (command, args, options) => {
			spawned.push({ command, args, options });
			return child;
		},
		invocation: { command: "pi", args: ["--no-extensions"] },
		extraArgs: ["--extension", "/tmp/fixture.ts"],
		cols: 90,
		rows: 30,
		terminalName: "xterm-256color",
		env: { PI_SESSION_ID: "parent", KEEP: "yes" },
	});
	assert.ok("runtime" in created);
	try {
		const opened = await created.runtime.reopen("sa-pty", sessionFile, { cwd: dir });
		assert.ok("reopened" in opened, "the finished session opens");

		assert.equal(spawned.length, 1);
		assert.equal(spawned[0]!.command, "pi");
		assert.deepEqual(spawned[0]!.args.slice(0, 7), [
			"--no-extensions",
			"--extension",
			"/tmp/fixture.ts",
			"--extension",
			path.join(extensionRoot(), "src", "session-guard.ts"),
			"--session",
			sessionFile,
		]);
		assert.deepEqual(spawned[0]!.args.slice(7), ["--tui-mode", "fullscreen"]);
		assert.equal(spawned[0]!.options.env.PI_ATTACH_SESSION_GUARD, "1");
		assert.equal(spawned[0]!.options.env.PI_ATTACH_SESSION_GUARD_OWN, sessionFile);
		assert.equal(spawned[0]!.options.env.PI_ATTACH_SESSION_GUARD_PARENT, parentSession);
		assert.equal(spawned[0]!.options.env.PI_ATTACH_SESSION_GUARD_TASK, "sa-pty");
		assert.ok(spawned[0]!.options.env.PI_ATTACH_SESSION_GUARD_FILES?.endsWith(`session-guard-${process.pid}.json`));
		assert.equal(spawned[0]!.options.cwd, dir);
		assert.equal(spawned[0]!.options.cols, 90);
		assert.equal(spawned[0]!.options.rows, 30);
		assert.equal(spawned[0]!.options.env.PI_SESSION_ID, undefined, "the Parent's session identity is stripped");
		assert.equal(spawned[0]!.options.env.PI_ATTACH_TASK_ID, undefined, "a viewer is not a Task");
		assert.equal(spawned[0]!.options.env.PI_ATTACH_LEDGER, undefined, "a viewer publishes no ledger");
		assert.equal(spawned[0]!.options.env.PI_SUBAGENT_CHILD, "1");
		assert.ok(Number(spawned[0]!.options.env.PI_SUBAGENT_DEPTH) >= 1, "the viewer is a child, never a second Parent");
		assert.equal(spawned[0]!.options.env.KEEP, "yes");
		assert.equal(created.runtime.reopenedFor("sa-pty"), opened.reopened.session);
		assert.equal(created.runtime.terminalFor("sa-pty"), undefined, "the viewer is not the Task's mirror");

		const again = await created.runtime.reopen("sa-pty", sessionFile);
		assert.ok("error" in again);
		assert.match(again.error, /already open/);
		assert.equal(spawned.length, 1, "a second viewer never starts");

		await opened.reopened.close();
		assert.deepEqual(child.killed, ["SIGTERM"]);
		assert.equal(opened.reopened.session.alive, false);
		assert.equal(created.runtime.reopenedFor("sa-pty"), undefined);
	} finally {
		created.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a reopen waits for the original child, and a viewer blocks a resumed child", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-reopen-wait-"));
	const sessionFile = path.join(dir, "child.jsonl");
	fs.writeFileSync(sessionFile, "{}\n");
	const spawned: FakePty[] = [];
	const created = createPtyRuntime({
		probe: () => undefined,
		createScreen: () => new FakeScreen(),
		spawnPty: () => {
			const child = new FakePty();
			spawned.push(child);
			return child;
		},
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		cols: 80,
		rows: 24,
	});
	assert.ok("runtime" in created);
	try {
		const handle = created.runtime.launcher.launch(request(dir));
		await waitFor(() => (spawned.length === 1 ? true : undefined), "Task child spawn");

		const early = await created.runtime.reopen("sa-pty", sessionFile, { exitTimeoutMs: 10 });
		assert.ok("error" in early);
		assert.match(early.error, /still shutting down/);
		assert.equal(spawned.length, 1, "no second writer while the Task child is alive");

		spawned[0]!.exit({ exitCode: 0 });
		await waitFor(() => (created.runtime.reopenedFor("sa-pty") ? undefined : true), "child exit");

		const opened = await created.runtime.reopen("sa-pty", sessionFile, { exitTimeoutMs: 10 });
		assert.ok("reopened" in opened);
		assert.equal(spawned.length, 2);

		assert.throws(
			() => created.runtime.launcher.launch(request(dir)),
			/Close it before resuming/,
			"a resumed child must not write the session under the viewer",
		);

		await opened.reopened.close();
		const resumed = created.runtime.launcher.launch(request(dir));
		await waitFor(() => (spawned.length === 3 ? true : undefined), "resumed child spawn");
		resumed.stop();
		handle.stop();
	} finally {
		created.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a released mirror does not report the finished child as exited", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-child-alive-"));
	const spawned: FakePty[] = [];
	const created = createPtyRuntime({
		probe: () => undefined,
		createScreen: () => new FakeScreen(),
		spawnPty: () => {
			const child = new FakePty();
			spawned.push(child);
			return child;
		},
		invocation: { command: "pi", args: [] },
		stopGraceMs: 20,
		cols: 80,
		rows: 24,
	});
	assert.ok("runtime" in created);
	try {
		assert.equal(created.runtime.childAlive("sa-pty"), false, "a Task that never spawned a child");
		const handle = created.runtime.launcher.launch(request(dir));
		await waitFor(() => (spawned.length === 1 ? true : undefined), "Task child spawn");
		assert.equal(created.runtime.childAlive("sa-pty"), true);
		// Stopping asks the process to go; the mirror may be released first, so a
		// nested resume has to keep waiting on the process itself.
		handle.stop();
		assert.equal(created.runtime.childAlive("sa-pty"), true, "SIGTERM has not exited yet");
		spawned[0]!.exit({ exitCode: 0 });
		await waitFor(() => (created.runtime.childAlive("sa-pty") ? undefined : true), "child exit");
		assert.equal(created.runtime.childAlive("sa-pty"), false);
	} finally {
		created.runtime.dispose();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a finished Task without a session file cannot reopen as a real TUI", async () => {
	const created = createPtyRuntime({ probe: () => undefined, createScreen: () => new FakeScreen() });
	assert.ok("runtime" in created);
	try {
		const missing = await created.runtime.reopen("sa-pty", "/tmp/pi-attach-does-not-exist.jsonl");
		assert.ok("error" in missing);
		assert.match(missing.error, /transcript file is missing/);
	} finally {
		created.runtime.dispose();
	}
});
