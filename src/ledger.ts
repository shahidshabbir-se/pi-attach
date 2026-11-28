import * as fs from "node:fs";
import * as path from "node:path";
import type { TaskState } from "./tasks.ts";

/**
 * A child's own Task list, published so its Parent can draw nested rows.
 * Files are the only channel between the two processes, so the format stays
 * small and is replaced atomically on every change.
 */
export interface LedgerTask {
	id: string;
	agent: string;
	name: string;
	state: TaskState;
	startedAt?: number;
	endedAt?: number;
	tokens?: number;
	branch?: string;
}

export interface Ledger {
	taskId: string;
	depth: number;
	updatedAt: number;
	tasks: LedgerTask[];
}

/** Where a Parent expects to find the ledger of the Task it launched. */
export function ledgerPath(sessionDir: string, taskId: string): string {
	return path.join(sessionDir, "ledgers", `${taskId}.json`);
}

export function writeLedger(file: string, ledger: Ledger): void {
	try {
		fs.mkdirSync(path.dirname(file), { recursive: true });
		const temporary = `${file}.${process.pid}.tmp`;
		fs.writeFileSync(temporary, JSON.stringify(ledger), { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(temporary, file);
	} catch {
		// A ledger is presentation only; failing to write one must never break a Task.
	}
}

export function readLedger(file: string): Ledger | undefined {
	try {
		const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as Ledger;
		if (!Array.isArray(parsed.tasks)) return undefined;
		return parsed;
	} catch {
		return undefined;
	}
}

/** Reads each ledger at most once per change, so a repaint is not a disk scan. */
export class LedgerCache {
	private readonly entries = new Map<string, { mtimeMs: number; size: number; ledger?: Ledger }>();

	get(file: string): Ledger | undefined {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			this.entries.delete(file);
			return undefined;
		}
		const cached = this.entries.get(file);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.ledger;
		const ledger = readLedger(file);
		this.entries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ledger });
		return ledger;
	}

	clear(): void {
		this.entries.clear();
	}
}
