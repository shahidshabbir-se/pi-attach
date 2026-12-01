/**
 * Serializes Attach requests for the one child view the Parent can show.
 *
 * While an inline child is open the Parent transcript and Agent List stay
 * visible, so the user can pick another Task without returning to main first.
 * That second Attach must close the current view and open the next one: it is
 * a switch, not a second handoff, and the child that was left keeps running.
 *
 * A later request supersedes one that is still waiting, so rapid clicks cannot
 * queue a chain of views. `open` owns the view lifetime: its promise resolves
 * only after the view has released the terminal and its input listeners.
 */

import { Key, matchesKey } from "@earendil-works/pi-tui";

import { isKeyRelease } from "./keys.ts";

/**
 * Esc in the inline child view returns to the Parent. In Agent List mode the
 * same key gives the arrows back to the child, matching the list's own Esc.
 * A Kitty release event must not trigger the return a second time.
 */
export function isCompositeEscape(data: string, navMode: boolean): boolean {
	return !navMode && !isKeyRelease(data) && matchesKey(data, Key.escape);
}

/** A Task state that can no longer justify holding an inline child open. */
export function isFinishedTaskState(state: string): boolean {
	return state !== "running" && state !== "queued";
}

/**
 * What Esc means while the child, not the Agent List, owns input.
 *
 * Claude stops the focused agent. That is destructive, so a child dialog (or a
 * running turn's "esc to interrupt") gets the key first: its own Escape handler
 * must never become a Task stop. A finished viewer just closes.
 */
export function focusedChildEscapeAction(
	state: string | undefined,
	dismissibleOverlay: boolean,
	explicitDialog = false,
): "stop" | "close" | "forward" {
	// A real dialog or picker owns the key in any view, including a finished
	// viewer reopened on a session. `esc to interrupt` only belongs to a live
	// turn; a finished viewer's startup help must not pin Escape forever.
	if (explicitDialog) return "forward";
	if (state === "running" || state === "queued") return dismissibleOverlay ? "forward" : "stop";
	return "close";
}

/**
 * Whether a registry update means the inline view's own Task has settled.
 * Updates for another Task must not close the view the user is looking at.
 */
export function shouldCloseInlineView(
	viewedTaskId: string | undefined,
	changed: { id: string; state: string } | undefined,
): boolean {
	return Boolean(viewedTaskId && changed && changed.id === viewedTaskId && isFinishedTaskState(changed.state));
}

export interface AttachSwitchHost {
	/** The Task whose inline view currently owns the child slot. */
	inlineTaskId(): string | undefined;
	/**
	 * Ask the current (or still-opening) inline view to close. Its pending
	 * Attach promise performs the teardown; this call must be idempotent.
	 */
	closeInline(): void;
}

export class AttachSwitch {
	private readonly host: AttachSwitchHost;
	private pending: Promise<void> | undefined;
	private pendingTaskId: string | undefined;
	private ticket = 0;

	constructor(host: AttachSwitchHost) {
		this.host = host;
	}

	/** The Task whose Attach is still in flight, if any. */
	get attaching(): string | undefined {
		return this.pendingTaskId;
	}

	/**
	 * Attach `taskId`, closing the current inline view first when it shows a
	 * different Task. The returned promise settles when this request's view
	 * finishes, or immediately when it was superseded by a later request.
	 */
	request(taskId: string, open: () => Promise<void>): Promise<void> {
		const previous = this.pending;
		const previousTaskId = this.pendingTaskId;
		const ticket = ++this.ticket;

		// Clicking the row already on screen is not a switch and must not touch
		// the live child or its input.
		if (!previous && this.host.inlineTaskId() === taskId) return Promise.resolve();
		if (previous && previousTaskId === taskId) return previous;

		// The current view may have been opened by `previous`; close it now so
		// that request can settle and release its handoff slot for this one.
		// When the view is still opening, the host remembers the close request.
		if (previous || this.host.inlineTaskId() !== undefined) this.host.closeInline();

		const run = (async () => {
			if (previous) {
				await previous.catch(() => undefined);
				if (ticket !== this.ticket) return;
			}
			if (ticket !== this.ticket) return;
			if (this.host.inlineTaskId() === taskId) return;
			await open();
		})();
		let tracked: Promise<void>;
		tracked = run.finally(() => {
			if (this.pending === tracked) {
				this.pending = undefined;
				this.pendingTaskId = undefined;
			}
		});
		this.pending = tracked;
		this.pendingTaskId = taskId;
		return tracked;
	}
}
