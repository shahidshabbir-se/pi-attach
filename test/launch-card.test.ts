import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import extension from "../index.ts";
import { TaskRegistry, type Task } from "../src/tasks.ts";

const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text, bold: (text: string) => text };
const click = { type: "click", button: "left", x: 1, y: 1, screenX: 1, screenY: 1, width: 80, height: 3, shift: false, alt: false, ctrl: false };

function liveTask(): Task {
	return {
		id: "sa-live",
		agent: "explore",
		name: "Inspect the launch card",
		title: "Inspect the launch card",
		prompt: "Inspect the launch card",
		state: "running",
		createdAt: 1_000,
		startedAt: 1_000,
		transcript: [],
	};
}

async function harness() {
	const events: Record<string, Function> = {};
	const tools: Record<string, any> = {};
	const notices: Array<{ message: string; kind?: string }> = [];
	const ctx: any = {
		cwd: process.cwd(),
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
			onTerminalInput() {
				return () => {};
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
		registerTool(definition: any) {
			tools[definition.name] = definition;
		},
		registerMessageRenderer() {},
		getSettings: () => ({ outputPad: 0 }),
		appendEntry() {},
		sendMessage() {},
	};

	const configDir = mkdtempSync(join(tmpdir(), "pi-attach-launch-"));
	writeFileSync(join(configDir, "config.json"), JSON.stringify({ transport: "rpc", handoff: false }));
	const previousConfig = process.env.PI_ATTACH_CONFIG;
	const previousDepth = process.env.PI_SUBAGENT_DEPTH;
	const previousChild = process.env.PI_SUBAGENT_CHILD;
	process.env.PI_ATTACH_CONFIG = join(configDir, "config.json");
	delete process.env.PI_SUBAGENT_DEPTH;
	delete process.env.PI_SUBAGENT_CHILD;
	extension(pi);
	await events.session_start!({}, ctx);

	return {
		events,
		tools,
		ctx,
		notices,
		async shutdown() {
			await events.session_shutdown?.();
			if (previousConfig === undefined) delete process.env.PI_ATTACH_CONFIG;
			else process.env.PI_ATTACH_CONFIG = previousConfig;
			if (previousDepth === undefined) delete process.env.PI_SUBAGENT_DEPTH;
			else process.env.PI_SUBAGENT_DEPTH = previousDepth;
			if (previousChild === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = previousChild;
			rmSync(configDir, { recursive: true, force: true });
		},
	};
}

function card(definition: any, state: string) {
	return definition.renderResult(
		{
			content: [],
			details: {
				handle: state === "done" ? "sa-done" : "sa-live",
				agent: "explore",
				name: "Inspect the launch card",
				title: "Inspect the launch card",
				prompt: "Inspect the launch card",
				state,
			},
		},
		{ expanded: false },
		theme,
	);
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("task resume continues a local handle and rejects mixed launch options", async () => {
	const originalResume = TaskRegistry.prototype.resume;
	const calls: Array<[string, string]> = [];
	TaskRegistry.prototype.resume = function (id, prompt) {
		calls.push([id, prompt]);
		return { ok: true, task: { ...liveTask(), id, prompt } };
	};
	const setup = await harness();
	try {
		const execute = (params: object) => setup.tools.task.execute("call", params, undefined, undefined, setup.ctx);
		assert.equal((await execute({ resume: "sa-live", agent: "explore", prompt: "Continue" })).isError, true);
		assert.equal((await execute({ prompt: "No target" })).isError, true);
		assert.deepEqual(calls, []);
		const result = await execute({ resume: "sa-live", prompt: "Continue" });
		assert.deepEqual(calls, [["sa-live", "Continue"]]);
		assert.equal(result.details.handle, "sa-live");
		assert.match(result.content[0].text, /Resumed explore/);
		assert.match(result.content[0].text, /end your turn and let the completion notification restart it/);
	} finally {
		await setup.shutdown();
		TaskRegistry.prototype.resume = originalResume;
	}
});

test("clicking a live launch card attaches instead of expanding the result", async () => {
	const originalGet = TaskRegistry.prototype.get;
	const task = liveTask();
	TaskRegistry.prototype.get = function (id: string) {
		return id === task.id ? task : undefined;
	};
	const setup = await harness();
	try {
		const component = card(setup.tools.task, "running");
		assert.equal(component.handleMouse({ ...click, type: "wheel", button: "none" }), undefined);
		assert.equal(component.handleMouse({ ...click, button: "right" }), undefined);
		assert.deepEqual(setup.notices, []);

		assert.equal(component.handleMouse(click)?.handled, true);
		await tick();
		assert.ok(
			setup.notices.some((notice) => notice.message.includes("Subagent view unavailable")),
			"the live card starts the Attach flow",
		);
	} finally {
		await setup.shutdown();
		TaskRegistry.prototype.get = originalGet;
	}
});

test("a finished or forgotten launch card leaves clicks to Pi's result region", async () => {
	const originalGet = TaskRegistry.prototype.get;
	TaskRegistry.prototype.get = function () {
		return undefined;
	};
	const setup = await harness();
	try {
		const finished = card(setup.tools.task, "done");
		assert.equal(finished.handleMouse(click), undefined);
		await tick();

		const stale = card(setup.tools.task, "running");
		assert.equal(stale.handleMouse(click), undefined, "a card that says running still needs a live Task");
		await tick();
		assert.deepEqual(setup.notices, []);
	} finally {
		await setup.shutdown();
		TaskRegistry.prototype.get = originalGet;
	}
});

test("a launch card cannot attach after the Parent session has gone", async () => {
	const originalGet = TaskRegistry.prototype.get;
	const task = liveTask();
	TaskRegistry.prototype.get = function (id: string) {
		return id === task.id ? task : undefined;
	};
	const setup = await harness();
	const component = card(setup.tools.task, "running");
	try {
		await setup.shutdown();
		assert.equal(component.handleMouse(click), undefined);
		assert.deepEqual(setup.notices, []);
	} finally {
		TaskRegistry.prototype.get = originalGet;
	}
});

test("the registered task tool carries the delegation triggers and direct-lookup guard", async () => {
	const setup = await harness();
	try {
		const definition = setup.tools.task;
		assert.match(definition.description, /before broad codebase exploration/i);
		assert.match(definition.description, /find every caller of X/);
		assert.match(definition.description, /single known path, one symbol lookup/i);
		assert.match(definition.promptSnippet, /broad exploration/i);
		assert.ok(
			definition.promptGuidelines.some((guideline: string) => /before your first search or file read/i.test(guideline)),
		);
		assert.ok(
			definition.promptGuidelines.some((guideline: string) => /If the user asks you to do it yourself/i.test(guideline)),
		);
	} finally {
		await setup.shutdown();
	}
});
