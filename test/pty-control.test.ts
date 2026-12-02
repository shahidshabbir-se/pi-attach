import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	PTY_PROTOCOL_VERSION,
	createControlDecoder,
	encodeControlMessage,
	isChildToParentMessage,
	type ChildToParentMessage,
	type PtyCommand,
} from "../src/pty-protocol.ts";
import { lastAssistantText, sessionStats, startPtyControl, toWireEvent } from "../src/pty-control.ts";
import { serveNestedControl } from "../src/nested-control.ts";

class FakeApi {
	readonly handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
	readonly sent: Array<{ content: unknown; options?: Record<string, unknown> }> = [];
	readonly events = (() => {
		const handlers = new Map<string, Set<(value: unknown) => void>>();
		return {
			on(channel: string, handler: (value: unknown) => void) {
				const set = handlers.get(channel) ?? new Set();
				set.add(handler);
				handlers.set(channel, set);
				return () => set.delete(handler);
			},
			emit(channel: string, value: unknown) {
				for (const handler of [...(handlers.get(channel) ?? [])]) handler(value);
			},
		};
	})();

	on(event: string, handler: (event: unknown, ctx: unknown) => void): () => void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => {
			const current = this.handlers.get(event) ?? [];
			this.handlers.set(
				event,
				current.filter((entry) => entry !== handler),
			);
		};
	}

	sendUserMessage(content: unknown, options?: Record<string, unknown>): void {
		this.sent.push({ content, options });
	}

	emit(event: string, payload: unknown, ctx: unknown): void {
		for (const handler of this.handlers.get(event) ?? []) handler(payload, ctx);
	}
}

function context(options: { idle?: () => boolean; pending?: () => boolean; entries?: unknown[]; sessionFile?: string; sessionId?: string } = {}) {
	const state = {
		aborted: 0,
		shutdown: 0,
	};
	const ctx = {
		mode: "tui",
		cwd: "/work",
		model: { provider: "test", id: "model" },
		isIdle: options.idle ?? (() => true),
		hasPendingMessages: options.pending ?? (() => false),
		abort() {
			state.aborted += 1;
		},
		shutdown() {
			state.shutdown += 1;
		},
		getContextUsage: () => ({ tokens: 12, contextWindow: 100, percent: 12 }),
		sessionManager: {
			getSessionFile: () => options.sessionFile ?? "/tmp/child.jsonl",
			getSessionId: () => options.sessionId ?? "session-1",
			getEntries: () => options.entries ?? [],
		},
	};
	return { ctx, state };
}

function entries() {
	return [
		{ type: "message", message: { role: "user", content: "hello" } },
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "answer" }],
				usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0.1 } },
			},
		},
		{ type: "usage", usage: { input: 2, output: 1, totalTokens: 3, cost: { total: 0.01 } } },
	];
}

class FakeControlSocket extends EventEmitter {
	readonly writes: string[] = [];
	ended = false;
	destroyed = false;
	private readonly backpressureAfter: number;
	private released = false;

	constructor(backpressureAfter: number = Number.POSITIVE_INFINITY) {
		super();
		this.backpressureAfter = backpressureAfter;
	}

	setNoDelay(): void {}

	/** Model the socket draining below its high-water mark. */
	release(): void {
		this.released = true;
	}

	write(frame: string): boolean {
		this.writes.push(frame);
		return this.released || this.writes.length <= this.backpressureAfter;
	}

	end(): void {
		this.ended = true;
	}

	destroy(): void {
		this.destroyed = true;
	}
}

async function waitFor<T>(read: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
	const started = Date.now();
	for (;;) {
		const value = read();
		if (value !== undefined) return value;
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

function command(type: PtyCommand["type"], extra: Record<string, unknown> = {}): string {
	const ids: Record<string, string> = { prompt: "p", steer: "s", follow_up: "f", abort: "a", get_session_stats: "st", get_last_assistant_text: "lt", get_state: "gs", shutdown: "sd", ping: "pi", nested_attach: "na", nested_detach: "nd", nested_stop: "ns", nested_resume: "nr", embedded_list: "el" };
	return encodeControlMessage({ type, id: ids[type] ?? "id", ...extra } as PtyCommand);
}

test("the child bridge handshakes, reports readiness, runs commands and mirrors events", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-control-test-"));
	const socketPath = path.join(dir, "control.sock");
	const received: ChildToParentMessage[] = [];
	let peer: net.Socket | undefined;

	const server = net.createServer((socket) => {
		peer = socket;
		const decoder = createControlDecoder((message) => {
			if (isChildToParentMessage(message)) received.push(message);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	const api = new FakeApi();
	const { ctx, state } = context({ entries: entries() });
	let idle = true;
	let pending = false;
	ctx.isIdle = () => idle;
	ctx.hasPendingMessages = () => pending;
	const bridge = startPtyControl(api as unknown as ExtensionAPI, { socketPath, token: "secret", connectAttempts: 1 });

	try {
		const hello = await waitFor(() => received.find((message) => message.type === "hello"), "hello");
		assert.equal(hello.type, "hello");
		assert.equal((hello as { version: number }).version, PTY_PROTOCOL_VERSION);
		assert.equal((hello as { token: string }).token, "secret");
		assert.equal((hello as { pid: number }).pid, process.pid);

		api.emit("session_start", {}, ctx);
		const ready = await waitFor(() => received.find((message) => message.type === "ready"), "ready");
		assert.equal((ready as { sessionFile: string }).sessionFile, "/tmp/child.jsonl");
		assert.equal((ready as { model: string }).model, "test/model");

		peer!.write(command("prompt", { message: "Do the work" }));
		await waitFor(() => (api.sent.length > 0 ? api.sent[0] : undefined), "prompt command");
		assert.deepEqual(api.sent[0], { content: "Do the work", options: { expandPromptTemplates: true } });
		const promptResponse = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "p"),
			"prompt response",
		);
		assert.deepEqual((promptResponse as { data: unknown }).data, { disposition: "started" });

		api.emit("message_start", { message: { role: "assistant" } }, ctx);
		api.emit("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" }, usage: { input: 3 } }, ctx);
		api.emit("tool_execution_start", { toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }, ctx);
		api.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "Hello there" }] } }, ctx);
		api.emit("agent_settled", { aborted: false }, ctx);

		const events = await waitFor(() => {
			const found = received.filter((message) => message.type === "event");
			return found.length >= 5 ? found : undefined;
		}, "forwarded events");
		assert.deepEqual(
			events.map((message) => (message as { event: { type: string } }).event.type),
			["message_start", "message_update", "tool_execution_start", "message_end", "agent_settled"],
		);
		assert.equal((events[1] as { event: { assistantMessageEvent: { delta: string } } }).event.assistantMessageEvent.delta, "Hello");

		idle = false;
		peer!.write(command("steer", { message: "Change direction" }));
		const steerResponse = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "s"),
			"steer response",
		);
		assert.deepEqual((steerResponse as { data: unknown }).data, { disposition: "queued" });
		assert.equal(api.sent[1]?.options?.deliverAs, "steer");

		peer!.write(command("get_session_stats"));
		const stats = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "st"),
			"stats response",
		);
		const data = (stats as { data: Record<string, unknown> }).data;
		assert.equal(data.assistantMessages, 1);
		assert.deepEqual(data.tokens, { input: 12, output: 6, cacheRead: 0, cacheWrite: 0, total: 18 });
		assert.deepEqual(data.contextUsage, { tokens: 12, contextWindow: 100, percent: 12 });

		peer!.write(command("get_last_assistant_text"));
		const text = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "lt"),
			"last text response",
		);
		assert.deepEqual((text as { data: unknown }).data, { text: "Hello there" });

		peer!.write(command("get_state"));
		const stateResponse = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "gs"),
			"state response",
		);
		assert.deepEqual((stateResponse as { data: unknown }).data, { isStreaming: true, hasPendingMessages: false });
		pending = true;
		peer!.write(command("get_state"));
		await waitFor(
			() =>
				received.filter((message) => message.type === "response" && (message as { id: string }).id === "gs").length > 1
					? true
					: undefined,
			"second state response",
		);
		const pendingState = received.filter((message) => message.type === "response" && (message as { id: string }).id === "gs").at(-1);
		assert.deepEqual((pendingState as { data: unknown }).data, { isStreaming: true, hasPendingMessages: true });
		pending = false;

		// A guardrail dialog in the child must be visible to the Parent as a wait,
		// not as a silently stuck run.
		api.emit("ui_prompt_start", { reason: "ui_prompt", kind: "confirm", title: "Allow bash?" }, ctx);
		const promptStart = await waitFor(
			() => received.find((message) => message.type === "event" && message.event.type === "ui_prompt_start"),
			"ui prompt start",
		);
		assert.deepEqual((promptStart as { event: unknown }).event, {
			type: "ui_prompt_start",
			kind: "confirm",
			title: "Allow bash?",
		});
		api.emit("ui_prompt_end", {}, ctx);
		await waitFor(
			() => received.find((message) => message.type === "event" && message.event.type === "ui_prompt_end"),
			"ui prompt end",
		);

		peer!.write(command("abort"));
		await waitFor(() => (state.aborted > 0 ? true : undefined), "abort call");

		peer!.write(command("shutdown"));
		await waitFor(() => (state.shutdown > 0 ? true : undefined), "shutdown call");
	} finally {
		bridge.close("test over");
		peer?.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("nested commands reach the child's own UI and answer the Parent", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-control-nested-"));
	const socketPath = path.join(dir, "control.sock");
	const received: ChildToParentMessage[] = [];
	let peer: net.Socket | undefined;
	const server = net.createServer((socket) => {
		peer = socket;
		const decoder = createControlDecoder((message) => {
			if (isChildToParentMessage(message)) received.push(message);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	const api = new FakeApi();
	const calls: string[] = [];
	const unsubscribe = serveNestedControl(api as unknown as ExtensionAPI, {
		async attach(taskId) {
			calls.push(`attach:${taskId}`);
			return { ok: true };
		},
		async detach() {
			calls.push("detach");
			return { ok: true };
		},
		async stop(taskId) {
			calls.push(`stop:${taskId}`);
			return { ok: true };
		},
		async resume(taskId, message) {
			calls.push(`resume:${taskId}:${message}`);
			return { ok: true, data: { taskId, sessionFile: "/sessions/child/sa-kid.jsonl" } };
		},
		setEmbeddedListVisible(visible) {
			calls.push(`list:${visible}`);
		},
	});
	const bridge = startPtyControl(api as unknown as ExtensionAPI, { socketPath, token: "secret", connectAttempts: 1 });
	try {
		await waitFor(() => received.find((message) => message.type === "hello"), "hello");
		api.emit("session_start", {}, context().ctx);
		await waitFor(() => received.find((message) => message.type === "ready"), "ready");

		peer!.write(command("embedded_list", { visible: false }));
		peer!.write(command("nested_attach", { taskId: "sa-kid" }));
		peer!.write(command("nested_stop", { taskId: "sa-kid" }));
		peer!.write(command("nested_resume", { taskId: "sa-kid", message: "check the ADRs" }));
		peer!.write(command("nested_detach"));

		const responses = await waitFor(() => {
			const found = received.filter((message) => message.type === "response");
			return found.length >= 5 ? found : undefined;
		}, "nested responses");
		assert.deepEqual(
			responses.map((message) => (message as { id: string; success: boolean }).id),
			["el", "na", "ns", "nr", "nd"],
		);
		assert.ok(responses.every((message) => (message as { success: boolean }).success));
		assert.deepEqual(
			(responses.find((message) => (message as { id: string }).id === "nr") as { data?: unknown } | undefined)?.data,
			{ taskId: "sa-kid", sessionFile: "/sessions/child/sa-kid.jsonl" },
			"the resumed session is reported back to the Parent",
		);
		assert.deepEqual(calls, ["list:false", "attach:sa-kid", "stop:sa-kid", "resume:sa-kid:check the ADRs", "detach"]);
	} finally {
		unsubscribe();
		bridge.close("test over");
		peer?.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a replacement child session reports readiness again and forgets the old session's text", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-control-session-"));
	const socketPath = path.join(dir, "control.sock");
	const received: ChildToParentMessage[] = [];
	let peer: net.Socket | undefined;
	const server = net.createServer((socket) => {
		peer = socket;
		const decoder = createControlDecoder((message) => {
			if (isChildToParentMessage(message)) received.push(message);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	const api = new FakeApi();
	const first = context({ entries: entries(), sessionFile: "/tmp/first.jsonl", sessionId: "session-1" }).ctx;
	const bridge = startPtyControl(api as unknown as ExtensionAPI, { socketPath, token: "secret", connectAttempts: 1 });

	try {
		await waitFor(() => received.find((message) => message.type === "hello"), "hello");
		api.emit("session_start", { reason: "startup" }, first);
		await waitFor(
			() => received.find((message) => message.type === "ready" && (message as { sessionFile?: string }).sessionFile === "/tmp/first.jsonl"),
			"first ready",
		);

		peer!.write(encodeControlMessage({ type: "get_last_assistant_text", id: "lt1" } as PtyCommand));
		const oldText = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "lt1"),
			"old session text",
		);
		assert.deepEqual((oldText as { data: unknown }).data, { text: "answer" });

		// Pi creates a new extension instance for `/new` and `/resume`, but the
		// bridge itself must also update when a session starts again.
		const replacementEntries = [
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "fresh answer" }] } },
		];
		const second = context({ entries: replacementEntries, sessionFile: "/tmp/second.jsonl", sessionId: "session-2" }).ctx;
		api.emit("session_start", { reason: "new" }, second);
		await waitFor(
			() =>
				received.filter(
					(message) => message.type === "ready" && (message as { sessionFile?: string }).sessionFile === "/tmp/second.jsonl",
				).length > 0
					? true
					: undefined,
			"replacement ready",
		);

		peer!.write(encodeControlMessage({ type: "get_last_assistant_text", id: "lt2" } as PtyCommand));
		const newText = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "lt2"),
			"replacement session text",
		);
		assert.deepEqual((newText as { data: unknown }).data, { text: "fresh answer" });
	} finally {
		bridge.close("test over");
		peer?.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a streaming prompt without a delivery mode is rejected, as in RPC mode", { timeout: 10_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pty-control-stream-"));
	const socketPath = path.join(dir, "control.sock");
	const received: ChildToParentMessage[] = [];
	let peer: net.Socket | undefined;
	const server = net.createServer((socket) => {
		peer = socket;
		const decoder = createControlDecoder((message) => {
			if (isChildToParentMessage(message)) received.push(message);
		});
		socket.on("data", (chunk) => decoder.push(chunk));
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, resolve);
	});

	const api = new FakeApi();
	const { ctx } = context();
	ctx.isIdle = () => false;
	const bridge = startPtyControl(api as unknown as ExtensionAPI, { socketPath, token: "secret", connectAttempts: 1 });

	try {
		await waitFor(() => received.find((message) => message.type === "hello"), "hello");
		api.emit("session_start", {}, ctx);
		await waitFor(() => received.find((message) => message.type === "ready"), "ready");

		peer!.write(command("prompt", { message: "too early" }));
		const rejected = await waitFor(
			() => received.find((message) => message.type === "response" && (message as { id: string }).id === "p"),
			"rejected prompt",
		);
		assert.equal((rejected as { success: boolean }).success, false);
		assert.match((rejected as { error: string }).error, /streamingBehavior/);
		assert.equal(api.sent.length, 0);

		peer!.write(command("prompt", { message: "queued", streamingBehavior: "followUp" }));
		await waitFor(() => (api.sent.length === 1 ? true : undefined), "queued prompt");
		assert.equal(api.sent[0]?.options?.deliverAs, "followUp");
	} finally {
		bridge.close("test over");
		peer?.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("queue pressure sheds mirrored events but never the handshake, ready or a response", () => {
	// The first write (the hello) succeeds; everything after it backpressures until
	// the test emits `drain`, which is when the queue is under real pressure.
	const socket = new FakeControlSocket(1);
	const api = new FakeApi();
	const { ctx } = context({ entries: entries() });
	const bridge = startPtyControl(api as unknown as ExtensionAPI, {
		socketPath: "/tmp/does-not-matter",
		token: "secret",
		connect: () => socket as unknown as net.Socket,
		connectAttempts: 1,
		maxQueuedBytes: 1200,
	});

	try {
		socket.emit("connect");
		assert.equal(bridge.connected, true);

		// These pile up while the socket is not draining.
		for (let index = 0; index < 50; index += 1) {
			api.emit("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `${index}:${"x".repeat(100)}` } }, ctx);
		}
		api.emit("session_start", {}, ctx);
		for (let index = 0; index < 20; index += 1) {
			api.emit("message_update", { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `${index}:${"y".repeat(100)}` } }, ctx);
		}
		// A command reply is critical too, and it is queued behind the events.
		socket.emit("data", Buffer.from(command("ping")));

		socket.release();
		socket.emit("drain");

		const frames = socket.writes.map((frame) => JSON.parse(frame) as { type: string; id?: string });
		assert.equal(frames[0]?.type, "hello", "the handshake is still the first record");
		assert.ok(frames.some((frame) => frame.type === "ready"), "readiness survives queue pressure");
		assert.ok(
			frames.some((frame) => frame.type === "response" && frame.id === "pi"),
			"a command reply is never dropped",
		);
		assert.ok(frames.filter((frame) => frame.type === "event").length < 50, "some mirrored events were shed");
	} finally {
		bridge.close("test over");
	}
});

test("queue pressure preserves lifecycle events and tool completion while shedding incremental updates", () => {
	// The first write (the hello) succeeds; everything after it backpressures until
	// the test emits `drain`, so pressure is real rather than simulated.
	const socket = new FakeControlSocket(1);
	const api = new FakeApi();
	const { ctx } = context({ entries: entries() });
	const bridge = startPtyControl(api as unknown as ExtensionAPI, {
		socketPath: "/tmp/does-not-matter",
		token: "secret",
		connect: () => socket as unknown as net.Socket,
		connectAttempts: 1,
		maxQueuedBytes: 4000,
	});

	try {
		socket.emit("connect");

		// High-volume, superseded state: safe to shed.
		for (let index = 0; index < 40; index += 1) {
			api.emit(
				"message_update",
				{ assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: `${index}:${"x".repeat(200)}` }, usage: { input: index } },
				ctx,
			);
			api.emit(
				"tool_execution_update",
				{ toolCallId: "t1", toolName: "bash", partialResult: { content: [{ type: "text", text: "y".repeat(200) }] } },
				ctx,
			);
		}

		// Low-volume state transitions: losing any of these corrupts the Task.
		api.emit("agent_start", {}, ctx);
		api.emit("message_start", { message: { role: "assistant" } }, ctx);
		api.emit("tool_execution_start", { toolCallId: "t1", toolName: "bash", args: { command: "echo" } }, ctx);
		api.emit(
			"tool_execution_end",
			{ toolCallId: "t1", toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false, durationMs: 5 },
			ctx,
		);
		api.emit("message_end", { message: { role: "assistant", content: [{ type: "text", text: "final" }] } }, ctx);
		api.emit("agent_end", { messages: [], willRetry: false }, ctx);
		api.emit("agent_settled", { aborted: false }, ctx);

		socket.release();
		socket.emit("drain");

		const events = socket.writes
			.map((frame) => JSON.parse(frame) as { type: string; event?: { type: string } })
			.filter((frame) => frame.type === "event")
			.map((frame) => frame.event!.type);
		for (const type of [
			"agent_start",
			"message_start",
			"tool_execution_start",
			"tool_execution_end",
			"message_end",
			"agent_end",
			"agent_settled",
		]) {
			assert.ok(events.includes(type), `${type} survives queue pressure`);
		}
		assert.ok(events.filter((type) => type === "message_update").length < 40, "incremental message updates were shed");
		assert.ok(events.filter((type) => type === "tool_execution_update").length < 40, "incremental tool updates were shed");
		assert.equal(bridge.connected, true, "shedding only superseded updates keeps the channel alive");
	} finally {
		bridge.close("test over");
	}
});

test("queue pressure closes the channel instead of dropping a lifecycle event", () => {
	const socket = new FakeControlSocket(0);
	const api = new FakeApi();
	const { ctx } = context({ entries: entries() });
	const bridge = startPtyControl(api as unknown as ExtensionAPI, {
		socketPath: "/tmp/does-not-matter",
		token: "secret",
		connect: () => socket as unknown as net.Socket,
		connectAttempts: 1,
		maxQueuedBytes: 300,
	});

	try {
		socket.emit("connect");
		for (let index = 0; index < 20 && bridge.connected; index += 1) {
			api.emit("agent_settled", { aborted: false }, ctx);
		}

		assert.equal(bridge.connected, false, "a queue full of critical events fails the channel");
		const frames = socket.writes.map((frame) => JSON.parse(frame) as { type: string; reason?: string });
		assert.equal(frames[0]?.type, "hello", "the handshake was written before the failure");
		assert.equal(frames.filter((frame) => frame.type === "event").length, 0, "no lifecycle event was silently dropped");
		const goodbye = frames.find((frame) => frame.type === "goodbye");
		assert.match(goodbye?.reason ?? "", /critical/i, "the failure is reported before the channel ends");
		assert.equal(socket.ended, true);
	} finally {
		bridge.close("test over");
	}
});

test("a critical frame that cannot be queued closes the channel instead of vanishing", () => {
	const socket = new FakeControlSocket();
	const api = new FakeApi();
	const bridge = startPtyControl(api as unknown as ExtensionAPI, {
		socketPath: "/tmp/does-not-matter",
		token: "secret",
		connect: () => socket as unknown as net.Socket,
		connectAttempts: 1,
		maxQueuedBytes: 64,
	});

	socket.emit("connect");

	assert.equal(bridge.connected, false);
	const types = socket.writes.map((frame) => (JSON.parse(frame) as { type: string }).type);
	assert.equal(types.includes("hello"), false);
	assert.equal(types.includes("goodbye"), true, "the failure is reported before the channel ends");
	assert.equal(socket.ended, true);
});

test("stats and last text read the public session entries without private APIs", () => {
	const { ctx } = context({ entries: entries() });
	const stats = sessionStats(ctx as never);
	assert.equal(stats.userMessages, 1);
	assert.equal(stats.assistantMessages, 1);
	assert.equal(stats.toolCalls, 0);
	assert.equal(stats.totalMessages, 2);
	assert.equal(stats.sessionFile, "/tmp/child.jsonl");
	assert.equal(lastAssistantText(entries()), "answer");
	assert.equal(lastAssistantText([{ type: "message", message: { role: "assistant", content: [] } }]), null);
});

test("event payloads are reduced to the fields the launcher reads", () => {
	assert.deepEqual(toWireEvent("agent_settled", { aborted: true }), { type: "agent_settled", aborted: true });
	assert.deepEqual(toWireEvent("tool_execution_end", { toolCallId: "t", result: { content: [] }, isError: false }), {
		type: "tool_execution_end",
		toolCallId: "t",
		toolName: undefined,
		result: { content: [] },
		isError: false,
		durationMs: undefined,
	});
	assert.equal(toWireEvent("turn_start", {}), undefined);
});

test("message updates are delta-only, and agent_end does not repeat the run", () => {
	const update = toWireEvent("message_update", {
		assistantMessageEvent: {
			type: "text_delta",
			contentIndex: 2,
			delta: "Hi",
			partial: { role: "assistant", content: [{ type: "image", data: "x".repeat(1_000_000), mimeType: "image/png" }] },
		},
		usage: { input: 4, output: 1 },
	});
	assert.deepEqual(update, {
		type: "message_update",
		assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "Hi" },
		usage: { input: 4, output: 1 },
	});

	assert.deepEqual(toWireEvent("agent_end", { messages: [{ role: "assistant", content: "x".repeat(100_000) }], willRetry: false }), {
		type: "agent_end",
		willRetry: false,
	});
	assert.deepEqual(
		toWireEvent("message_start", { message: { role: "user", content: [{ type: "image", data: "x".repeat(100_000) }] } }),
		{ type: "message_start", message: { role: "user" } },
	);
});

test("tool results keep text and replace images too large for a control frame", () => {
	const event = toWireEvent("tool_execution_end", {
		toolCallId: "t1",
		toolName: "read",
		result: {
			content: [
				{ type: "text", text: "ok" },
				{ type: "image", data: "x".repeat(4_000_000), mimeType: "image/png" },
			],
		},
		isError: false,
	});
	assert.ok(event && event.type === "tool_execution_end");
	const content = (event.result as { content: Array<{ type: string; text?: string }> }).content;
	assert.equal(content[0]?.type, "text");
	assert.equal(content[0]?.text, "ok");
	assert.equal(content[1]?.type, "text", "an oversized image becomes text");
	assert.match(content[1]?.text ?? "", /image omitted: image\/png/);

	const small = toWireEvent("tool_execution_end", {
		toolCallId: "t2",
		result: { content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
	});
	assert.ok(small && small.type === "tool_execution_end");
	assert.equal((small.result as { content: Array<{ type: string }> }).content[0]?.type, "image", "a small image is kept");
});

test("a run's images and messages cannot fill the queue and close the channel", () => {
	// The first write (the hello) succeeds; everything after it backpressures
	// until `drain`, so these records really sit in the queue.
	const socket = new FakeControlSocket(1);
	const api = new FakeApi();
	const { ctx } = context({ entries: entries() });
	const bridge = startPtyControl(api as unknown as ExtensionAPI, {
		socketPath: "/tmp/does-not-matter",
		token: "secret",
		connect: () => socket as unknown as net.Socket,
		connectAttempts: 1,
		maxQueuedBytes: 100_000,
	});

	try {
		socket.emit("connect");
		// Larger than the per-image cap, so it must be reduced rather than sent.
		const huge = "x".repeat(4_000_000);
		api.emit("agent_end", { messages: [{ role: "assistant", content: [{ type: "image", data: huge }] }], willRetry: false }, ctx);
		api.emit(
			"tool_execution_end",
			{
				toolCallId: "t1",
				toolName: "read",
				result: { content: [{ type: "image", data: huge, mimeType: "image/png" }, { type: "text", text: "done" }] },
				isError: false,
			},
			ctx,
		);
		api.emit("ui_prompt_start", { kind: "confirm", title: "Allow?" }, ctx);
		api.emit("ui_prompt_end", {}, ctx);

		socket.release();
		socket.emit("drain");

		assert.equal(bridge.connected, true, "the channel survives normally large run state");
		for (const raw of socket.writes) assert.ok(Buffer.byteLength(raw, "utf8") < 100_000, "no record exceeds the queue cap");

		const frames = socket.writes.map((raw) => JSON.parse(raw) as { type: string; event?: { type: string; result?: unknown } });
		const agentEnd = frames.find((frame) => frame.event?.type === "agent_end");
		assert.ok(agentEnd);
		assert.equal("messages" in agentEnd.event!, false, "agent_end never carries the run's messages");

		const toolEnd = frames.find((frame) => frame.event?.type === "tool_execution_end");
		assert.ok(toolEnd);
		const content = (toolEnd.event!.result as { content: Array<{ type: string; text?: string }> }).content;
		assert.match(content[0]?.text ?? "", /image omitted/);
		assert.equal(content[1]?.text, "done");
	} finally {
		bridge.close("test over");
	}
});

test("message_end keeps content indices so final text replaces its streamed block", () => {
	const event = toWireEvent("message_end", {
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "considering" },
				{ type: "text", text: "answer" },
				{ type: "image", data: "x".repeat(4_000_000), mimeType: "image/png" },
			],
		},
	});
	assert.ok(event && event.type === "message_end");
	const content = (event.message as { content: Array<Record<string, unknown>> }).content;
	assert.equal(content.length, 3, "block positions are preserved");
	assert.equal(content[0]?.type, "thinking");
	assert.equal(content[1]?.text, "answer");
	assert.equal(content[2]?.type, "image");
	assert.equal("data" in (content[2] ?? {}), false, "image bytes are omitted");
});
