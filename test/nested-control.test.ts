import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { controlResponse, parseNestedControlRequest, requestNestedControl, serveNestedControl, type NestedControlHost } from "../src/nested-control.ts";
import { nestedTargetKey, parseNestedTargetKey } from "../src/nested-tasks.ts";

class FakeEvents {
	private readonly handlers = new Map<string, Set<(value: unknown) => void>>();

	on(channel: string, handler: (value: unknown) => void): () => void {
		const set = this.handlers.get(channel) ?? new Set();
		set.add(handler);
		this.handlers.set(channel, set);
		return () => set.delete(handler);
	}

	emit(channel: string, value: unknown): void {
		for (const handler of [...(this.handlers.get(channel) ?? [])]) handler(value);
	}
}

function api(): ExtensionAPI {
	return { events: new FakeEvents() } as unknown as ExtensionAPI;
}

function host(overrides: Partial<NestedControlHost> = {}): NestedControlHost {
	return {
		async attach() {
			return { ok: true };
		},
		async detach() {
			return { ok: true };
		},
		async stop() {
			return { ok: true };
		},
		async resume() {
			return { ok: true };
		},
		setEmbeddedListVisible() {},
		...overrides,
	};
}

test("a nested target key names its owner and survives a round trip", () => {
	const key = nestedTargetKey("sa-owner", "sa-child");
	assert.deepEqual(parseNestedTargetKey(key), { holderId: "sa-owner", taskId: "sa-child" });
	assert.equal(parseNestedTargetKey("sa-direct"), undefined);
	assert.equal(parseNestedTargetKey("nested:missing-separator"), undefined);
});

test("nested control accepts only known actions and argument shapes", () => {
	assert.deepEqual(parseNestedControlRequest({ id: "1", action: "attach", taskId: "sa-kid" }), {
		id: "1",
		action: "attach",
		taskId: "sa-kid",
	});
	assert.equal(parseNestedControlRequest({ id: "1", action: "delete" }), undefined);
	assert.equal(parseNestedControlRequest({ id: "1", action: "attach", taskId: 3 }), undefined);
	assert.equal(parseNestedControlRequest({ id: "1", action: "embedded-list", visible: "yes" }), undefined);
	assert.deepEqual(parseNestedControlRequest({ id: "2", action: "resume", taskId: "sa-kid", message: "again" }), {
		id: "2",
		action: "resume",
		taskId: "sa-kid",
		message: "again",
	});
	assert.equal(parseNestedControlRequest({ id: "2", action: "resume", taskId: "sa-kid", message: 7 }), undefined);
});

test("a resume request carries the fresh instruction to the owner and its evidence back", async () => {
	const pi = api();
	const received: string[] = [];
	const unsubscribe = serveNestedControl(
		pi,
		host({
			async resume(taskId, message) {
				received.push(`${taskId}:${message}`);
				return { ok: true, data: { taskId, sessionFile: "/sessions/child/sa-kid.jsonl" } };
			},
		}),
	);
	try {
		assert.deepEqual(await requestNestedControl(pi, { action: "resume", taskId: "sa-kid", message: "check the ADRs" }), {
			ok: true,
			data: { taskId: "sa-kid", sessionFile: "/sessions/child/sa-kid.jsonl" },
		});
		assert.deepEqual(received, ["sa-kid:check the ADRs"]);
	} finally {
		unsubscribe();
	}
});

test("a refused resume stays refused, and a control response only carries data on success", async () => {
	const pi = api();
	const unsubscribe = serveNestedControl(
		pi,
		host({
			async resume() {
				return { ok: false, error: "That nested Task is already running; resuming it would give its session two writers." };
			},
		}),
	);
	try {
		assert.deepEqual(await requestNestedControl(pi, { action: "resume", taskId: "sa-kid", message: "again" }), {
			ok: false,
			error: "That nested Task is already running; resuming it would give its session two writers.",
		});
	} finally {
		unsubscribe();
	}
	assert.deepEqual(controlResponse({ ok: true, data: { taskId: "sa-kid" } }), { success: true, data: { taskId: "sa-kid" } });
	assert.deepEqual(controlResponse({ ok: true }), { success: true });
	assert.deepEqual(controlResponse({ ok: false, error: "nope" }), { success: false, error: "nope" });
});

test("the child host receives attach, detach, stop and list visibility requests", async () => {
	const calls: string[] = [];
	const pi = api();
	const unsubscribe = serveNestedControl(
		pi,
		host({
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
			setEmbeddedListVisible(visible) {
				calls.push(`list:${visible}`);
			},
		}),
	);
	try {
		assert.deepEqual(await requestNestedControl(pi, { action: "attach", taskId: "sa-kid" }), { ok: true });
		assert.deepEqual(await requestNestedControl(pi, { action: "detach" }), { ok: true });
		assert.deepEqual(await requestNestedControl(pi, { action: "stop", taskId: "sa-kid" }), { ok: true });
		assert.deepEqual(await requestNestedControl(pi, { action: "embedded-list", visible: false }), { ok: true });
		assert.deepEqual(calls, ["attach:sa-kid", "detach", "stop:sa-kid", "list:false"]);
	} finally {
		unsubscribe();
	}
});

test("a host refusal becomes a refusal, and a missing event bus fails closed", async () => {
	const pi = api();
	const unsubscribe = serveNestedControl(
		pi,
		host({
			async attach() {
				return { ok: false, error: "That nested Task is gone." };
			},
		}),
	);
	try {
		assert.deepEqual(await requestNestedControl(pi, { action: "attach", taskId: "sa-kid" }), {
			ok: false,
			error: "That nested Task is gone.",
		});
	} finally {
		unsubscribe();
	}
	const bare = { events: undefined } as unknown as ExtensionAPI;
	assert.equal((await requestNestedControl(bare, { action: "attach", taskId: "sa-kid" })).ok, false);
});
