import test from "node:test";
import assert from "node:assert/strict";
import extension from "../index.ts";
import { TaskRegistry } from "../src/tasks.ts";

test("/agents picker receives navigation keys while a task is live", async () => {
	const active = TaskRegistry.prototype.active;
	const live = { id: "live", agent: "explore", title: "Live task", name: "Live task", prompt: "test", state: "running", createdAt: Date.now(), transcript: [] } as any;
	TaskRegistry.prototype.active = () => [live];
	const events: Record<string, Function> = {};
	const commands: Record<string, any> = {};
	let input: (data: string) => any = () => {};
	let closePicker!: (value: undefined) => void;
	const ctx: any = {
		cwd: process.cwd(),
		sessionManager: { getBranch: () => [], getSessionFile: () => undefined, getSessionDir: () => "/tmp" },
		ui: {
			setWidget() {}, notify() {}, getEditorText: () => "",
			onTerminalInput(fn: typeof input) { input = fn; return () => {}; },
			select: () => new Promise<undefined>((resolve) => { closePicker = resolve; }),
		},
	};
	const pi: any = {
		on(name: string, fn: Function) { events[name] = fn; },
		registerCommand(name: string, command: any) { commands[name] = command; },
		registerShortcut() {}, registerTool() {}, registerMessageRenderer() {},
		getSettings: () => ({}),
	};
	const depth = process.env.PI_SUBAGENT_DEPTH;
	const child = process.env.PI_SUBAGENT_CHILD;
	try {
		delete process.env.PI_SUBAGENT_DEPTH;
		delete process.env.PI_SUBAGENT_CHILD;
		extension(pi);
		await events.session_start!({}, ctx);
		const picker = commands.agents.handler("", ctx);
		for (const key of ["\x1b[B", "\x1b[A", "\r", "\x1b"]) {
			assert.equal(input(key), undefined, `picker key ${JSON.stringify(key)} was consumed`);
		}
		closePicker(undefined);
		await picker;
		assert.deepEqual(input("\x1b[B"), { consume: true }, "Agent List navigation should resume after closing the picker");
	} finally {
		await events.session_shutdown?.();
		TaskRegistry.prototype.active = active;
		if (depth === undefined) delete process.env.PI_SUBAGENT_DEPTH; else process.env.PI_SUBAGENT_DEPTH = depth;
		if (child === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = child;
	}
});
