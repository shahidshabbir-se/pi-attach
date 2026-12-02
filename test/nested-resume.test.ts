import assert from "node:assert/strict";
import { test } from "node:test";
import { NESTED_RESUME_ERRORS, resumeFinishedNestedTask, type NestedResumeHost, type NestedResumeTask } from "../src/nested-resume.ts";

function nestedTask(overrides: Partial<NestedResumeTask> = {}): NestedResumeTask {
	return {
		id: "sa-kid",
		state: "done",
		sessionFile: "/sessions/child/sa-kid.jsonl",
		model: "fake/fake-model",
		...overrides,
	};
}

interface Harness {
	host: NestedResumeHost;
	/** Resume calls, in order. */
	resumed: string[];
}

function harness(
	options: { task?: NestedResumeTask; aliveSteps?: number; alive?: boolean; viewer?: boolean; resumeError?: string } = {},
): Harness {
	const resumed: string[] = [];
	const state = { aliveCalls: 0 };
	const alive = options.alive === true;
	const steps = options.aliveSteps ?? 0;
	return {
		resumed,
		host: {
			task: () => ("task" in options ? options.task : nestedTask()),
			processAlive: () => {
				state.aliveCalls += 1;
				return alive || state.aliveCalls <= steps;
			},
			viewerAlive: () => options.viewer === true,
			resume: (taskId, message) => {
				resumed.push(`${taskId}:${message}`);
				return options.resumeError ? { ok: false, error: options.resumeError } : { ok: true };
			},
		},
	};
}

function fastClock(slept?: () => void) {
	let now = 0;
	return {
		now: () => now,
		sleep: async (ms: number) => {
			now += ms;
			slept?.();
		},
	};
}

test("a finished nested Task resumes in its own session and reports where", async () => {
	const probe = harness();
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "Check the ADRs again", fastClock());
	assert.deepEqual(outcome, {
		ok: true,
		data: { taskId: "sa-kid", sessionFile: "/sessions/child/sa-kid.jsonl", model: "fake/fake-model" },
	});
	assert.deepEqual(probe.resumed, ["sa-kid:Check the ADRs again"]);
});

test("a live nested Task is refused before anything is launched or waited for", async () => {
	for (const state of ["running", "queued"] as const) {
		const probe = harness({ task: nestedTask({ state }) });
		const clock = fastClock();
		let slept = 0;
		const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "again", {
			...clock,
			sleep: async (ms) => {
				slept += 1;
				await clock.sleep(ms);
			},
		});
		assert.deepEqual(outcome, { ok: false, error: NESTED_RESUME_ERRORS.live });
		assert.deepEqual(probe.resumed, []);
		assert.equal(slept, 0);
	}
});

test("a finished run whose process is still alive is waited for, then resumed once", async () => {
	const probe = harness({ aliveSteps: 3 });
	let slept = 0;
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "one writer only", fastClock(() => (slept += 1)));
	assert.equal(outcome.ok, true);
	assert.deepEqual(probe.resumed, ["sa-kid:one writer only"]);
	// One probe before the wait, then two waits until the writer is gone.
	assert.equal(slept, 2);
});

test("a process that never exits refuses instead of opening a second writer", async () => {
	const probe = harness({ alive: true });
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "too early", { ...fastClock(), waitMs: 250, pollMs: 50 });
	assert.deepEqual(outcome, { ok: false, error: NESTED_RESUME_ERRORS.exiting });
	assert.deepEqual(probe.resumed, []);
});

test("a real Pi TUI holding the session refuses the resume", async () => {
	const probe = harness({ viewer: true });
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "again", fastClock());
	assert.deepEqual(outcome, { ok: false, error: NESTED_RESUME_ERRORS.viewer });
	assert.deepEqual(probe.resumed, []);
});

test("an empty instruction, an unknown Task and a missing session are refused", async () => {
	const empty = harness();
	assert.deepEqual(await resumeFinishedNestedTask(empty.host, "sa-kid", "   ", fastClock()), {
		ok: false,
		error: NESTED_RESUME_ERRORS.empty,
	});
	assert.deepEqual(empty.resumed, []);

	const gone = harness({ task: undefined });
	assert.deepEqual(await resumeFinishedNestedTask(gone.host, "sa-kid", "again", fastClock()), {
		ok: false,
		error: NESTED_RESUME_ERRORS.missing,
	});

	const unsaved = harness({ task: nestedTask({ sessionFile: undefined }) });
	assert.deepEqual(await resumeFinishedNestedTask(unsaved.host, "sa-kid", "again", fastClock()), {
		ok: false,
		error: NESTED_RESUME_ERRORS.noSession,
	});
});

test("the owner's own refusal is reported verbatim", async () => {
	const probe = harness({ resumeError: "That Subagent belongs to another Parent session." });
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "again", fastClock());
	assert.deepEqual(outcome, { ok: false, error: "That Subagent belongs to another Parent session." });
});

test("evidence omits a model the nested Task never recorded", async () => {
	const probe = harness({ task: nestedTask({ model: undefined }) });
	const outcome = await resumeFinishedNestedTask(probe.host, "sa-kid", "again", fastClock());
	assert.deepEqual(outcome.data, { taskId: "sa-kid", sessionFile: "/sessions/child/sa-kid.jsonl" });
});
