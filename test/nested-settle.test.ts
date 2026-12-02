import assert from "node:assert/strict";
import { test } from "node:test";
import { NestedSettleGate, type NestedSettleHost, type NestedSettleStatus } from "../src/nested-settle.ts";

/**
 * A launcher-shaped host with no timers of its own: the gate's real timers and
 * the shared run/ledger/status fields drive every transition.
 */
class FakeHost implements NestedSettleHost {
	live = 0;
	gen = 0;
	isRunning = false;
	closedFlag = false;
	statusValue: NestedSettleStatus | undefined = { running: false, pending: false };
	readonly activities: string[] = [];
	readonly settlements: Array<{ aborted: boolean; generation: number }> = [];
	/** Fail this many settle attempts before accepting one. */
	failSettles = 0;
	settleAttempts = 0;

	liveNestedTasks(): number {
		return this.live;
	}

	closed(): boolean {
		return this.closedFlag;
	}

	generation(): number {
		return this.gen;
	}

	running(): boolean {
		return this.isRunning;
	}

	async status(): Promise<NestedSettleStatus | undefined> {
		return this.statusValue;
	}

	async settle(aborted: boolean): Promise<boolean> {
		if (this.closedFlag) return false;
		this.settleAttempts += 1;
		if (this.failSettles > 0) {
			this.failSettles -= 1;
			return false;
		}
		this.settlements.push({ aborted, generation: this.gen });
		this.closedFlag = true;
		return true;
	}

	emitActivity(text: string): void {
		this.activities.push(text);
	}

	startRun(): void {
		this.gen += 1;
		this.isRunning = true;
	}

	endRun(): void {
		this.isRunning = false;
	}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read: () => boolean, label: string, timeoutMs = 2000): Promise<void> {
	const started = Date.now();
	while (!read()) {
		if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
		await sleep(5);
	}
}

function gateFor(host: FakeHost, options: { graceMs?: number; holdIntervalMs?: number; holdLimitMs?: number } = {}): NestedSettleGate {
	return new NestedSettleGate(host, { graceMs: 30, holdIntervalMs: 10, holdLimitMs: 10_000, ...options });
}

test("a follow-up that starts inside the grace cancels the previous turn's settlement", async () => {
	const host = new FakeHost();
	const gate = gateFor(host);
	gate.agentSettled(false);
	await sleep(5);
	host.startRun();
	gate.runStarted();
	await sleep(80);
	assert.equal(host.settlements.length, 0, "the cancelled grace timer never settles");

	host.endRun();
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the follow-up's settlement");
	assert.deepEqual(host.settlements, [{ aborted: false, generation: 1 }]);
	gate.dispose();
});

test("a queued delivery reported by status blocks settlement until its run ends", async () => {
	const host = new FakeHost();
	host.statusValue = { running: false, pending: true };
	const gate = gateFor(host);
	gate.agentSettled(false);
	await sleep(120);
	assert.equal(host.settlements.length, 0, "several grace periods do not settle a pending delivery");

	host.statusValue = { running: false, pending: false };
	host.startRun();
	gate.runStarted();
	await sleep(80);
	assert.equal(host.settlements.length, 0, "a streaming run is never settled");

	host.endRun();
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the queued delivery's settlement");
	assert.equal(host.settlements.length, 1);
	assert.equal(host.settlements[0]!.generation, 1);
	gate.dispose();
});

test("a nested Task that appears during the grace becomes a hold instead of a bare return", async () => {
	const host = new FakeHost();
	const gate = gateFor(host);
	gate.agentSettled(false);
	await sleep(5);
	// Ledger lag: the nested Task started before the previous write landed.
	host.live = 1;
	await sleep(60);
	assert.equal(host.settlements.length, 0);
	assert.ok(host.activities.some((text) => /waiting for 1 nested task/.test(text)), "the late hold is visible");

	host.live = 0;
	host.startRun();
	gate.runStarted();
	host.endRun();
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "settlement after the late delivery");
	assert.equal(host.settlements.length, 1);
	gate.dispose();
});

test("a held nested delivery settles once after its follow-up turn ends", async () => {
	const host = new FakeHost();
	host.live = 1;
	const gate = gateFor(host);
	gate.agentSettled(false);
	assert.ok(host.activities.some((text) => /waiting for 1 nested task/.test(text)));

	host.live = 0;
	host.startRun();
	gate.runStarted();
	host.endRun();
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the held delivery");
	assert.equal(host.settlements.length, 1);
	assert.equal(host.settlements[0]!.generation, 1);
	gate.dispose();
});

test("a second queued delivery after a held follow-up keeps the Task open", async () => {
	const host = new FakeHost();
	host.live = 1;
	const gate = gateFor(host);
	gate.agentSettled(false);

	host.live = 0;
	host.startRun();
	gate.runStarted();
	host.endRun();
	// The follow-up ended, but another nested delivery is already queued.
	host.statusValue = { running: false, pending: true };
	gate.agentSettled(false);
	await sleep(100);
	assert.equal(host.settlements.length, 0, "the second delivery is not truncated away");

	host.statusValue = { running: false, pending: false };
	host.startRun();
	gate.runStarted();
	host.endRun();
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the second delivery's settlement");
	assert.equal(host.settlements.length, 1);
	assert.equal(host.settlements[0]!.generation, 2);
	gate.dispose();
});

test("a settlement that loses a race is retried rather than reported early", async () => {
	const host = new FakeHost();
	host.failSettles = 1;
	const gate = gateFor(host);
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the retried settlement");
	assert.equal(host.settleAttempts, 2, "the first attempt was cancelled by the follow-up");
	assert.equal(host.settlements.length, 1);
	gate.dispose();
});

test("a held child that never delivers is settled by the watchdog cap", async () => {
	const host = new FakeHost();
	host.live = 1;
	const gate = gateFor(host, { holdIntervalMs: 10, holdLimitMs: 60 });
	gate.agentSettled(false);
	await until(() => host.settlements.length > 0, "the cap's settlement");
	assert.equal(host.settlements.length, 1);
	gate.dispose();
});

test("disposing the gate cancels every pending timer", async () => {
	const host = new FakeHost();
	const gate = gateFor(host);
	gate.agentSettled(false);
	gate.dispose();
	await sleep(80);
	assert.equal(host.settlements.length, 0);
});
