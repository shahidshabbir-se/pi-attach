import assert from "node:assert/strict";
import { test } from "node:test";

import { TerminalHandoff } from "../src/pty-handoff.ts";

function setup(options: { known?: boolean; alive?: boolean; running?: boolean } = {}) {
	const state = {
		known: options.known ?? true,
		alive: options.alive ?? true,
		running: options.running ?? true,
	};
	const holds: string[] = [];
	const releases: string[] = [];
	let holdReleases = 0;
	const handoff = new TerminalHandoff({
		sessionFor: (taskId) => (state.known && taskId === "sa-1" ? { get alive() { return state.alive; } } : undefined),
		hold: (taskId) => {
			holds.push(taskId);
			let released = false;
			return () => {
				if (released) return;
				released = true;
				holdReleases += 1;
			};
		},
		release: (taskId) => releases.push(taskId),
		isRunning: () => state.running,
	});
	return { handoff, state, holds, releases, holdReleases: () => holdReleases };
}

test("a Task without a live PTY child cannot reserve the terminal", () => {
	const unknown = setup({ known: false });
	assert.equal(unknown.handoff.reserve("sa-1"), "unavailable");
	assert.equal(unknown.handoff.busy, false);
	assert.deepEqual(unknown.holds, [], "no hold for a Task the runtime does not know");

	const dead = setup({ alive: false });
	assert.equal(dead.handoff.reserve("sa-1"), "unavailable");
	assert.deepEqual(dead.holds, []);

	const finished = setup({ running: false });
	assert.equal(finished.handoff.reserve("sa-1"), "unavailable");
	assert.deepEqual(finished.holds, []);
});

test("a second attach is refused while a handoff owns the terminal", () => {
	const f = setup();
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	assert.equal(f.handoff.busy, true);
	assert.equal(f.handoff.taskId, "sa-1");
	// The hold exists before the view does, so a settlement in that window
	// cannot kill the child.
	assert.deepEqual(f.holds, ["sa-1"]);

	assert.equal(f.handoff.reserve("sa-1"), "busy");
	assert.equal(f.handoff.reserve("sa-2"), "busy");
	assert.deepEqual(f.holds, ["sa-1"], "a refused attach takes no second hold");

	f.handoff.finish("sa-1");
	assert.equal(f.handoff.busy, false);
	assert.equal(f.holdReleases(), 1);

	// Detaching keeps the Task attachable again.
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	assert.deepEqual(f.holds, ["sa-1", "sa-1"]);
});

test("finishing a running Task keeps its mirror for the next attach", () => {
	const f = setup();
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	f.handoff.finish("sa-1");
	assert.deepEqual(f.releases, [], "a live Task keeps its mirror");
	assert.equal(f.holdReleases(), 1);
});

test("a Task that settled while attached releases its mirror when the view returns", () => {
	const f = setup();
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	// The agent settled inside the handoff; the Task is done but the child is
	// still alive because the hold owns it.
	f.state.running = false;
	assert.deepEqual(f.releases, [], "the mirror is not released under the view");
	f.handoff.finish("sa-1");
	assert.deepEqual(f.releases, ["sa-1"]);
	assert.equal(f.holdReleases(), 1);
});

test("a child that exited while attached releases its mirror when the view returns", () => {
	const f = setup();
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	f.state.alive = false;
	f.handoff.finish("sa-1");
	assert.deepEqual(f.releases, ["sa-1"]);
});

test("finish and clear are idempotent, and clear only drops the slot", () => {
	const f = setup();
	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	f.handoff.finish("sa-1");
	f.handoff.finish("sa-1");
	f.handoff.finish("sa-2");
	assert.equal(f.holdReleases(), 1, "the hold is released exactly once");
	assert.deepEqual(f.releases, [], "finishing a running Task releases nothing");

	assert.equal(f.handoff.reserve("sa-1"), "reserved");
	f.handoff.clear();
	assert.equal(f.handoff.busy, false);
	assert.equal(f.holdReleases(), 2);
	assert.deepEqual(f.releases, [], "shutdown owns disposal, not the handoff slot");
});

test("a finished Task reserves the terminal without holding a child", () => {
	const f = setup({ running: false, alive: false });
	assert.equal(f.handoff.reserveFinished("sa-1"), "reserved");
	assert.equal(f.handoff.busy, true);
	assert.deepEqual(f.holds, [], "there is no live child to hold");
	assert.equal(f.handoff.reserve("sa-2"), "busy");

	f.handoff.finish("sa-1");
	assert.equal(f.handoff.busy, false);
	assert.equal(f.holdReleases(), 0);
	assert.deepEqual(f.releases, ["sa-1"], "a mirror that outlived the live Task is released");

	// A reservation made for a finished Task can be given back when the viewer
	// could not start, and the next task is free to take the slot.
	assert.equal(f.handoff.reserveFinished("sa-1"), "reserved");
	f.handoff.finish("sa-1");
	assert.equal(f.handoff.reserveFinished("sa-2"), "reserved");
});
