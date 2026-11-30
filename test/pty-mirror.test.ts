import assert from "node:assert/strict";
import { test } from "node:test";

import { PtyMirror, createXtermMirror, type MirrorScreen } from "../src/pty-mirror.ts";

class FakeScreen implements MirrorScreen {
	writes: string[] = [];
	resizes: Array<[number, number]> = [];
	content = "";
	auto = true;
	private callbacks: Array<() => void> = [];

	write(data: string, callback?: () => void): void {
		this.writes.push(data);
		this.content += data;
		if (this.auto) callback?.();
		else if (callback) this.callbacks.push(callback);
	}

	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}

	serialize(): string {
		return this.content;
	}

	parseAll(): void {
		for (const callback of this.callbacks.splice(0)) callback();
	}
}

function mirror(screen = new FakeScreen()) {
	return { screen, mirror: new PtyMirror({ cols: 80, rows: 24, screen }) };
}

test("a mirror refuses another mirror as its screen", () => {
	const inner = new PtyMirror({ cols: 80, rows: 24, screen: new FakeScreen() });
	assert.throws(
		() => new PtyMirror({ cols: 80, rows: 24, screen: inner }),
		/cannot wrap another PtyMirror/,
	);
});

test("replays the child's terminal modes without re-entering the alt screen", () => {
	const { mirror: m } = mirror();
	m.write("\x1b[?1049h");
	m.write("\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[?1004h");
	m.write("\x1b[?7l\x1b[?25l\x1b[?1h\x1b[?66h");
	m.write("\x1b[>7u");
	m.write("\x1b[>4;2m");

	const replay = m.replaySequence();
	assert.equal(replay.includes("\x1b[?1049"), false);
	assert.ok(replay.includes("\x1b[?2004h"));
	assert.ok(replay.includes("\x1b[?1000h"));
	assert.ok(replay.includes("\x1b[?1006h"));
	assert.ok(replay.includes("\x1b[?1004h"));
	assert.ok(replay.includes("\x1b[?7l"));
	assert.ok(replay.includes("\x1b[?25l"));
	assert.ok(replay.includes("\x1b[?1h"));
	assert.ok(replay.includes("\x1b[?66h"));
	assert.ok(replay.includes("\x1b[>7u"));
	assert.ok(replay.includes("\x1b[>4;2m"));
	assert.equal(m.state().alternateScreen, true);
});

test("Kitty flag stack and mode resets are tracked", () => {
	const { mirror: m } = mirror();
	m.write("\x1b[>7u");
	assert.equal(m.state().kittyFlags, "7");
	m.write("\x1b[>1u");
	assert.equal(m.state().kittyFlags, "1");
	m.write("\x1b[<u");
	assert.equal(m.state().kittyFlags, "7");
	m.write("\x1b[<u");
	assert.equal(m.state().kittyFlags, null);
	assert.ok(!m.replaySequence().includes("\x1b[>7u"));

	m.write("\x1b[?2004h\x1b[?25l");
	m.write("\x1bc");
	const state = m.state();
	assert.deepEqual(state.modes, []);
	assert.equal(state.cursorVisible, true);
	assert.equal(state.alternateScreen, false);
});

test("mode sequences split across chunks are applied once", () => {
	const { mirror: m } = mirror();
	m.write("\x1b[>7");
	assert.equal(m.state().kittyFlags, null);
	m.write("u");
	assert.equal(m.state().kittyFlags, "7");
	m.write("\x1b[?2004");
	m.write("h");
	assert.ok(m.replaySequence().includes("\x1b[?2004h"));
});

test("queries are captured only while detached, deduplicated and replayed", () => {
	const { mirror: m } = mirror();
	m.setDetached(true);
	m.write("text\x1b[c\x1b[6n\x1b[?u");
	m.write("\x1b]11;?\x07");
	m.write("\x1b[c"); // duplicate
	const pending = m.pendingQueries();
	assert.deepEqual(pending, ["\x1b[c", "\x1b[6n", "\x1b[?u", "\x1b]11;?\x07"]);
	assert.equal(m.takePendingQueries(), pending.join(""));
	assert.deepEqual(m.pendingQueries(), []);

	m.setDetached(false);
	m.write("\x1b[c");
	assert.deepEqual(m.pendingQueries(), []);
});

test("taking a subset of queries leaves the rest for a handoff", () => {
	const { mirror: m } = mirror();
	m.setDetached(true);
	m.write("\x1b[c\x1b]11;?\x07\x1b[?u");
	const taken = m.takePendingQueries((query) => query !== "\x1b]11;?\x07");
	assert.equal(taken, "\x1b[c\x1b[?u");
	assert.deepEqual(m.pendingQueries(), ["\x1b]11;?\x07"]);
	assert.equal(m.takePendingQueries(), "\x1b]11;?\x07");
});

test("queries split across chunks are still remembered", () => {
	const { mirror: m } = mirror();
	m.setDetached(true);
	m.write("\x1b[");
	m.write("?u");
	m.write("\x1b]10;");
	m.write("?\x07");
	assert.deepEqual(m.pendingQueries(), ["\x1b[?u", "\x1b]10;?\x07"]);
});

test("pending queries are capped, dropping the oldest", () => {
	const screen = new FakeScreen();
	const m = new PtyMirror({ cols: 80, rows: 24, screen, maxPendingQueries: 3 });
	m.setDetached(true);
	for (let index = 0; index < 5; index += 1) m.write(`\x1b]4;${index};?\x07`);
	assert.deepEqual(m.pendingQueries(), ["\x1b]4;2;?\x07", "\x1b]4;3;?\x07", "\x1b]4;4;?\x07"]);
	m.clearPendingQueries();
	assert.deepEqual(m.pendingQueries(), []);
});

test("compositing support follows the injected screen, not just the API", () => {
	const { mirror: plain } = mirror();
	assert.equal(plain.supportsFrame(), false);
	assert.equal(plain.frame(), undefined);
});

test("resize reaches the screen and ignores no-op or invalid dimensions", () => {
	const { screen, mirror: m } = mirror();
	m.resize(100, 30);
	assert.deepEqual(screen.resizes, [[100, 30]]);
	assert.deepEqual(m.size, { cols: 100, rows: 30 });
	m.resize(100, 30);
	assert.deepEqual(screen.resizes, [[100, 30]]);
	m.resize(0, Number.NaN);
	assert.deepEqual(screen.resizes, [[100, 30], [1, 1]]);
	assert.deepEqual(m.size, { cols: 1, rows: 1 });
});

test("whenIdle waits for every queued parse and resolves on timeout", async () => {
	const screen = new FakeScreen();
	screen.auto = false;
	const m = new PtyMirror({ cols: 80, rows: 24, screen });
	m.write("one");
	m.write("two");
	assert.equal(m.pendingWrites, 2);

	let settled = false;
	const waiting = m.whenIdle(100).then(() => {
		settled = true;
	});
	await Promise.resolve();
	assert.equal(settled, false);
	screen.parseAll();
	await waiting;
	assert.equal(settled, true);
	assert.equal(m.pendingWrites, 0);

	screen.auto = false;
	m.write("three");
	await m.whenIdle(5);
	assert.equal(m.pendingWrites, 1);
	screen.parseAll();
});

test("serialize returns the active screen and byte count is tracked", () => {
	const { screen, mirror: m } = mirror();
	m.write("hello");
	assert.equal(m.serialize(), screen.content);
	assert.equal(m.state().bytes, 5);
});

test("the xterm adapter serializes the active alt screen without re-entering it", async (t) => {
	let m: PtyMirror;
	try {
		m = createXtermMirror({ cols: 40, rows: 6 });
	} catch (error) {
		t.skip(`@xterm/headless not installed: ${String(error)}`);
		return;
	}
	try {
		m.setDetached(true);
		m.write("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[H\x1b[2Jhello\x1b[3;5Hworld\x1b[?u");
		await m.whenIdle(1000);
		const screen = m.serialize();
		assert.ok(screen.includes("hello"));
		assert.ok(screen.includes("world"));
		assert.equal(screen.includes("\x1b[?1049h"), false);
		assert.deepEqual(m.pendingQueries(), ["\x1b[?u"]);
		assert.ok(m.replaySequence().includes("\x1b[?2004h"));
		assert.ok(m.replaySequence().includes("\x1b[?25l"));
	} finally {
		m.dispose();
	}
});

test("the xterm adapter frames the viewport with styles and a cursor", async (t) => {
	let m: PtyMirror;
	try {
		m = createXtermMirror({ cols: 20, rows: 6, scrollback: 4 });
	} catch (error) {
		t.skip(`@xterm/headless not installed: ${String(error)}`);
		return;
	}
	try {
		m.write("hello\x1b[2;3Hworld\x1b[31m!\x1b[0m");
		await m.whenIdle(1000);
		const frame = m.frame("CURSOR");
		assert.ok(frame);
		assert.equal(frame.lines.length, 6);
		assert.ok(frame.lines[0]!.includes("hello"));
		assert.ok(frame.lines[1]!.includes("world"));
		assert.ok(frame.lines[1]!.includes("\x1b[0;31m"), "cell styles are re-emitted as SGR");
		assert.ok(frame.lines[1]!.includes("CURSOR"), "the cursor marker is placed at the child cursor");
		assert.deepEqual(frame.cursor, { x: 8, y: 1 });
		assert.equal(frame.alternate, false);

		for (let line = 0; line < 12; line += 1) m.write(`\r\nline ${line}`);
		await m.whenIdle(1000);
		const bottom = m.frame();
		assert.ok(bottom && bottom.baseY > 0, "scrollback rows are tracked");
		m.scrollLines(-2);
		const scrolled = m.frame();
		assert.ok(scrolled && scrolled.viewportY < bottom!.viewportY);
		m.scrollToBottom();
		assert.equal(m.frame()?.viewportY, m.frame()?.baseY);
	} finally {
		m.dispose();
	}
});
