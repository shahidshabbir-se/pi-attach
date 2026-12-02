import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import {
	ENTER_ALT_SCREEN,
	PtyAttachView,
	PtySession,
	childEnvironment,
	piPtyArgs,
	terminalRestoreSequence,
	type AttachStdinLike,
	type AttachStdoutLike,
	type AttachTuiLike,
	type PtyExit,
	type PtyProcessLike,
	type PtySessionLike,
	type PtySpawnOptions,
	type PtySpawner,
	type TuiTerminalLike,
} from "../src/pty-attach.ts";
import type { MirrorScreen, TerminalSize } from "../src/pty-mirror.ts";

class FakeScreen implements MirrorScreen {
	content = "";
	write(data: string, callback?: () => void): void {
		this.content += data;
		callback?.();
	}
	resize(): void {}
	serialize(): string {
		return this.content;
	}
}

class FakeSession implements PtySessionLike {
	alive = true;
	size: TerminalSize = { cols: 80, rows: 24 };
	attached = false;
	writes: string[] = [];
	resizes: Array<[number, number]> = [];
	screen = "SCREEN";
	replay = "REPLAY";
	queries = "QUERY";
	private dataListeners = new Set<(data: string) => void>();
	private exitListeners = new Set<(event: PtyExit) => void>();

	dataListenerCount(): number {
		return this.dataListeners.size;
	}

	exitListenerCount(): number {
		return this.exitListeners.size;
	}

	write(data: string): void {
		this.writes.push(data);
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
		this.size = { cols, rows };
	}
	setAttached(attached: boolean): void {
		this.attached = attached;
	}
	onData(listener: (data: string) => void): () => void {
		this.dataListeners.add(listener);
		return () => this.dataListeners.delete(listener);
	}
	onExit(listener: (event: PtyExit) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}
	serializedScreen(): string {
		return this.screen;
	}
	replaySequence(): string {
		return this.replay;
	}
	takePendingQueries(): string {
		const queries = this.queries;
		this.queries = "";
		return queries;
	}
	whenMirrorIdle(): Promise<void> {
		return Promise.resolve();
	}
	emitData(data: string): void {
		for (const listener of this.dataListeners) listener(data);
	}
	exit(event: PtyExit = { exitCode: 0 }): void {
		this.alive = false;
		for (const listener of this.exitListeners) listener(event);
	}
}

class FakeTerminal implements TuiTerminalLike {
	calls: string[] = [];
	write(data: string): void {
		this.calls.push(`write:${data}`);
	}
	setTitle(title: string): void {
		this.calls.push(`title:${title}`);
	}
	setProgress(active: boolean): void {
		this.calls.push(`progress:${active}`);
	}
	setProgramStatus(status: unknown): void {
		this.calls.push(`status:${String(status)}`);
	}
	moveBy(lines: number): void {
		this.calls.push(`move:${lines}`);
	}
	hideCursor(): void {
		this.calls.push("hide");
	}
	showCursor(): void {
		this.calls.push("show");
	}
	clearLine(): void {
		this.calls.push("line");
	}
	clearFromCursor(): void {
		this.calls.push("from");
	}
	clearScreen(): void {
		this.calls.push("screen");
	}
}

class FakeTui implements AttachTuiLike {
	terminal = new FakeTerminal();
	stops: Array<{ preserveScreen?: boolean } | undefined> = [];
	starts = 0;
	renders: boolean[] = [];
	failStop = false;

	stop(options?: { preserveScreen?: boolean }): void {
		if (this.failStop) throw new Error("stop failed");
		this.stops.push(options);
	}
	start(): void {
		this.starts += 1;
	}
	requestRender(force?: boolean): void {
		this.renders.push(force ?? false);
	}
}

class FakeStdin extends EventEmitter implements AttachStdinLike {
	rawModes: boolean[] = [];
	resumes = 0;
	pauses = 0;
	encoding: string | undefined;

	setRawMode(mode: boolean): void {
		this.rawModes.push(mode);
	}
	resume(): void {
		this.resumes += 1;
	}
	pause(): void {
		this.pauses += 1;
	}
	setEncoding(encoding: string): void {
		this.encoding = encoding;
	}
	send(data: string): void {
		this.emit("data", data);
	}
}

class FakeStdout extends EventEmitter implements AttachStdoutLike {
	chunks: string[] = [];
	columns = 80;
	rows = 24;
	write(data: string): void {
		this.chunks.push(data);
	}
	text(): string {
		return this.chunks.join("");
	}
}

function setup(overrides: { stdout?: FakeStdout } = {}) {
	const session = new FakeSession();
	const tui = new FakeTui();
	const stdin = new FakeStdin();
	const stdout = overrides.stdout ?? new FakeStdout();
	const reasons: string[] = [];
	const view = new PtyAttachView({
		session,
		tui,
		stdin,
		stdout,
		installExitGuard: false,
		escapeFlushMs: 5,
		resizeRepaintMs: 10_000,
		onDetach: (reason) => reasons.push(reason),
	});
	return { session, tui, stdin, stdout, reasons, view };
}

test("attach suspends the parent, paints the mirror, gates host writes and restores", async () => {
	const f = setup();
	await f.view.attach();

	assert.deepEqual(f.tui.stops, [{ preserveScreen: true }]);
	assert.equal(f.tui.starts, 0);
	assert.equal(f.session.attached, true);
	assert.equal(f.view.attached, true);
	assert.deepEqual(f.stdin.rawModes, [true]);
	assert.equal(f.stdin.resumes, 1);
	assert.equal(f.stdin.encoding, "utf8");
	assert.deepEqual(f.session.resizes, [[80, 24]]);
	assert.ok(f.stdout.text().startsWith(ENTER_ALT_SCREEN));
	assert.ok(f.stdout.text().includes("SCREEN"));
	assert.ok(f.stdout.text().includes("REPLAY"));
	assert.ok(f.stdout.text().includes("QUERY"));

	f.session.emitData("live");
	assert.ok(f.stdout.text().endsWith("live"));

	const terminal = f.tui.terminal;
	terminal.write("parent");
	terminal.setTitle("parent");
	terminal.setProgress(true);
	assert.deepEqual(terminal.calls, []);

	f.view.detach("key");
	assert.deepEqual(f.reasons, ["key"]);
	assert.equal(f.view.attached, false);
	assert.equal(f.session.attached, false);
	assert.equal(f.tui.starts, 1);
	assert.deepEqual(f.tui.renders, [true]);
	assert.deepEqual(f.stdin.rawModes, [true, false]);
	assert.equal(f.stdin.pauses, 1);
	assert.ok(f.stdout.text().includes(terminalRestoreSequence({ leaveAltScreen: true })));

	terminal.setTitle("after");
	assert.deepEqual(terminal.calls, ["title:after"]);

	f.session.emitData("ignored");
	assert.equal(f.stdout.text().includes("ignored"), false);
});

test("detaching releases the session subscriptions instead of leaking the view", async () => {
	const f = setup();
	assert.equal(f.session.dataListenerCount(), 1);
	assert.equal(f.session.exitListenerCount(), 1);
	await f.view.attach();
	f.view.detach("key");
	assert.equal(f.session.dataListenerCount(), 0);
	assert.equal(f.session.exitListenerCount(), 0);

	// The same view can be attached again: a reattach starts a new interval.
	await f.view.attach();
	assert.equal(f.session.dataListenerCount(), 1);
	assert.equal(f.session.exitListenerCount(), 1);
	f.view.detach("key");
	assert.equal(f.session.dataListenerCount(), 0);
});

test("legacy Ctrl-] detaches and drops the rest of the chunk", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("abc\x1ddef");
	assert.deepEqual(f.session.writes, ["abc"]);
	assert.equal(f.view.attached, false);
	assert.deepEqual(f.reasons, ["key"]);
});

test("Kitty Ctrl-] detaches but its release event does not", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1b[93;5:3u");
	assert.deepEqual(f.session.writes, ["\x1b[93;5:3u"]);
	assert.equal(f.view.attached, true);
	f.stdin.send("\x1b[93;5u");
	assert.deepEqual(f.session.writes, ["\x1b[93;5:3u"]);
	assert.equal(f.view.attached, false);
});

test("a detach key before a paste marker still detaches", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1d\x1b[200~");
	assert.equal(f.view.attached, false);
});

test("modifyOtherKeys Ctrl-] also detaches", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1b[27;5;93~");
	assert.deepEqual(f.session.writes, []);
	assert.equal(f.view.attached, false);
});

test("paste content is forwarded untouched, including a detach byte", async () => {
	const f = setup();
	await f.view.attach();
	const paste = "\x1b[200~hello\x1dworld\x1b[201~";
	f.stdin.send(paste);
	assert.deepEqual(f.session.writes, [paste]);
	assert.equal(f.view.attached, true);

	f.stdin.send("\x1d");
	assert.equal(f.view.attached, false);
});

test("a paste whose end marker is split across chunks stays safe", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1b[200~abc\x1b[20");
	assert.deepEqual(f.session.writes, ["\x1b[200~abc"]);
	assert.equal(f.view.attached, true);
	f.stdin.send("1~");
	assert.equal(f.session.writes.join(""), "\x1b[200~abc\x1b[201~");
	assert.equal(f.view.attached, true);
	f.stdin.send("\x1d");
	assert.equal(f.view.attached, false);
});

test("a very large paste is forwarded in one piece and never detaches", async () => {
	const f = setup();
	await f.view.attach();
	const body = "x".repeat(200_000);
	const paste = `\x1b[200~${body}\x1b[201~`;
	f.stdin.send(paste);
	assert.equal(f.session.writes.join(""), paste);
	assert.equal(f.view.attached, true);
});

test("a Kitty detach sequence split across chunks still detaches", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1b[93;5");
	assert.deepEqual(f.session.writes, []);
	assert.equal(f.view.attached, true);
	f.stdin.send("u");
	assert.deepEqual(f.session.writes, []);
	assert.equal(f.view.attached, false);
});

test("a held lone Escape can be flushed without detaching", async () => {
	const f = setup();
	await f.view.attach();
	f.stdin.send("\x1b");
	assert.deepEqual(f.session.writes, []);
	f.view.flushInputCarry();
	assert.deepEqual(f.session.writes, ["\x1b"]);
	assert.equal(f.view.attached, true);
});

test("resize reaches the session and repaints from the mirror", async () => {
	const f = setup();
	await f.view.attach();
	const before = f.stdout.chunks.length;
	f.stdout.columns = 100;
	f.stdout.rows = 30;
	f.view.handleResize();
	assert.deepEqual(f.session.resizes.at(-1), [100, 30]);
	f.view.flushResizeRepaint();
	assert.ok(f.stdout.chunks.length > before);
	assert.ok(f.stdout.chunks.at(-1)!.includes("SCREEN"));

	f.view.handleResize(120, 40);
	assert.deepEqual(f.session.resizes.at(-1), [120, 40]);
	f.view.handleResize(120, 40);
	assert.equal(f.session.resizes.filter(([cols, rows]) => cols === 120 && rows === 40).length, 1);
	f.view.detach("key");
});

test("child exit detaches and returns the terminal to the parent", async () => {
	const f = setup();
	await f.view.attach();
	f.session.exit({ exitCode: 0 });
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(f.view.attached, false);
	assert.deepEqual(f.reasons, ["exit"]);
	assert.equal(f.tui.starts, 1);
	assert.equal(f.session.attached, false);
});

test("a failed TUI suspend leaves the terminal alone", async () => {
	const f = setup();
	f.tui.failStop = true;
	await assert.rejects(f.view.attach(), /stop failed/);
	assert.equal(f.view.attached, false);
	assert.equal(f.session.attached, false);
	assert.equal(f.tui.starts, 0);
	assert.deepEqual(f.stdin.rawModes, []);
	assert.equal(f.stdout.text(), "");
});

test("attaching to a dead child throws before touching the TUI", async () => {
	const f = setup();
	f.session.alive = false;
	await assert.rejects(f.view.attach(), /not running/);
	assert.equal(f.tui.stops.length, 0);
});

class FakePty implements PtyProcessLike {
	pid = 1234;
	writes: string[] = [];
	resizes: Array<[number, number]> = [];
	kills: string[] = [];
	private dataListeners = new Set<(data: string) => void>();
	private exitListeners = new Set<(event: PtyExit) => void>();

	onData(listener: (data: string) => void): void {
		this.dataListeners.add(listener);
	}
	onExit(listener: (event: PtyExit) => void): void {
		this.exitListeners.add(listener);
	}
	write(data: string): void {
		this.writes.push(data);
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}
	kill(signal?: string): void {
		this.kills.push(signal ?? "SIGTERM");
	}
	emitData(data: string): void {
		for (const listener of this.dataListeners) listener(data);
	}
	exit(event: PtyExit): void {
		for (const listener of this.exitListeners) listener(event);
	}
}

test("PtySession spawns with a clean environment and mirrors child output", () => {
	let spawned: { file: string; args: string[]; options: PtySpawnOptions } | undefined;
	const child = new FakePty();
	const spawn: PtySpawner = (file, args, options) => {
		spawned = { file, args, options };
		return child;
	};
	const screen = new FakeScreen();
	const session = new PtySession({
		spawn,
		file: "pi",
		args: ["--session", "/tmp/s.jsonl"],
		cwd: "/tmp/work",
		env: { PI_SESSION_ID: "parent", PI_MODEL: "x", KEEP: "yes" },
		cols: 90,
		rows: 25,
		screen,
	});
	const data: string[] = [];
	session.onData((chunk) => data.push(chunk));
	session.start();

	assert.equal(spawned!.file, "pi");
	assert.deepEqual(spawned!.args, ["--session", "/tmp/s.jsonl"]);
	assert.equal(spawned!.options.name, "xterm-256color");
	assert.equal(spawned!.options.cwd, "/tmp/work");
	assert.equal(spawned!.options.cols, 90);
	assert.equal(spawned!.options.rows, 25);
	assert.equal(spawned!.options.env.PI_SESSION_ID, undefined);
	assert.equal(spawned!.options.env.PI_MODEL, undefined);
	assert.equal(spawned!.options.env.KEEP, "yes");
	assert.equal(session.alive, true);
	assert.equal(session.attached, false);

	child.emitData("\x1b[?2004hhello\x1b[c");
	assert.deepEqual(data, ["\x1b[?2004hhello\x1b[c"]);
	assert.equal(screen.content, "\x1b[?2004hhello\x1b[c");
	assert.deepEqual(session.mirror.pendingQueries(), ["\x1b[c"]);
	assert.ok(session.replaySequence().includes("\x1b[?2004h"));
	assert.equal(session.takePendingQueries(), "\x1b[c");

	session.setAttached(true);
	child.emitData("\x1b[c");
	assert.deepEqual(session.mirror.pendingQueries(), []);
	session.write("keys");
	assert.deepEqual(child.writes, ["keys"]);
	session.resize(100, 30);
	assert.deepEqual(child.resizes, [[100, 30]]);
	assert.deepEqual(session.size, { cols: 100, rows: 30 });

	const exits: PtyExit[] = [];
	session.onExit((event) => exits.push(event));
	child.exit({ exitCode: 0 });
	assert.equal(session.alive, false);
	assert.deepEqual(exits, [{ exitCode: 0 }]);
	session.kill();
	session.dispose();
	assert.deepEqual(child.kills, []);
});

test("PtySession can adopt a PTY launched elsewhere", () => {
	const child = new FakePty();
	const screen = new FakeScreen();
	const session = PtySession.adopt({ process: child, cols: 70, rows: 20, screen });
	assert.equal(session.pid, child.pid);
	assert.equal(session.alive, true);
	child.emitData("hello\x1b[c");
	assert.equal(screen.content, "hello\x1b[c");
	assert.deepEqual(session.mirror.pendingQueries(), ["\x1b[c"]);
	session.write("keys");
	assert.deepEqual(child.writes, ["keys"]);
	session.kill("SIGHUP");
	assert.deepEqual(child.kills, ["SIGHUP"]);
});

test("childEnvironment strips parent session and Herdr pane ownership but preserves other environment", () => {
	const env = childEnvironment({
		PI_SESSION_ID: "a",
		PI_SESSION_FILE: "b",
		PI_PROVIDER: "c",
		PI_MODEL: "d",
		PI_REASONING_LEVEL: "high",
		OSC7577_TOKEN: "e",
		HERDR_ENV: "1",
		HERDR_PANE_ID: "parent-pane",
		HERDR_WORKSPACE_ID: "parent-workspace",
		HERDR_TAB_ID: "parent-tab",
		HERDR_SOCKET_PATH: "/tmp/herdr.sock",
		PI_CODING_AGENT: "true",
		PATH: "/bin",
	});
	assert.deepEqual(env, { HERDR_SOCKET_PATH: "/tmp/herdr.sock", PI_CODING_AGENT: "true", PATH: "/bin" });
});

test("piPtyArgs pins fullscreen and adds a session without duplicating flags", () => {
	assert.deepEqual(piPtyArgs(), ["--tui-mode", "fullscreen"]);
	assert.deepEqual(piPtyArgs({ sessionFile: "/tmp/s.jsonl" }), [
		"--session",
		"/tmp/s.jsonl",
		"--tui-mode",
		"fullscreen",
	]);
	assert.deepEqual(piPtyArgs({ args: ["--tui-mode", "regular"] }), ["--tui-mode", "regular"]);
	assert.deepEqual(piPtyArgs({ args: ["--session", "/tmp/a"], sessionFile: "/tmp/b" }), [
		"--session",
		"/tmp/a",
		"--tui-mode",
		"fullscreen",
	]);
});

test("terminalRestoreSequence pops keyboard modes before leaving the alt screen", () => {
	const restore = terminalRestoreSequence({ leaveAltScreen: true });
	assert.ok(restore.indexOf("\x1b[<u") < restore.indexOf("\x1b[?1049l"));
	assert.ok(restore.includes("\x1b[>4;0m"));
	assert.ok(restore.includes("\x1b[?2004l"));
	assert.ok(restore.includes("\x1b[?1000l"));
	assert.ok(restore.includes("\x1b[?25h"));
	assert.equal(terminalRestoreSequence().includes("\x1b[?1049l"), false);
});
