import type { Task } from "./tasks.ts";

/**
 * Resume a finished nested Task through the child that owns it.
 *
 * A nested Task's registry and session file belong to the child that spawned
 * it, so the root cannot continue it itself: doing so would create a second
 * writer for one transcript and would run at the root's depth, model and
 * working directory instead of the ones the Task recorded. The child is
 * therefore the only authority, and this module is the guard it applies before
 * it launches. Every check is a reason a resume could produce two writers or
 * quietly continue something other than the original Task.
 */

/** What the owner's registry knows about the nested Task. */
export interface NestedResumeTask {
	id: string;
	state: Task["state"];
	/** The session the Task ran in; resuming continues this exact file. */
	sessionFile?: string;
	/** The model the Task actually ran on, reused by the resume. */
	model?: string;
}

export interface NestedResumeHost {
	/** The nested Task from this child's own registry, never the Parent's. */
	task(taskId: string): NestedResumeTask | undefined;
	/** The finished run's process is still alive and may still write the session. */
	processAlive(taskId: string): boolean;
	/** A real Pi TUI is open on that session file and owns it. */
	viewerAlive(taskId: string): boolean;
	/** Continue the Task in the session it already recorded. */
	resume(taskId: string, message: string): { ok: boolean; error?: string };
}

export interface NestedResumeOptions {
	/** How long to wait for a finished run's process to exit. */
	waitMs?: number;
	/** Poll interval while waiting for that exit. */
	pollMs?: number;
	now?(): number;
	sleep?(ms: number): Promise<void>;
}

/** Evidence the Parent reports: which Task, and which session it continued. */
export interface NestedResumeData {
	taskId: string;
	sessionFile?: string;
	model?: string;
}

export interface NestedResumeOutcome {
	ok: boolean;
	error?: string;
	data?: NestedResumeData;
}

export const NESTED_RESUME_ERRORS = {
	missing: "That nested Task is no longer available.",
	live: "That nested Task is already running; resuming it would give its session two writers.",
	noSession: "That nested Task has no saved transcript to resume.",
	empty: "The fresh instruction is empty.",
	viewer: "That nested Task's session is open in a real Pi TUI. Close it before resuming.",
	exiting: "The nested process is still shutting down; resuming it would create a second writer.",
	refused: "The owner could not resume that nested Task.",
} as const;

/**
 * Bounded below the nested-control bridge's five-second answer timeout, so a
 * slow old writer produces this refusal instead of a generic timeout.
 */
const DEFAULT_WAIT_MS = 4_000;
const DEFAULT_POLL_MS = 50;

/**
 * Guard order matters: a structural refusal (gone, live, no session, empty
 * instruction, viewer) is answered immediately, and only a finished Task whose
 * old process may still be flushing waits for that process to exit.
 */
export async function resumeFinishedNestedTask(
	host: NestedResumeHost,
	taskId: string,
	message: string,
	options: NestedResumeOptions = {},
): Promise<NestedResumeOutcome> {
	const task = host.task(taskId);
	if (!task) return { ok: false, error: NESTED_RESUME_ERRORS.missing };
	if (task.state === "running" || task.state === "queued") return { ok: false, error: NESTED_RESUME_ERRORS.live };
	if (!task.sessionFile) return { ok: false, error: NESTED_RESUME_ERRORS.noSession };
	if (!message.trim()) return { ok: false, error: NESTED_RESUME_ERRORS.empty };
	if (host.viewerAlive(taskId)) return { ok: false, error: NESTED_RESUME_ERRORS.viewer };

	// A finished Task settles before its PTY has necessarily exited. The old
	// process is the previous writer, so the resume waits for it and refuses
	// rather than starting beside it.
	if (host.processAlive(taskId) && !(await waitForExit(host, taskId, options))) {
		return { ok: false, error: NESTED_RESUME_ERRORS.exiting };
	}

	const resumed = host.resume(taskId, message);
	if (!resumed.ok) return { ok: false, error: resumed.error ?? NESTED_RESUME_ERRORS.refused };
	return {
		ok: true,
		data: {
			taskId,
			sessionFile: task.sessionFile,
			...(task.model ? { model: task.model } : {}),
		},
	};
}

async function waitForExit(host: NestedResumeHost, taskId: string, options: NestedResumeOptions): Promise<boolean> {
	// Tests inject both, so a fixed wait does not make the suite slow.
	const now = options.now ?? Date.now;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const pollMs = Math.max(1, options.pollMs ?? DEFAULT_POLL_MS);
	const deadline = now() + Math.max(0, options.waitMs ?? DEFAULT_WAIT_MS);
	while (host.processAlive(taskId)) {
		if (now() >= deadline) return false;
		await sleep(pollMs);
	}
	return true;
}
