/**
 * The single terminal handoff slot.
 *
 * Pi can give the terminal to one child at a time. This class owns that one
 * slot for the attach flow: a reservation is synchronous, so two Enter presses
 * in the same tick cannot open two views over one PTY, and it takes a hold for
 * as long as the view owns the screen. The hold is what tells the PTY runtime
 * not to stop the child when the Task settles while the user is attached.
 *
 * The caller creates and owns the view; this object only decides whether a
 * handoff may start, and releases the mirror once a finished Task's view has
 * returned.
 */

export interface HandoffSession {
	readonly alive: boolean;
}

export interface TerminalHandoffOptions {
	/** The live mirror for a Task, if its PTY child is still running. */
	sessionFor(taskId: string): HandoffSession | undefined;
	/** Keep the child alive across settlement while the terminal is attached. */
	hold(taskId: string): () => void;
	/** Release the mirror of a Task that has finished while attached. */
	release(taskId: string): void;
	/** Whether the Task is still live; a finished Task must not keep its mirror. */
	isRunning(taskId: string): boolean;
}

export type HandoffReservation = "reserved" | "busy" | "unavailable";

export class TerminalHandoff {
	private readonly options: TerminalHandoffOptions;
	private active: { taskId: string; releaseHold: () => void } | undefined;

	constructor(options: TerminalHandoffOptions) {
		this.options = options;
	}

	/** True while a handoff owns (or is about to own) the terminal. */
	get busy(): boolean {
		return this.active !== undefined;
	}

	get taskId(): string | undefined {
		return this.active?.taskId;
	}

	/**
	 * Take the slot before any await. `busy` means another handoff already owns
	 * the terminal and the caller must not fall back to a view; `unavailable`
	 * means this Task has no live PTY child to hand off to.
	 */
	reserve(taskId: string): HandoffReservation {
		if (this.active) return "busy";
		const session = this.options.sessionFor(taskId);
		if (!session?.alive || !this.options.isRunning(taskId)) return "unavailable";
		const releaseHold = this.options.hold(taskId);
		this.active = { taskId, releaseHold };
		return "reserved";
	}

	/**
	 * Reserve the terminal for a finished Task whose real Pi TUI is reopened
	 * from its session file. There is no live child to hold yet: the caller
	 * spawns a viewer after the reservation, and must close it before `finish`.
	 * A caller that cannot open the viewer returns it by calling `finish`.
	 */
	reserveFinished(taskId: string): HandoffReservation {
		if (this.active) return "busy";
		this.active = { taskId, releaseHold: () => {} };
		return "reserved";
	}

	/**
	 * Give the slot back after the view has returned. Idempotent: the finally
	 * path and a shutdown can both call it.
	 */
	finish(taskId: string): void {
		const active = this.active;
		if (!active || active.taskId !== taskId) return;
		this.active = undefined;
		active.releaseHold();

		// The Task may have settled (or its child exited) while the view owned
		// the screen; no later terminal callback will release the mirror then.
		const session = this.options.sessionFor(taskId);
		if (session && (!session.alive || !this.options.isRunning(taskId))) this.options.release(taskId);
	}

	/** Drop the slot without touching the runtime (the caller disposes it). */
	clear(): void {
		const active = this.active;
		this.active = undefined;
		active?.releaseHold();
	}
}
