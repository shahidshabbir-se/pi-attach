import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LedgerCache, ledgerPath, readLedger, writeLedger } from "../src/ledger.ts";

const ledger = (tasks: number) => ({
	taskId: "sa-parent",
	depth: 1,
	updatedAt: Date.now(),
	tasks: Array.from({ length: tasks }, (_, index) => ({
		id: `sa-kid${index}`,
		agent: "Explore",
		name: `kid ${index}`,
		state: "running" as const,
	})),
});

test("a ledger round-trips, and lands where the Parent expects it", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-ledger-"));
	try {
		const file = ledgerPath(dir, "sa-parent");
		assert.equal(file, join(dir, "ledgers", "sa-parent.json"), "the Parent computes the same path the child writes");
		writeLedger(file, ledger(2));
		assert.equal(readLedger(file)?.tasks.length, 2);
		assert.equal(readLedger(join(dir, "missing.json")), undefined);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("broken ledgers are ignored rather than thrown", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-ledger-bad-"));
	try {
		const file = join(dir, "bad.json");
		writeFileSync(file, "{ not json");
		assert.equal(readLedger(file), undefined);
		writeFileSync(file, JSON.stringify({ tasks: "nope" }));
		assert.equal(readLedger(file), undefined);
		writeLedger(join(dir, "no-such-dir", "x.json"), ledger(1));
		assert.equal(readLedger(join(dir, "no-such-dir", "x.json"))?.tasks.length, 1, "missing directories are created");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the cache re-reads only when the file changes", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-attach-ledger-cache-"));
	try {
		const file = join(dir, "sa.json");
		writeLedger(file, ledger(1));
		const cache = new LedgerCache();
		assert.equal(cache.get(file)?.tasks.length, 1);
		writeLedger(file, ledger(3));
		assert.equal(cache.get(file)?.tasks.length, 3, "a rewrite is picked up");
		rmSync(file);
		assert.equal(cache.get(file), undefined, "a deleted ledger stops showing rows");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a ledger says which Task the child shows, and a missing view means its own main", async () => {
	const { isLiveLedgerTask, ledgerView } = await import("../src/ledger.ts");
	const base = ledger(2);
	assert.deepEqual(ledgerView(undefined), { known: false }, "no ledger is not evidence of no view");
	assert.deepEqual(ledgerView(base), { known: true }, "a ledger without viewing means the child shows itself");

	const viewing = { ...base, viewing: "sa-kid1" };
	assert.equal(ledgerView(viewing).known, true);
	assert.equal(ledgerView(viewing).id, "sa-kid1");
	assert.equal(ledgerView(viewing).task?.name, "kid 1");
	assert.equal(isLiveLedgerTask(ledgerView(viewing).task), true);

	const vanished = { ...base, viewing: "sa-gone" };
	assert.equal(ledgerView(vanished).id, "sa-gone", "a vanished view id is still reported");
	assert.equal(ledgerView(vanished).task, undefined);
	assert.equal(isLiveLedgerTask(ledgerView(vanished).task), false);
	assert.equal(isLiveLedgerTask({ ...base.tasks[0]!, state: "stopped" }), false);
});
