import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import extension from "../index.ts";
import { listStopAction } from "../src/keys.ts";
import { TaskRegistry, type Task } from "../src/tasks.ts";

/**
 * These drive the real terminal-input handler through the focus transitions
 * around `main` and a selected Task. They do not need a terminal or a child:
 * only the registry rows the list navigates and the stop calls it would make.
 */

function task(id: string, state: Task["state"] = "running"): Task {
	return {
		id,
		agent: "explore",
		name: id,
		title: id,
		prompt: id,
		state,
		createdAt: 1_000,
		startedAt: 1_000,
		transcript: [],
	};
}

async function harness(tasks: Task[], options: { child?: boolean } = {}) {
	const events: Record<string, Function> = {};
	const bus = new Map<string, Function[]>();
	const notices: Array<{ message: string; kind?: string }> = [];
	const stops: string[] = [];
	let terminalInput: ((data: string) => { consume?: boolean } | undefined) | undefined;

	const ctx: any = {
		cwd: process.cwd(),
		model: undefined,
		sessionManager: {
			getBranch: () => [],
			getSessionFile: () => undefined,
			getSessionDir: () => "/tmp",
		},
		ui: {
			setWidget() {},
			setStatus() {},
			notify(message: string, kind?: string) {
				notices.push({ message, kind });
			},
			onTerminalInput(handler: (data: string) => { consume?: boolean } | undefined) {
				terminalInput = handler;
				return () => {
					terminalInput = undefined;
				};
			},
			getEditorText: () => "",
			setEditorText() {},
			getToolsExpanded: () => false,
			setToolsExpanded() {},
		},
	};
	const pi: any = {
		on(name: string, fn: Function) {
			events[name] = fn;
		},
		registerCommand() {},
		registerShortcut() {},
		registerTool() {},
		registerMessageRenderer() {},
		getSettings: () => ({ outputPad: 0 }),
		appendEntry() {},
		sendMessage() {},
		events: {
			on(name: string, fn: Function) {
				const listeners = bus.get(name) ?? [];
				listeners.push(fn);
				bus.set(name, listeners);
				return () => {
					bus.set(name, (bus.get(name) ?? []).filter((listener) => listener !== fn));
				};
			},
			emit(name: string, value: unknown) {
				for (const listener of [...(bus.get(name) ?? [])]) listener(value);
			},
		},
	};

	const originals = {
		active: TaskRegistry.prototype.active,
		all: TaskRegistry.prototype.all,
		rows: TaskRegistry.prototype.rows,
		get: TaskRegistry.prototype.get,
		stop: TaskRegistry.prototype.stop,
	};
	TaskRegistry.prototype.active = () => tasks;
	TaskRegistry.prototype.all = () => tasks;
	TaskRegistry.prototype.rows = () => [{ kind: "main" as const }, ...tasks.map((entry) => ({ kind: "task" as const, task: entry }))];
	TaskRegistry.prototype.get = function (id: string) {
		return tasks.find((entry) => entry.id === id);
	};
	TaskRegistry.prototype.stop = function (id: string) {
		stops.push(id);
		return true;
	};

	const configDir = mkdtempSync(join(tmpdir(), "pi-attach-list-focus-"));
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ transport: "rpc", handoff: false }));
	const previousConfig = process.env.PI_ATTACH_CONFIG;
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousChild = process.env.PI_SUBAGENT_CHILD;
	const previousTaskId = process.env.PI_ATTACH_TASK_ID;
	process.env.PI_ATTACH_CONFIG = join(configDir, "config.json");
	delete process.env.PI_SUBAGENT_DEPTH;
	delete process.env.PI_SUBAGENT_CHILD;
	if (options.child) process.env.PI_ATTACH_TASK_ID = "sa-holder";
	else delete process.env.PI_ATTACH_TASK_ID;
	extension(pi);
	await events.session_start!({}, ctx);
	assert.ok(terminalInput, "the extension registered its terminal-input handler");

	return {
		send(data: string) {
			return terminalInput!(data);
		},
		emit(name: string, value: unknown) {
			pi.events.emit(name, value);
		},
		stops,
		notices,
		async shutdown() {
			await events.session_shutdown?.();
			TaskRegistry.prototype.active = originals.active;
			TaskRegistry.prototype.all = originals.all;
			TaskRegistry.prototype.rows = originals.rows;
			TaskRegistry.prototype.get = originals.get;
			TaskRegistry.prototype.stop = originals.stop;
			if (previousConfig === undefined) delete process.env.PI_ATTACH_CONFIG;
			else process.env.PI_ATTACH_CONFIG = previousConfig;
			if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
			else process.env.PI_SUBAGENT_DEPTH = previousDepth;
			if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = previousChild;
			if (previousTaskId === undefined) delete process.env.PI_ATTACH_TASK_ID;
			else process.env.PI_ATTACH_TASK_ID = previousTaskId;
			rmSync(configDir, { recursive: true, force: true });
		},
	};
}

const down = "\x1b[B";
const up = "\x1b[A";

test("Up on main leaves the list, and x stops only the selected Task", async () => {
	const first = task("sa-first");
	const setup = await harness([first, task("sa-second")]);
	try {
		// The Parent editor starts with focus. Down enters the list on main; the
		// second Down selects the first Task.
		assert.equal(setup.send(down)?.consume, true);
		assert.equal(setup.send(down)?.consume, true);

		// Walk back up to main and press Up once more: this is the new blur.
		assert.equal(setup.send(up)?.consume, true);
		assert.equal(setup.send(up)?.consume, true);

		// The next Down re-enters on main, so the second Down reaches the first
		// Task. Without the blur, the first Down would have selected it and the
		// second would have reached the second Task instead.
		assert.equal(setup.send(down)?.consume, true);
		assert.equal(setup.send(down)?.consume, true);
		assert.equal(setup.send("x")?.consume, true);
		assert.deepEqual(setup.stops, ["sa-first"], "x is an explicit stop for the selected live Task");
		assert.deepEqual(setup.notices, []);

		// Esc still blurs from a lower row, so x on main is typing for the editor.
		assert.equal(setup.send("\x1b")?.consume, true);
		assert.equal(setup.send(down)?.consume, true);
		setup.send("x");
		assert.deepEqual(setup.stops, ["sa-first"], "x on main must not stop a Task");
	} finally {
		await setup.shutdown();
	}
});

test("x on the child already on screen is forwarded to its editor", () => {
	// The input handler's viewed key is the nested target when one is open;
	// otherwise it is the inline or reconstructed Task. listStopAction is the
	// pure decision used there, exercised here for the handler's two cases.
	assert.equal(listStopAction("sa-viewed", "sa-viewed", true), "forward");
	assert.equal(listStopAction("nested:sa-holder:sa-kid", "nested:sa-holder:sa-kid", true), "forward");
	assert.equal(listStopAction("sa-other", "sa-viewed", true), "stop");
});

test("a hidden embedded child list never consumes the keys meant for its view", async () => {
	const setup = await harness([task("sa-first")], { child: true });
	try {
		setup.emit("pi-attach:nested-control", { id: "probe-hide", action: "embedded-list", visible: false });
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(setup.send(down), undefined, "Down is left for the view drawn by the Parent");

		setup.emit("pi-attach:nested-control", { id: "probe-show", action: "embedded-list", visible: true });
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(setup.send(down)?.consume, true, "the visible list takes Down again");
	} finally {
		await setup.shutdown();
	}
});
