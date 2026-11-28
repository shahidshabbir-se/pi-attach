import type { TerminalState } from "./tasks.ts";

/** What a Task's environment reports back when it is released. */
export interface EnvironmentOutcome {
	/** Lines appended to the Delivery, so the Parent knows where the work is. */
	note: string[];
}

/**
 * Where a Task runs. The registry creates one per launch and releases it once,
 * when the Task reaches a terminal state. v1 has one implementation; a git
 * worktree is the other, and both report through the same two methods.
 */
export interface TaskEnvironment {
	kind: "inherit" | "worktree";
	/** The child's working directory. */
	cwd: string;
	/** Set for worktrees. */
	branch?: string;
	describe(): { cwd: string; branch?: string };
	/** Called after the child is gone, before the Delivery is built. Never throws. */
	release(outcome: TerminalState): EnvironmentOutcome;
}

/** The Parent's own directory: nothing to create, nothing to clean up. */
export function inheritEnvironment(cwd: string, note: string[] = []): TaskEnvironment {
	return {
		kind: "inherit",
		cwd,
		describe: () => ({ cwd }),
		release: () => ({ note }),
	};
}
