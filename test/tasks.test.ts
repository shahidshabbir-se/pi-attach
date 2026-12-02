import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition } from "../src/agents.ts";
import type { ModelResolution } from "../src/config.ts";
import {
	TaskRegistry,
	deliveryText,
	normaliseName,
	taskTitle,
	type ChildEvent,
	type ChildLauncher,
	type Delivery,
	type LaunchLimits,
	type LaunchRequest,
	type Task,
} from "../src/tasks.ts";
import type { TaskEnvironment } from "../src/environment.ts";

const explore: AgentDefinition = {
	name: "explore",
	description: "Read-only exploration",
	extensions: "none",
	source: "builtin",
	systemPrompt: "Explore.",
};

interface Launch {
	request: LaunchRequest;
	stopped: boolean;
	/** Whether the launcher is deliberately keeping the child alive (an attached handoff). */
	held: boolean;
	messages: string[];
	emit(event: ChildEvent): void;
	/** Present when the harness models a PTY child that exits after settling. */
	exit(): void;
}

function harness(
	options: {
		concurrency?: number;
		agents?: AgentDefinition[];
		model?: string;
		resolveModel?: (agent: AgentDefinition, requested?: string, reasoning?: Task["reasoning"]) => ModelResolution;
		maxTokens?: number;
		limits?: LaunchLimits;
		limitsError?: string;
		environment?: TaskEnvironment;
		environmentError?: string;
		/** Session directory settings forwarded to the launcher. */
		sessionFileDir?: string;
		parentSessionFile?: string;
		/** Whether a recorded session file is initialized enough to resume. */
		canResume?: (file: string) => boolean;
		/** A known ownership problem that must fail before a resume is queued. */
		resumeProblem?: (file: string, taskId: string) => string | undefined;
		/** Model a launcher that reports the child process exit (PTY). */
		handleOnExit?: boolean;
		/** Model a launcher that reports it is deliberately holding the child alive. */
		handleHeld?: boolean;
		/** Report the exit from inside `stop`, as a launcher might on an already-dead child. */
		exitOnStop?: boolean;
		/** Fail to replay an exit that happened before `onExit` subscribed. */
		replayExit?: boolean;
	} = {},
) {
	const launches: Launch[] = [];
	const deliveries: Delivery[] = [];
	const terminal: Task[] = [];
	let updates = 0;
	let counter = 0;
	let now = 1_000;

	const launcher: ChildLauncher = {
		launch(request) {
			const exitListeners = new Set<() => void>();
			const replayExit = options.replayExit ?? true;
			let exited = false;
			const launch: Launch = {
				request,
				stopped: false,
				held: options.handleHeld === true,
				messages: [],
				emit: (event) => request.emit(event),
				exit() {
					if (exited) return;
					exited = true;
					for (const listener of exitListeners) listener();
				},
			};
			launches.push(launch);
			const handle = {
				async steer(message: string) { launch.messages.push(message); },
				stop() {
					launch.stopped = true;
					if (options.exitOnStop) launch.exit();
				},
				...(options.handleOnExit
					? {
						onExit(listener: () => void) {
							exitListeners.add(listener);
							if (replayExit && exited) queueMicrotask(listener);
							return () => exitListeners.delete(listener);
						},
					}
					: {}),
				...(options.handleHeld ? { held: () => launch.held } : {}),
			};
			return handle;
		},
	};

	const known = options.agents ?? [explore];
	const resolveModelOption =
		options.resolveModel ??
		(options.model ? () => ({ model: options.model, source: "inherit" as const }) : undefined);
	const registry = new TaskRegistry({
		concurrency: options.concurrency ?? 4,
		resolveAgent: (name) => known.find((agent) => agent.name === name),
		launcher,
		sessionDir: "/tmp/sessions/subagents",
		sessionFileDir: options.sessionFileDir,
		parentSessionFile: options.parentSessionFile,
		canResume: options.canResume,
		resumeProblem: options.resumeProblem,
		cwd: "/work",
		now: () => now,
		onUpdate: () => {
			updates++;
		},
		onDelivery: (delivery) => deliveries.push(delivery),
		...(resolveModelOption ? { resolveModel: resolveModelOption } : {}),
		...(options.maxTokens ? { maxTokensPerTask: options.maxTokens } : {}),
		...(options.limitsError
			? { resolveLimits: () => ({ error: options.limitsError! }) }
			: options.limits
				? { resolveLimits: () => ({ limits: options.limits! }) }
				: {}),
		...(options.environmentError
			? {
					createEnvironment: () => {
						throw new Error(options.environmentError);
					},
				}
			: options.environment
				? { createEnvironment: () => options.environment! }
				: {}),
		onTerminal: (task) => terminal.push(task as Task),
		newId: () => `sa-${++counter}`,
	});

	return {
		registry,
		launches,
		deliveries,
		terminal,
		updates: () => updates,
		advance(ms: number) {
			now += ms;
		},
	};
}

test("starting one Task launches a child and reports a handle", () => {
	const h = harness();
	const result = h.registry.start("explore", "Map the repository layout");

	assert.equal(result.ok, true);
	assert.equal(result.task?.id, "sa-1");
	assert.equal(result.task?.state, "running");
	assert.equal(result.task?.title, "Map the repository layout");
	assert.equal(h.launches.length, 1);
	assert.equal(h.launches[0]?.request.agent.name, "explore");
	assert.equal(h.launches[0]?.request.task.prompt, "Map the repository layout");
	assert.equal(h.launches[0]?.request.sessionDir, "/tmp/sessions/subagents");
	assert.equal(h.launches[0]?.request.environment.cwd, "/work");
});

test("the Parent's session directory and file reach the launcher", () => {
	const h = harness({ sessionFileDir: "/tmp/sessions", parentSessionFile: "/tmp/sessions/parent.jsonl" });
	h.registry.start("explore", "Map the repository layout");

	assert.equal(h.launches[0]?.request.sessionDir, "/tmp/sessions/subagents");
	assert.equal(h.launches[0]?.request.sessionFileDir, "/tmp/sessions");
	assert.equal(h.launches[0]?.request.parentSessionFile, "/tmp/sessions/parent.jsonl");
});

test("an unknown agent fails without launching or delivering", () => {
	const h = harness();
	const result = h.registry.start("nope", "anything");

	assert.equal(result.ok, false);
	assert.match(result.error ?? "", /Unknown agent "nope"/);
	assert.equal(h.launches.length, 0);
	assert.equal(h.deliveries.length, 0);
});

test("an empty prompt is rejected", () => {
	const h = harness();
	assert.equal(h.registry.start("explore", "   ").ok, false);
	assert.equal(h.launches.length, 0);
});

test("a settled Task delivers its answer and handle exactly once", () => {
	const h = harness();
	const task = h.registry.start("explore", "Find the RPC client").task!;

	h.launches[0]?.emit({ kind: "settled", answer: "It lives in modes/rpc.", usage: { turns: 2 } });

	assert.equal(h.registry.get(task.id)?.state, "done");
	assert.equal(h.deliveries.length, 1);
	const delivery = h.deliveries[0]!;
	assert.equal(delivery.taskId, task.id);
	assert.match(delivery.content, /It lives in modes\/rpc\./);
	assert.match(delivery.content, new RegExp(`Handle: ${task.id}`));
	assert.deepEqual(delivery.usage, { turns: 2 });
	assert.doesNotMatch(delivery.content, /turns|cost|tokens/);

	h.launches[0]?.emit({ kind: "settled", answer: "again" });
	assert.equal(h.deliveries.length, 1);
	assert.equal(h.terminal.length, 1);
});

test("a failed Task delivers the error and whatever it produced", () => {
	const h = harness();
	h.registry.start("explore", "Read the docs");
	h.launches[0]?.emit({ kind: "transcript", item: { kind: "assistant", text: "Found three files." } });
	h.launches[0]?.emit({ kind: "failed", error: "provider timed out" });

	const delivery = h.deliveries[0]!;
	assert.equal(delivery.state, "failed");
	assert.match(delivery.content, /provider timed out/);
	assert.match(delivery.content, /Found three files\./);
});

test("tasks beyond the concurrency limit queue and start in order", () => {
	const h = harness({ concurrency: 1 });
	h.registry.start("explore", "first");
	const second = h.registry.start("explore", "second").task!;

	assert.equal(h.launches.length, 1);
	assert.equal(h.registry.get(second.id)?.state, "queued");

	h.launches[0]?.emit({ kind: "settled", answer: "done" });

	assert.equal(h.launches.length, 2);
	assert.equal(h.launches[1]?.request.task.id, second.id);
	assert.equal(h.registry.get(second.id)?.state, "running");
});

test("resuming a finished Task continues its session with the new message", () => {
	const h = harness();
	const task = h.registry.start("explore", "first").task!;
	h.launches[0]?.emit({ kind: "started", sessionFile: "/sessions/child.jsonl" });
	h.launches[0]?.emit({ kind: "settled", answer: "done" });

	const resumed = h.registry.resume(task.id, "now check the tests");
	assert.equal(resumed.ok, true);
	assert.equal(h.launches.length, 2);
	assert.equal(h.launches[1]?.request.resumeSessionFile, "/sessions/child.jsonl");
	assert.equal(h.launches[1]?.request.task.prompt, "now check the tests");
	assert.equal(h.registry.get(task.id)?.state, "running");
	assert.equal(h.registry.get(task.id)?.transcript.at(-1)?.text, "now check the tests");
});

test("resume refuses live Tasks and Tasks without a transcript", () => {
	const h = harness();
	const running = h.registry.start("explore", "first").task!;
	assert.equal(h.registry.resume(running.id, "again").ok, false);
	h.launches[0]?.emit({ kind: "settled", answer: "done" });
	assert.match(h.registry.resume(running.id, "again").error ?? "", /no saved transcript/);
});

test("an ownership mismatch is refused before it queues an unusable resume", () => {
	const h = harness({
		resumeProblem: (file, taskId) => (file === "/sessions/sibling.jsonl" ? `The session belongs to another Subagent, not ${taskId}.` : undefined),
	});
	const task = h.registry.start("explore", "first").task!;
	h.launches[0]?.emit({ kind: "started", sessionFile: "/sessions/sibling.jsonl" });
	h.launches[0]?.emit({ kind: "settled", answer: "done" });

	const resumed = h.registry.resume(task.id, "continue that other history");
	assert.equal(resumed.ok, false);
	assert.match(resumed.error ?? "", /another Subagent/);
	assert.equal(h.launches.length, 1, "no child was launched into a mismatched session");
	assert.equal(h.registry.get(task.id)?.state, "done", "the Task is not left running or queued");
	assert.equal(h.registry.get(task.id)?.transcript.at(-1)?.text, "first", "the rejected message was not recorded");
});

test("resume refuses a header-only session that never initialized", () => {
	const h = harness({ canResume: (file) => file !== "/sessions/empty.jsonl" });
	const task = h.registry.start("explore", "first").task!;
	h.launches[0]?.emit({ kind: "started", sessionFile: "/sessions/empty.jsonl" });
	h.launches[0]?.emit({ kind: "settled", answer: "done" });

	assert.match(h.registry.resume(task.id, "again").error ?? "", /no saved transcript/);
	assert.equal(h.launches.length, 1, "no second child was launched");
});

test("stopping a running Task stops the child and delivers the partial output once", () => {
	const h = harness();
	const task = h.registry.start("explore", "Look around").task!;
	h.launches[0]?.emit({ kind: "transcript", item: { kind: "assistant", text: "Halfway there." } });

	assert.equal(h.registry.stop(task.id), true);
	assert.equal(h.launches[0]?.stopped, true);
	assert.equal(h.registry.get(task.id)?.state, "stopped");
	assert.equal(h.deliveries.length, 1);
	assert.equal(h.deliveries[0]?.state, "stopped");
	assert.match(h.deliveries[0]?.content ?? "", /Halfway there\./);

	h.launches[0]?.emit({ kind: "settled", answer: "late arrival" });
	assert.equal(h.deliveries.length, 1);
	assert.equal(h.registry.get(task.id)?.state, "stopped");
});

test("a user can steer a running Task without messaging the Parent", async () => {
	const h = harness();
	const task = h.registry.start("explore", "Look around").task!;
	await h.registry.steer(task.id, "Check the tests too");
	assert.deepEqual(h.launches[0]?.messages, ["Check the tests too"]);
	assert.equal(h.registry.get(task.id)?.transcript.at(-1)?.text, "Check the tests too");
	assert.equal(h.deliveries.length, 0);
});

test("steering rejects empty, queued, and finished Tasks", async () => {
	const h = harness({ concurrency: 1 });
	const running = h.registry.start("explore", "first").task!;
	const queued = h.registry.start("explore", "second").task!;
	await assert.rejects(h.registry.steer(running.id, "  "), /empty/i);
	await assert.rejects(h.registry.steer(queued.id, "hello"), /running/i);
	h.registry.stop(running.id);
	await assert.rejects(h.registry.steer(running.id, "hello"), /running/i);
});

test("stopping a queued Task never launches it", () => {
	const h = harness({ concurrency: 1 });
	h.registry.start("explore", "first");
	const queued = h.registry.start("explore", "second").task!;

	assert.equal(h.registry.stop(queued.id), true);
	assert.equal(h.registry.get(queued.id)?.state, "stopped");
	assert.equal(h.launches.length, 1);
	assert.equal(h.deliveries.length, 1);

	h.launches[0]?.emit({ kind: "settled", answer: "done" });
	assert.equal(h.launches.length, 1);
});

test("stopping an already finished Task is a no-op", () => {
	const h = harness();
	const task = h.registry.start("explore", "once").task!;
	h.launches[0]?.emit({ kind: "settled", answer: "done" });
	assert.equal(h.registry.stop(task.id), false);
	assert.equal(h.deliveries.length, 1);
});

test("shutdown stops running children and never starts queued ones", () => {
	const h = harness({ concurrency: 1 });
	const first = h.registry.start("explore", "first").task!;
	h.registry.start("explore", "second");

	h.registry.shutdown();

	assert.equal(h.launches[0]?.stopped, true);
	assert.equal(h.registry.get(first.id)?.stopRequested, true);
	assert.equal(h.launches.length, 1);
	assert.equal(h.deliveries.length, 0);
});

test("the list always starts with the Parent", () => {
	const h = harness();
	h.registry.start("explore", "one");
	const rows = h.registry.rows();
	assert.equal(rows[0]?.kind, "main");
	assert.equal(rows.length, 2);
});

test("assistant output streams into one transcript entry and final text replaces deltas", () => {
	const h = harness();
	const task = h.registry.start("explore", "trace").task!;
	h.launches[0]?.emit({ kind: "assistantDelta", blockId: "turn-1:0", delta: "Hello " });
	h.launches[0]?.emit({ kind: "assistantDelta", blockId: "turn-1:0", delta: "world" });
	assert.equal(h.registry.get(task.id)?.transcript.at(-1)?.text, "Hello world");
	h.launches[0]?.emit({ kind: "assistantFinal", blockId: "turn-1:0", text: "Hello world!" });
	assert.equal(h.registry.get(task.id)?.transcript.filter(x => x.kind === "assistant").length, 1);
	assert.equal(h.registry.get(task.id)?.transcript.at(-1)?.text, "Hello world!");
});

test("activity and transcript track the child's events", () => {
	const h = harness();
	const task = h.registry.start("explore", "trace").task!;

	h.launches[0]?.emit({ kind: "started", sessionFile: "/tmp/child.jsonl" });
	h.launches[0]?.emit({
		kind: "transcript",
		item: { kind: "tool", text: "read a.ts", status: "running", toolCallId: "c1", toolName: "read", toolArgs: { path: "src/deep/a.ts" } },
	});
	assert.equal(h.registry.get(task.id)?.activity, "read a.ts");

	h.launches[0]?.emit({ kind: "toolEnd", toolCallId: "c1", status: "ok" });
	assert.equal(h.registry.get(task.id)?.transcript[1]?.status, "ok");
	assert.equal(h.registry.get(task.id)?.sessionFile, "/tmp/child.jsonl");
});

test("long answers are capped with a truncation notice", () => {
	const h = harness();
	h.registry.start("explore", "dump");
	const huge = Array.from({ length: 4000 }, (_, index) => `line ${index}`).join("\n");
	h.launches[0]?.emit({ kind: "settled", answer: huge });

	const content = h.deliveries[0]?.content ?? "";
	assert.match(content, /Output truncated/);
	assert.ok(content.length < huge.length);
});

test("titles come from the first non-empty line and are shortened", () => {
	assert.equal(taskTitle("\n\n  Map   the repo \nrest"), "Map the repo");
	assert.match(taskTitle("x".repeat(120)), /^x{47}…$/);
	assert.equal(taskTitle("Map the extension internals."), "Map the extension internals");
	assert.equal(taskTitle("  "), "Untitled task");
});

test("deliveryText marks each outcome", () => {
	const base: Task = {
		id: "sa-9",
		agent: "explore",
		title: "t",
		prompt: "p",
		state: "done",
		createdAt: 0,
		transcript: [],
	};
	assert.match(deliveryText({ ...base, state: "done", answer: "hi" }), /finished/);
	assert.match(deliveryText({ ...base, state: "failed", error: "boom" }), /failed/);
	assert.match(deliveryText({ ...base, state: "stopped", partial: "partial" }), /stopped/);
});

test("a provided name labels the Task and falls back to the prompt", () => {
	const h = harness();
	const named = h.registry.start("explore", "Inspect the directory /home/shahid/.pi/docs.", "Inspect ADR files").task!;
	assert.equal(named.name, "Inspect ADR files");
	const unnamed = h.registry.start("explore", "Map the repository.").task!;
	assert.equal(unnamed.name, "Map the repository", "trailing punctuation is dropped");
});

test("names are single-line, trimmed and capped", () => {
	assert.equal(normaliseName("  Inspect   ADR files.  "), "Inspect ADR files");
	assert.equal(normaliseName(""), undefined);
	assert.equal(normaliseName("x".repeat(80))?.length, 48);
});

test("streamed usage reaches the Task so rows can show tokens", () => {
	const h = harness();
	const task = h.registry.start("explore", "trace").task!;
	h.launches[0]?.emit({ kind: "usage", usage: { inputTokens: 9_000, outputTokens: 700 } });
	assert.deepEqual(h.registry.get(task.id)?.usage, { inputTokens: 9_000, outputTokens: 700 });
	h.launches[0]?.emit({ kind: "usage", usage: { inputTokens: 10_000 } });
	assert.equal(h.registry.get(task.id)?.usage?.outputTokens, 700, "later partial usage does not erase earlier fields");
});

test("token totals only grow, even when smaller per-response usage arrives", () => {
	const h = harness();
	const task = h.registry.start("explore", "trace").task!;
	h.launches[0]?.emit({ kind: "usage", usage: { inputTokens: 9_000, outputTokens: 700 } });
	h.launches[0]?.emit({ kind: "usage", usage: { inputTokens: 120, outputTokens: 30 } });
	assert.deepEqual(h.registry.get(task.id)?.usage, {
		turns: undefined,
		inputTokens: 9_000,
		outputTokens: 700,
		costUsd: undefined,
		contextPercent: undefined,
		model: undefined,
	});
	h.launches[0]?.emit({ kind: "settled", answer: "done", usage: { inputTokens: 9_500, outputTokens: 800 } });
	assert.equal(h.registry.get(task.id)?.usage?.inputTokens, 9_500);
});

test("finished Tasks leave the Agent List but stay reachable", () => {
	const h = harness();
	const done = h.registry.start("explore", "first").task!;
	const running = h.registry.start("explore", "second").task!;
	h.registry.stop(done.id);

	assert.deepEqual(
		h.registry.rows().map((row) => (row.kind === "task" ? row.task.id : "main")),
		["main", running.id],
	);
	assert.deepEqual(h.registry.all().map((task) => task.id).sort(), [done.id, running.id].sort(), "both are still known");
});

test("pruning forgets the oldest finished Tasks only", () => {
	const h = harness();
	for (let index = 0; index < 5; index++) {
		const task = h.registry.start("explore", `task ${index}`).task!;
		h.registry.stop(task.id);
		h.advance(1_000);
	}
	assert.equal(h.registry.pruneFinished(2), true);
	assert.equal(h.registry.all().length, 2);
	assert.match(h.registry.all()[0]?.title ?? "", /task 3|task 4/);
});

test("a Task records the model it was launched with", () => {
	const h = harness({ model: "cliproxyapi/small" });
	const task = h.registry.start("explore", "first").task!;
	assert.equal(task.model, "cliproxyapi/small");
	assert.equal(h.launches[0]?.request.model, "cliproxyapi/small");
});

test("a per-Task model request reaches resolution and the launcher", () => {
	const seen: Array<{ requested?: string; reasoning?: Task["reasoning"] }> = [];
	const h = harness({
		resolveModel: (_agent, requested, reasoning) => {
			seen.push({ requested, reasoning });
			return { model: requested, source: "request", exact: true };
		},
	});
	const task = h.registry.start("explore", "first", undefined, "provider/exact").task!;

	assert.equal(task.requestedModel, "provider/exact");
	assert.equal(task.model, "provider/exact");
	assert.deepEqual(seen, [{ requested: "provider/exact", reasoning: undefined }]);
	assert.equal(h.launches[0]?.request.model, "provider/exact");
});

test("a per-Task reasoning level overrides the agent effort and survives resume", () => {
	const h = harness({ limits: { effort: "low" } });
	const task = h.registry.start("explore", "first", undefined, undefined, undefined, "high").task!;

	assert.equal(task.reasoning, "high");
	assert.equal(task.limits?.effort, "high");
	assert.equal(h.launches[0]?.request.limits.effort, "high");

	h.launches[0]?.emit({ kind: "started", sessionFile: "/sessions/child.jsonl" });
	h.launches[0]?.emit({ kind: "settled", answer: "done" });
	assert.equal(h.registry.resume(task.id, "continue").ok, true);
	assert.equal(h.launches[1]?.request.limits.effort, "high", "the resume keeps the per-Task level");
});

test("a resumed Task keeps its exact model even when only the resolved model was recorded", () => {
	const requests: Array<string | undefined> = [];
	const h = harness({
		resolveModel: (_agent, requested) => {
			requests.push(requested);
			return requested ? { model: requested, source: "request", exact: true } : { model: "agent/model", source: "agent-mapping" };
		},
	});
	const task = h.registry.start("explore", "first", undefined, "provider/exact").task!;
	h.launches[0]?.emit({ kind: "started", sessionFile: "/sessions/child.jsonl" });
	h.launches[0]?.emit({ kind: "settled", answer: "done" });

	// Simulate a Task restored from an older Parent entry that kept model but
	// not requestedModel; the resume must not fall back to the agent's model.
	const restored = h.registry.get(task.id)!;
	restored.requestedModel = undefined;
	assert.equal(h.registry.resume(task.id, "continue").ok, true);
	assert.equal(h.launches[1]?.request.model, "provider/exact");
	assert.deepEqual(requests, ["provider/exact", "provider/exact"]);
});

test("a model resolution error fails the Task before any child starts", () => {
	const h = harness({ resolveModel: () => ({ source: "request", error: 'Unknown model "turbo".' }) });
	const result = h.registry.start("explore", "first", undefined, "turbo");

	assert.equal(result.ok, true);
	assert.equal(h.launches.length, 0);
	assert.equal(h.registry.get(result.task!.id)?.state, "failed");
	assert.match(h.deliveries[0]?.content ?? "", /Unknown model "turbo"/);
});

test("a Task over its token budget is stopped with an explanation", () => {
	const h = harness({ maxTokens: 5_000 });
	const task = h.registry.start("explore", "first").task!;
	h.launches[0]?.emit({ kind: "usage", usage: { inputTokens: 4_800, outputTokens: 300 } });
	assert.equal(h.launches[0]?.stopped, true);
	assert.equal(h.registry.get(task.id)?.state, "stopped");
	assert.match(h.deliveries[0]?.content ?? "", /token budget of 5,000 exceeded \(5,100 spent\)/);
});

test("a turn cap stops the Task and delivers what it had", () => {
	const h = harness({ limits: { maxTurns: 2 } });
	h.registry.start("explore", "Count the files");
	const launch = h.launches[0]!;
	launch.emit({ kind: "transcript", item: { kind: "assistant", text: "one", blockId: "1:0" } });
	launch.emit({ kind: "usage", usage: { turns: 2 } });

	const task = h.registry.get("sa-1")!;
	assert.equal(task.state, "stopped");
	assert.equal(launch.stopped, true, "the child is stopped, not left running");
	assert.match(task.partial ?? "", /turn limit of 2 reached/);
	assert.equal(h.deliveries.length, 1);
	assert.match(h.deliveries[0]!.content, /turn limit of 2 reached/);
	assert.match(h.deliveries[0]!.content, /one/, "partial output survives the cap");
});

test("the environment's note is part of the delivery, and it is released once", () => {
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: ["Ran in worktree pi-attach/list-adr-abc123 (/wt/list-adr).", "Merge with: git merge pi-attach/list-adr-abc123"] };
		},
	};
	const h = harness({ environment });
	h.registry.start("explore", "Write the docs");
	assert.equal(h.launches[0]?.request.environment.cwd, "/wt/list-adr", "the child runs in the worktree");

	h.launches[0]!.emit({ kind: "settled", answer: "written" });
	assert.deepEqual(released, ["done"]);
	const content = h.deliveries[0]!.content;
	assert.match(content, /Ran in worktree pi-attach\/list-adr-abc123/);
	assert.match(content, /Merge with: git merge pi-attach\/list-adr-abc123/);
	assert.ok(content.indexOf("written") < content.indexOf("Ran in worktree"), "the answer comes before where it ran");
});

test("a PTY Task releases its environment only after the child process exits", () => {
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: ["Ran in worktree pi-attach/list-adr-abc123."] };
		},
	};
	const h = harness({ environment, handleOnExit: true });
	h.registry.start("explore", "Write the docs");

	h.launches[0]!.emit({ kind: "settled", answer: "written" });
	assert.equal(h.registry.get("sa-1")?.state, "done");
	assert.deepEqual(released, [], "the child may still be flushing its last writes");
	assert.equal(h.deliveries.length, 0, "the Delivery carries the environment note, so it waits too");
	assert.equal(h.terminal.length, 0, "the mirror and persistence also wait for the exit");

	h.launches[0]!.exit();
	assert.deepEqual(released, ["done"]);
	assert.equal(h.deliveries.length, 1);
	assert.equal(h.terminal.length, 1);
	assert.match(h.deliveries[0]!.content, /Ran in worktree pi-attach\/list-adr-abc123/);

	// A second exit signal is harmless.
	h.launches[0]!.exit();
	assert.deepEqual(released, ["done"]);
	assert.equal(h.deliveries.length, 1);
});

test("stopping a PTY Task waits for the child exit before reclaiming its worktree", () => {
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		describe: () => ({ cwd: "/wt/list-adr" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: [] };
		},
	};
	const h = harness({ environment, handleOnExit: true });
	h.registry.start("explore", "Write the docs");

	assert.equal(h.registry.stop("sa-1"), true);
	assert.equal(h.registry.get("sa-1")?.state, "stopped");
	assert.deepEqual(released, []);
	assert.equal(h.deliveries.length, 0);

	h.launches[0]!.exit();
	assert.deepEqual(released, ["stopped"]);
	assert.equal(h.deliveries.length, 1);
});

test("an exit that arrives during stop is not missed", () => {
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		describe: () => ({ cwd: "/wt/list-adr" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: [] };
		},
	};
	// No replay: the registry must subscribe to onExit before it calls stop.
	const h = harness({ environment, handleOnExit: true, exitOnStop: true, replayExit: false });
	h.registry.start("explore", "Write the docs");

	assert.equal(h.registry.stop("sa-1"), true);
	assert.deepEqual(released, ["stopped"]);
	assert.equal(h.deliveries.length, 1);
});

test("the release fallback keeps a worktree instead of removing it while the child may be alive", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: ["Ran in worktree pi-attach/list-adr-abc123."] };
		},
	};
	const h = harness({ environment, handleOnExit: true });
	h.registry.start("explore", "Write the docs");
	h.launches[0]!.emit({ kind: "settled", answer: "written" });

	assert.equal(h.registry.get("sa-1")?.state, "done");
	assert.deepEqual(released, []);

	t.mock.timers.tick(30_000);
	assert.deepEqual(released, [], "a timeout is not proof that the child exited");
	assert.equal(h.deliveries.length, 1, "the Task still finishes instead of being stranded");
	assert.equal(h.terminal.length, 1);
	assert.match(h.deliveries[0]!.content, /Ran in worktree pi-attach\/list-adr-abc123 \(\/wt\/list-adr\)/);
	assert.match(h.deliveries[0]!.content, /Kept because the child process did not confirm it had exited/);
	assert.match(h.deliveries[0]!.content, /Merge with: git merge pi-attach\/list-adr-abc123/);

	// A late exit cannot reclaim a worktree the Delivery already said was kept.
	h.launches[0]!.exit();
	assert.deepEqual(released, []);
	assert.equal(h.deliveries.length, 1);
});

test("the release fallback waits while a handoff holds the child alive", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: ["Ran in worktree pi-attach/list-adr-abc123."] };
		},
	};
	const h = harness({ environment, handleOnExit: true, handleHeld: true });
	h.registry.start("explore", "Write the docs");
	h.launches[0]!.emit({ kind: "settled", answer: "written" });

	// The Task settles while an attached view owns the child's terminal. The
	// child is alive on purpose, not lost, so no worktree is retained or removed.
	assert.equal(h.registry.get("sa-1")?.state, "done");
	t.mock.timers.tick(30_000);
	assert.deepEqual(released, []);
	assert.equal(h.deliveries.length, 0, "the Delivery waits for the handoff to return");
	t.mock.timers.tick(30_000);
	assert.deepEqual(released, []);
	assert.equal(h.deliveries.length, 0, "a held child never trips the fallback");

	// Detaching stops the child; the exit finally completes the settlement.
	h.launches[0]!.held = false;
	h.launches[0]!.exit();
	assert.deepEqual(released, ["done"]);
	assert.equal(h.deliveries.length, 1);
	assert.doesNotMatch(h.deliveries[0]!.content, /Kept because/);
});

test("a hold that ends without an exit still trips the release fallback", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: [] };
		},
	};
	const h = harness({ environment, handleOnExit: true, handleHeld: true });
	h.registry.start("explore", "Write the docs");
	h.launches[0]!.emit({ kind: "settled", answer: "written" });

	t.mock.timers.tick(30_000);
	assert.deepEqual(released, []);
	h.launches[0]!.held = false;
	t.mock.timers.tick(30_000);
	assert.deepEqual(released, [], "a timeout is not proof that the child exited");
	assert.equal(h.deliveries.length, 1);
	assert.match(h.deliveries[0]!.content, /Kept because the child process did not confirm it had exited/);
});

test("a stopped PTY Task whose exit never arrives also keeps its worktree", (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const released: string[] = [];
	const environment: TaskEnvironment = {
		kind: "worktree",
		cwd: "/wt/list-adr",
		branch: "pi-attach/list-adr-abc123",
		describe: () => ({ cwd: "/wt/list-adr", branch: "pi-attach/list-adr-abc123" }),
		release: (outcome) => {
			released.push(outcome);
			return { note: [] };
		},
	};
	const h = harness({ environment, handleOnExit: true });
	h.registry.start("explore", "Write the docs");
	h.registry.stop("sa-1");

	t.mock.timers.tick(30_000);
	assert.deepEqual(released, []);
	assert.equal(h.deliveries.length, 1);
	assert.equal(h.deliveries[0]!.state, "stopped");
	assert.match(h.deliveries[0]!.content, /Kept because the child process did not confirm it had exited/);
});

test("an environment that cannot be created fails the Task before any child starts", () => {
	const h = harness({ environmentError: "Worktree isolation needs git, and /work is not inside a repository." });
	h.registry.start("explore", "Write the docs");
	assert.equal(h.launches.length, 0);
	assert.equal(h.registry.get("sa-1")?.state, "failed");
	assert.match(h.deliveries[0]!.content, /not inside a repository/);
});

test("invalid limits fail the Task before any child starts", () => {
	const h = harness({ limitsError: 'worker: effort "turbo" is not a thinking level.' });
	h.registry.start("explore", "Do work");
	assert.equal(h.launches.length, 0);
	assert.equal(h.registry.get("sa-1")?.state, "failed");
	assert.match(h.deliveries[0]!.content, /effort "turbo"/);
});

test("a per-Task isolate request is carried into the launch", () => {
	const h = harness();
	h.registry.start("explore", "Write the docs", undefined, undefined, true);
	assert.equal(h.registry.get("sa-1")?.isolate, true);
	assert.equal(h.launches[0]?.request.task.isolate, true);
});
