import assert from "node:assert/strict";
import { test } from "node:test";

import { AttachSwitch, focusedChildEscapeAction, isCompositeEscape, isFinishedTaskState, shouldCloseInlineView } from "../src/attach-switch.ts";

interface OpenView {
	taskId: string;
	resolve(): void;
	reject(error: unknown): void;
	finished: boolean;
}

function harness() {
	let inline: string | undefined;
	const closed: string[] = [];
	const opened: string[] = [];
	const live = new Set<string>();
	const views: OpenView[] = [];
	const events: string[] = [];

	const host = {
		inlineTaskId: () => inline,
		closeInline: () => {
			events.push(`close:${inline ?? "pending"}`);
			if (inline === undefined) return;
			closed.push(inline);
			const view = views.find((entry) => entry.taskId === inline && !entry.finished);
			inline = undefined;
			view?.resolve();
		},
	};
	const switcher = new AttachSwitch(host);

	const open = (taskId: string, hold = true): Promise<void> => {
		return switcher.request(taskId, async () => {
			inline = taskId;
			opened.push(taskId);
			live.add(taskId);
			events.push(`open:${taskId}`);
			if (!hold) {
				inline = undefined;
				live.delete(taskId);
				return;
			}
			await new Promise<void>((resolve, reject) => {
				const view: OpenView = {
					taskId,
					finished: false,
					resolve: () => {
						view.finished = true;
						resolve();
					},
					reject: (error) => {
						view.finished = true;
						reject(error);
					},
				};
				views.push(view);
			});
		});
	};

	return { switcher, host, open, inline: () => inline, opened, closed, live, views, events };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("Esc leaves the inline child view, but only while it owns input", () => {
	assert.equal(isCompositeEscape("\x1b", false), true, "a plain Esc returns to main");
	assert.equal(isCompositeEscape("\x1b[27;1:3u", false), false, "a Kitty release must not return twice");
	assert.equal(isCompositeEscape("\x1b", true), false, "Esc in the Agent List returns to the child");
	assert.equal(isCompositeEscape("a", false), false, "ordinary keys still belong to the child");
});

test("Esc stops a focused live child, but a child dialog keeps the key", () => {
	assert.equal(focusedChildEscapeAction("running", false), "stop");
	assert.equal(focusedChildEscapeAction("queued", false), "stop");
	assert.equal(focusedChildEscapeAction("running", true), "forward", "esc to cancel/interrupt belongs to the child");
	assert.equal(focusedChildEscapeAction("done", false), "close");
	assert.equal(focusedChildEscapeAction(undefined, false), "close");
	assert.equal(focusedChildEscapeAction("done", true, true), "forward", "a picker in a finished viewer dismisses before the viewer closes");
	assert.equal(focusedChildEscapeAction("done", true, false), "close", "idle startup help does not pin a finished viewer open");
});

test("only a live Task keeps the inline view open", () => {
	assert.equal(isFinishedTaskState("running"), false);
	assert.equal(isFinishedTaskState("queued"), false);
	assert.equal(isFinishedTaskState("done"), true);
	assert.equal(isFinishedTaskState("failed"), true);
	assert.equal(isFinishedTaskState("stopped"), true);
});

test("a settlement closes only the view for the Task that settled", () => {
	assert.equal(shouldCloseInlineView("a", { id: "a", state: "done" }), true);
	assert.equal(shouldCloseInlineView("a", { id: "a", state: "failed" }), true);
	assert.equal(shouldCloseInlineView("a", { id: "a", state: "running" }), false);
	assert.equal(shouldCloseInlineView("a", { id: "b", state: "done" }), false, "another Task's update must not close this view");
	assert.equal(shouldCloseInlineView(undefined, { id: "a", state: "done" }), false);
	assert.equal(shouldCloseInlineView("a", undefined), false);
});

test("choosing another running Task closes the inline view and opens the next", async () => {
	const f = harness();
	const first = f.open("a");
	await tick();
	assert.equal(f.inline(), "a");
	assert.equal(f.live.has("a"), true, "the first child keeps running");

	const second = f.open("b");
	await tick();
	assert.deepEqual(f.closed, ["a"], "the first inline view is closed, not left busy");
	assert.deepEqual(f.opened, ["a", "b"], "the next view opens after the first released its slot");
	assert.equal(f.inline(), "b");
	assert.equal(f.live.has("a"), true, "switching never stops the child that was left");

	f.views.find((entry) => entry.taskId === "b")!.resolve();
	await Promise.all([first, second]);
	assert.deepEqual(f.events, ["open:a", "close:a", "open:b"], "the old view tears down before the new one opens");
});

test("a later click supersedes a view that is still waiting, not queued behind it", async () => {
	const f = harness();
	const first = f.open("a");
	await tick();

	// Both of these arrive before the first view can be torn down.
	const second = f.open("b");
	const third = f.open("c");
	await tick();

	assert.deepEqual(f.opened, ["a", "c"], "the superseded request never opens its view");
	assert.equal(f.inline(), "c");
	assert.equal(f.live.has("a"), true);

	f.views.find((entry) => entry.taskId === "c")!.resolve();
	await Promise.all([first, second, third]);
	assert.deepEqual(f.closed, ["a"], "only the view that owned input is closed");
});

test("selecting the Task already on screen does not close or reopen it", async () => {
	const f = harness();
	const first = f.open("a");
	await tick();
	const requests = f.events.length;

	const again = f.open("a");
	await tick();
	assert.equal(f.events.length, requests, "no close or open happened");
	assert.equal(f.inline(), "a");
	assert.equal(f.live.has("a"), true);

	f.views.find((entry) => entry.taskId === "a")!.resolve();
	await Promise.all([first, again]);
});

test("a close requested while the view is still opening is honoured once it exists", async () => {
	const f = harness();
	let closeWhenReady: (() => void) | undefined;
	let inline: string | undefined;
	const switcher = new AttachSwitch({
		inlineTaskId: () => inline,
		closeInline: () => {
			if (closeWhenReady) closeWhenReady();
		},
	});

	let resolveView!: () => void;
	const first = switcher.request("a", async () => {
		inline = "a";
		await new Promise<void>((resolve) => {
			resolveView = resolve;
			// Simulate a view that has not installed its close callback yet.
			closeWhenReady = () => {
				inline = undefined;
				resolve();
			};
		});
	});
	await tick();

	const second = switcher.request("b", async () => {
		inline = "b";
	});
	await tick();
	assert.equal(inline, "b", "the still-opening view was closed and the next one opened");

	resolveView();
	await Promise.all([first, second]);
});

test("a failed view releases the slot so the next Task can still attach", async () => {
	const f = harness();
	const first = f.open("a");
	await tick();
	f.views[0]!.reject(new Error("render failed"));
	await first.catch(() => undefined);

	const second = f.open("b");
	await tick();
	assert.deepEqual(f.opened, ["a", "b"]);
	assert.equal(f.inline(), "b");
	f.views.find((entry) => entry.taskId === "b")!.resolve();
	await second;
});
