/**
 * Decides when a turn boundary is really the end of a Task.
 *
 * A child that delegated is not finished when its first turn ends: its nested
 * Tasks deliver into its own session as follow-ups, and only those turns carry
 * the child's real answer. A timer alone cannot decide this. The delivery can
 * start after the grace period, and a timer armed by the previous turn would
 * then settle the Task with that turn's partial text while the follow-up is
 * still streaming.
 *
 * This gate watches the three independent signals Pi gives a launcher:
 *
 * - the run lifecycle (`agent_start` / `agent_settled`), which cancels a stale
 *   settlement and identifies which run a settle event belongs to;
 * - the child's own control status (`isStreaming`, pending messages), which
 *   catches a delivery that is running or queued but has not reached the
 *   ledger yet;
 * - the nested ledger, which catches a Task that is still running.
 *
 * The timer remains only as a watchdog for a delivery that has not arrived
 * yet, and every watchdog fire is confirmed against the other two signals
 * before the Delivery is emitted.
 */

export interface NestedSettleStatus {
	/** The child's agent run is streaming. */
	running: boolean;
	/** A delivery is queued and has not started its run yet. */
	pending: boolean;
}

export interface NestedSettleHost {
	/** Running or queued nested Tasks in the child's published ledger. */
	liveNestedTasks(): number;
	/** True once this launch has stopped or already settled. */
	closed(): boolean;
	/** Current run generation; every `agent_start` increments it. */
	generation(): number;
	/** True between `agent_start` and `agent_end`. */
	running(): boolean;
	/** Ask the child for control status; `undefined` when it cannot answer. */
	status(): Promise<NestedSettleStatus | undefined>;
	/**
	 * Report the Delivery. Resolves `false` when a race cancelled the
	 * settlement, so the gate keeps watching instead of truncating.
	 */
	settle(aborted: boolean): Promise<boolean>;
	emitActivity(text: string): void;
}

export interface NestedSettleOptions {
	/** Grace before trusting a turn boundary that has no live nested Tasks. */
	graceMs?: number;
	/** How often the hold watchdog refreshes its activity line. */
	holdIntervalMs?: number;
	/** A child that never delivers must not wedge the Task forever. */
	holdLimitMs?: number;
	now?(): number;
}

export class NestedSettleGate {
	private settleTimer: ReturnType<typeof setTimeout> | undefined;
	private holdTimer: ReturnType<typeof setInterval> | undefined;
	private heldForNested = false;
	private holdGeneration = -1;
	private lastAborted = false;
	private checking = false;
	private again = false;
	private waitingSince = 0;
	private disposed = false;

	private readonly host: NestedSettleHost;
	private readonly options: NestedSettleOptions;

	constructor(host: NestedSettleHost, options: NestedSettleOptions = {}) {
		this.host = host;
		this.options = options;
	}

	private get graceMs(): number {
		return this.options.graceMs ?? 600;
	}

	private get holdIntervalMs(): number {
		return this.options.holdIntervalMs ?? 1000;
	}

	private get holdLimitMs(): number {
		return this.options.holdLimitMs ?? 10 * 60_000;
	}

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}

	/**
	 * A new run began. Its `agent_settled` is the next authority; leaving a
	 * timer armed here is exactly the truncation this gate exists to prevent.
	 */
	runStarted(): void {
		this.cancelSettleTimer();
		this.again = false;
		this.waitingSince = 0;
	}

	/** The child reported a turn boundary. */
	agentSettled(aborted: boolean): void {
		if (this.disposed || this.host.closed()) return;
		this.lastAborted = aborted;

		const live = this.host.liveNestedTasks();
		if (live > 0) {
			this.hold(live);
			return;
		}

		// After holding, a later turn is the nested delivery. Its own
		// agent_settled is authoritative, but confirm with the child before
		// emitting: a second delivery may already be queued.
		const followUpEnded = this.heldForNested && this.host.generation() > this.holdGeneration;
		this.scheduleCheck(aborted, followUpEnded ? 0 : this.graceMs);
	}

	dispose(): void {
		this.disposed = true;
		this.cancelSettleTimer();
		this.cancelHoldTimer();
	}

	private hold(live: number): void {
		this.cancelSettleTimer();
		this.heldForNested = true;
		this.holdGeneration = this.host.generation();
		if (this.waitingSince === 0) this.waitingSince = this.now();
		this.emitWaiting(live);
		this.holdTimer ??= setInterval(() => this.watchHold(), this.holdIntervalMs);
	}

	private watchHold(): void {
		if (this.disposed || this.host.closed()) {
			this.cancelHoldTimer();
			return;
		}

		const live = this.host.liveNestedTasks();
		if (live > 0) {
			this.emitWaiting(live);
		} else if (!this.host.running()) {
			// The nested Tasks are done, and no follow-up run is streaming. Its
			// delivery should be queued or about to start; confirm before settling
			// instead of waiting for an event that may never come.
			this.cancelHoldTimer();
			this.scheduleCheck(this.lastAborted, this.graceMs);
		}

		if (this.waitingSince !== 0 && this.now() - this.waitingSince > this.holdLimitMs) {
			this.forceSettle();
		}
	}

	private emitWaiting(live: number): void {
		this.host.emitActivity(`waiting for ${live} nested task${live === 1 ? "" : "s"}`);
	}

	/**
	 * Arm one confirmation. An earlier grace timer wins over a later one, but
	 * an immediate confirmation replaces it: that is a nested delivery ending,
	 * not a fresh guess.
	 */
	private scheduleCheck(aborted: boolean, delayMs: number): void {
		if (this.disposed || this.host.closed()) return;
		if (this.checking) {
			this.again = true;
			return;
		}
		if (this.settleTimer) {
			if (delayMs > 0) return;
			this.cancelSettleTimer();
		}
		this.settleTimer = setTimeout(() => {
			this.settleTimer = undefined;
			// A watchdog must never become an unhandled rejection: the launcher's
			// exit path still reports a child that cannot answer.
			void this.check(aborted).catch(() => undefined);
		}, delayMs);
		this.settleTimer.unref?.();
	}

	private async check(aborted: boolean): Promise<void> {
		if (this.disposed || this.host.closed()) return;

		// A fresh look at the ledger can turn a grace timer into a hold. This is
		// the stale-ledger transition: the nested Task started before the last
		// ledger write but is still running.
		const live = this.host.liveNestedTasks();
		if (live > 0) {
			this.hold(live);
			return;
		}

		// A run that starts while status is in flight owns the next decision.
		const generation = this.host.generation();
		this.checking = true;
		try {
			const status = await this.host.status();
			if (this.disposed || this.host.closed()) return;

			if (this.host.generation() !== generation || this.host.running()) {
				// A follow-up began while we asked. Do not settle with the previous
				// turn's text; its agent_settled decides.
				return;
			}
			const stillNested = this.host.liveNestedTasks();
			if (stillNested > 0) {
				this.hold(stillNested);
				return;
			}
			if (status?.running || status?.pending) {
				// The delivery is running or queued. agent_start/agent_settled remain
				// the real triggers; this is only a watchdog.
				this.rearm(aborted);
				return;
			}

			const settled = await this.host.settle(aborted);
			if (!settled && !this.disposed && !this.host.closed()) this.rearm(aborted);
		} finally {
			this.checking = false;
			if (this.again && !this.disposed && !this.host.closed()) {
				this.again = false;
				this.scheduleCheck(this.lastAborted, this.graceMs);
			}
		}
	}

	private rearm(aborted: boolean): void {
		if (this.waitingSince === 0) this.waitingSince = this.now();
		if (this.waitingSince !== 0 && this.now() - this.waitingSince > this.holdLimitMs) {
			this.forceSettle();
			return;
		}
		this.scheduleCheck(aborted, this.graceMs);
	}

	/** The safety valve: stop watching and report whatever the child produced. */
	private forceSettle(): void {
		if (this.disposed || this.host.closed()) return;
		this.dispose();
		void this.host.settle(this.lastAborted).catch(() => undefined);
	}

	private cancelSettleTimer(): void {
		if (this.settleTimer) clearTimeout(this.settleTimer);
		this.settleTimer = undefined;
	}

	private cancelHoldTimer(): void {
		if (this.holdTimer) clearInterval(this.holdTimer);
		this.holdTimer = undefined;
	}
}
