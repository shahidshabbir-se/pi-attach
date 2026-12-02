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
	/**
	 * The Task this child currently shows in its own composite view, if any.
	 * The Parent uses it to follow a nested view the child opened itself; the
	 * field is absent when the child is showing its own main session.
	 */
	viewing?: string;
}

/** Whether a ledger row still represents a Task that can be stopped or attached. */
export function isLiveLedgerTask(task: LedgerTask | undefined): boolean {
	return task?.state === "running" || task?.state === "queued";
}

/**
 * The Task a child says it is viewing. An id that has disappeared from the
 * Task list is still returned as a view id, so a Parent can refuse to stop the
 * owner by mistake; only a ledger with no `viewing` field means "its own main".
 */
export function ledgerView(ledger: Ledger | undefined): { known: boolean; id?: string; task?: LedgerTask } {
	if (!ledger) return { known: false };
	const id = typeof ledger.viewing === "string" && ledger.viewing ? ledger.viewing : undefined;
	if (!id) return { known: true };
	return { known: true, id, task: ledger.tasks.find((task) => task.id === id) };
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
	private readonly entries = new Map<string, { mtimeMs: number; size: number; ino: number; ledger?: Ledger }>();

	get(file: string): Ledger | undefined {
		let stat: fs.Stats;
		try {
			stat = fs.statSync(file);
		} catch {
			this.entries.delete(file);
			return undefined;
		}
		const cached = this.entries.get(file);
		// The atomic replace gives every ledger write a new inode. Size and
		// mtime alone can miss a rewrite that lands in the same millisecond,
		// which would leave the Parent following a nested view that has moved.
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.ino === stat.ino) {
			return cached.ledger;
		}
		const ledger = readLedger(file);
		this.entries.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino, ledger });
		return ledger;
	}

	clear(): void {
		this.entries.clear();
	}
}
