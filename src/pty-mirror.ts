/**
 * A headless mirror of a child terminal.
 *
 * While a real `pi` child owns a PTY its output is also parsed here. The mirror
 * is what makes detach/reattach safe: the child never has to redraw, and the
 * parent can repaint the exact live screen when it takes the terminal back.
 *
 * The screen itself is injected (`MirrorScreen`) so this module has no native
 * or third-party dependency. `createXtermMirror()` wires in `@xterm/headless`
 * and `@xterm/addon-serialize` when they are installed. Mode/query tracking is
 * deliberately independent of the emulator: the child negotiated those once
 * with the *previous* terminal owner and will not negotiate them again.
 */

import { createRequire } from "node:module";

export interface TerminalSize {
	cols: number;
	rows: number;
}

/** The slice of a headless terminal emulator the mirror needs. */
export interface MirrorScreen {
	/** Feed bytes to the emulator. `callback` fires once they have been parsed. */
	write(data: string, callback?: () => void): void;
	resize(cols: number, rows: number): void;
	/** Serialize the active screen. Modes are replayed by `PtyMirror`, not here. */
	serialize(): string;
	dispose?(): void;
}

export interface PtyMirrorOptions {
	cols: number;
	rows: number;
	screen: MirrorScreen;
	/** Queries remembered while detached. Older ones are dropped first. */
	maxPendingQueries?: number;
}

export interface PtyMirrorState {
	cols: number;
	rows: number;
	/** Child bytes mirrored so far. */
	bytes: number;
	/** Writes queued in the emulator and not parsed yet. */
	pendingWrites: number;
	/** DEC private modes the child turned on (1049 is tracked but never replayed). */
	modes: number[];
	/** Kitty keyboard flags, or null when the child did not enable the protocol. */
	kittyFlags: string | null;
	/** `modifyOtherKeys` level, or 0. */
	modifyOtherKeys: number;
	cursorVisible: boolean;
	alternateScreen: boolean;
	pendingQueries: string[];
}

const DEFAULT_MAX_PENDING_QUERIES = 32;
const SCAN_TAIL = 96;

const MOUSE_MODES = [9, 1000, 1002, 1003, 1005, 1006, 1015, 1016] as const;

/**
 * Terminal queries a child may be waiting on. They are sent again after a
 * reattach; the real terminal's replies then travel back to the child as input.
 */
const QUERY_RE =
	/\x1b\[(?:c|>c|=c|5n|6n|1[468]t|>0q|>q|\?u|\?[0-9;]+n|\?[0-9;]*\$p)|\x1b\]1[012];\?(?:\x07|\x1b\\)|\x1b\]4;[0-9]+;\?(?:\x07|\x1b\\)|\x1bP\$q[^\x1b]{0,96}\x1b\\/g;

const MODE_RE = /\x1b\[\?([0-9;]+)([hl])/g;
const KITTY_SET_RE = /\x1b\[>([0-9;]*)u/g;
const KITTY_EQ_RE = /\x1b\[=([0-9;]*)u/g;
const KITTY_POP_RE = /\x1b\[<([0-9;]*)u/g;
const MODIFY_OTHER_KEYS_RE = /\x1b\[>4;([0-9;]+)m/g;
const RIS_RE = /\x1bc/g;
const SOFT_RESET_RE = /\x1b\[!p/g;

interface ScanEvent {
	index: number;
	end: number;
	apply(): void;
}

export class PtyMirror {
	readonly screen: MirrorScreen;
	readonly maxPendingQueries: number;

	private _cols: number;
	private _rows: number;
	private _bytes = 0;
	private _pendingWrites = 0;
	private _idleWaiters: Array<() => void> = [];
	private _detached = false;

	private readonly _modes = new Map<number, boolean>();
	private _kittyFlags: string | null = null;
	private readonly _kittyStack: Array<string | null> = [];
	private _modifyOtherKeys = 0;
	private _cursorVisible = true;
	private _alternateScreen = false;

	private readonly _pendingQueries: string[] = [];
	private readonly _pendingQuerySet = new Set<string>();

	/** Tail of previously scanned output, so split escape sequences still count. */
	private _scanTail = "";

	constructor(options: PtyMirrorOptions) {
		if (options.screen instanceof PtyMirror) {
			throw new Error("A PtyMirror cannot wrap another PtyMirror; pass its screen (createXtermScreen()) instead.");
		}
		this.screen = options.screen;
		this._cols = clampDimension(options.cols);
		this._rows = clampDimension(options.rows);
		this.maxPendingQueries = Math.max(1, options.maxPendingQueries ?? DEFAULT_MAX_PENDING_QUERIES);
	}

	get cols(): number {
		return this._cols;
	}

	get rows(): number {
		return this._rows;
	}

	get size(): TerminalSize {
		return { cols: this._cols, rows: this._rows };
	}

	get pendingWrites(): number {
		return this._pendingWrites;
	}

	/** The child is not visible: terminal queries cannot reach the real terminal. */
	get detached(): boolean {
		return this._detached;
	}

	setDetached(detached: boolean): void {
		this._detached = detached;
	}

	/** Mirror one child chunk. The emulator may parse it asynchronously. */
	write(chunk: string): void {
		if (!chunk) return;
		this._bytes += chunk.length;
		this.scan(chunk);

		this._pendingWrites += 1;
		let settled = false;
		const parsed = () => {
			if (settled) return;
			settled = true;
			this._pendingWrites -= 1;
			this.flushIdleWaiters();
		};
		try {
			this.screen.write(chunk, parsed);
		} catch (error) {
			parsed();
			throw error;
		}
	}

	resize(cols: number, rows: number): void {
		const nextCols = clampDimension(cols);
		const nextRows = clampDimension(rows);
		if (nextCols === this._cols && nextRows === this._rows) return;
		this._cols = nextCols;
		this._rows = nextRows;
		this.screen.resize(nextCols, nextRows);
	}

	/** The active screen, without terminal modes (the mirror replays those). */
	serialize(): string {
		return this.screen.serialize();
	}

	/**
	 * Terminal modes to restore before painting `serialize()`.
	 *
	 * Alt-screen modes are intentionally omitted: the handoff view owns the
	 * outer alt screen and paints the child's screen into it.
	 */
	replaySequence(): string {
		const parts: string[] = [];

		parts.push(this._modes.get(1) ? "\x1b[?1h" : "\x1b[?1l");
		parts.push(this._modes.get(6) ? "\x1b[?6h" : "\x1b[?6l");
		parts.push(this._modes.get(7) === false ? "\x1b[?7l" : "\x1b[?7h");
		parts.push(this._modes.get(66) ? "\x1b[?66h" : "\x1b[?66l");

		// Reset every mouse flavour first, then enable exactly what the child had.
		for (const mode of MOUSE_MODES) parts.push(`\x1b[?${mode}l`);
		for (const mode of MOUSE_MODES) {
			if (this._modes.get(mode)) parts.push(`\x1b[?${mode}h`);
		}
		parts.push(this._modes.get(1004) ? "\x1b[?1004h" : "\x1b[?1004l");
		parts.push(this._modes.get(2004) ? "\x1b[?2004h" : "\x1b[?2004l");

		if (this._kittyFlags !== null) parts.push(`\x1b[>${this._kittyFlags}u`);
		parts.push(this._modifyOtherKeys > 0 ? `\x1b[>4;${this._modifyOtherKeys}m` : "\x1b[>4;0m");
		parts.push(this._cursorVisible ? "\x1b[?25h" : "\x1b[?25l");
		return parts.join("");
	}

	/** Queries seen while detached, deduplicated in first-seen order. */
	pendingQueries(): string[] {
		return [...this._pendingQueries];
	}

	/** Take the queries to re-ask the real terminal after a reattach. */
	takePendingQueries(): string {
		const queries = this._pendingQueries.splice(0);
		this._pendingQuerySet.clear();
		return queries.join("");
	}

	clearPendingQueries(): void {
		this._pendingQueries.length = 0;
		this._pendingQuerySet.clear();
	}

	/** Wait until every chunk written so far has been parsed. */
	whenIdle(timeoutMs = 500): Promise<void> {
		if (this._pendingWrites === 0) return Promise.resolve();
		return new Promise((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				const index = this._idleWaiters.indexOf(finish);
				if (index >= 0) this._idleWaiters.splice(index, 1);
				resolve();
			};
			const timer =
				timeoutMs > 0
					? setTimeout(finish, timeoutMs)
					: undefined;
			timer?.unref?.();
			this._idleWaiters.push(finish);
		});
	}

	state(): PtyMirrorState {
		return {
			cols: this._cols,
			rows: this._rows,
			bytes: this._bytes,
			pendingWrites: this._pendingWrites,
			modes: [...this._modes.entries()].filter(([, on]) => on).map(([mode]) => mode).sort((a, b) => a - b),
			kittyFlags: this._kittyFlags,
			modifyOtherKeys: this._modifyOtherKeys,
			cursorVisible: this._cursorVisible,
			alternateScreen: this._alternateScreen,
			pendingQueries: this.pendingQueries(),
		};
	}

	dispose(): void {
		this._idleWaiters.splice(0).forEach((finish) => finish());
		this.screen.dispose?.();
	}

	private flushIdleWaiters(): void {
		if (this._pendingWrites > 0) return;
		const waiters = this._idleWaiters.splice(0);
		for (const waiter of waiters) waiter();
	}

	/**
	 * Track modes and queries. Only sequences that *end* in the new chunk are
	 * applied, so a wrapped scan tail cannot push Kitty flags twice.
	 */
	private scan(chunk: string): void {
		const previous = this._scanTail;
		const combined = previous + chunk;
		const fresh = previous.length;
		const events: ScanEvent[] = [];

		const collect = (regex: RegExp, build: (match: RegExpMatchArray) => (() => void) | undefined) => {
			regex.lastIndex = 0;
			for (const match of combined.matchAll(regex)) {
				const index = match.index ?? 0;
				const end = index + match[0].length;
				if (end <= fresh) continue;
				const apply = build(match);
				if (apply) events.push({ index, end, apply });
			}
		};

		collect(RIS_RE, () => () => this.resetModes());
		collect(SOFT_RESET_RE, () => () => this.resetModes());

		collect(MODE_RE, (match) => {
			const params = match[1]!.split(";").map((value) => Number.parseInt(value, 10)).filter(isFiniteNumber);
			const enabled = match[2] === "h";
			return () => {
				for (const mode of params) {
					this._modes.set(mode, enabled);
					if (mode === 25) this._cursorVisible = enabled;
					if (mode === 47 || mode === 1047 || mode === 1049) this._alternateScreen = enabled;
				}
			};
		});

		collect(KITTY_SET_RE, (match) => {
			const flags = match[1] ?? "";
			return () => {
				this._kittyStack.push(this._kittyFlags);
				this._kittyFlags = flags;
			};
		});

		collect(KITTY_EQ_RE, (match) => {
			const flags = match[1] ?? "";
			return () => {
				this._kittyFlags = flags;
			};
		});

		collect(KITTY_POP_RE, (match) => {
			const count = Math.max(1, Number.parseInt(match[1] || "1", 10) || 1);
			return () => {
				for (let i = 0; i < count; i += 1) {
					this._kittyFlags = this._kittyStack.length > 0 ? this._kittyStack.pop()! : null;
				}
			};
		});

		collect(MODIFY_OTHER_KEYS_RE, (match) => {
			const level = Number.parseInt(match[1]!.split(";")[0] ?? "0", 10) || 0;
			return () => {
				this._modifyOtherKeys = level;
			};
		});

		if (this._detached) {
			collect(QUERY_RE, (match) => () => this.rememberQuery(match[0]));
		}

		events.sort((a, b) => a.index - b.index || a.end - b.end);
		for (const event of events) event.apply();

		this._scanTail = combined.slice(-SCAN_TAIL);
	}

	private rememberQuery(query: string): void {
		if (this._pendingQuerySet.has(query)) return;
		this._pendingQuerySet.add(query);
		this._pendingQueries.push(query);
		while (this._pendingQueries.length > this.maxPendingQueries) {
			const dropped = this._pendingQueries.shift();
			if (dropped) this._pendingQuerySet.delete(dropped);
		}
	}

	private resetModes(): void {
		this._modes.clear();
		this._kittyFlags = null;
		this._kittyStack.length = 0;
		this._modifyOtherKeys = 0;
		this._cursorVisible = true;
		this._alternateScreen = false;
		this.clearPendingQueries();
	}
}

function clampDimension(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.max(1, Math.min(1000, Math.floor(value)));
}

function isFiniteNumber(value: number): boolean {
	return Number.isFinite(value);
}

export interface XtermMirrorOptions extends TerminalSize {
	/** Rows kept above the viewport. Reattach paints only the viewport. */
	scrollback?: number;
}

/**
 * Create the screen half of an xterm-backed mirror.
 *
 * Use this when a caller already owns a `PtyMirror` (for example `PtySession`
 * adopts a PTY and owns the mirror itself). Passing a whole `PtyMirror` where a
 * `MirrorScreen` is expected would parse every chunk twice and its idle
 * callback would never fire.
 */
export function createXtermScreen(options: XtermMirrorOptions): MirrorScreen {
	const require = createRequire(import.meta.url);
	let headless: { Terminal: new (options: Record<string, unknown>) => XtermTerminal };
	let serializeAddon: { SerializeAddon: new () => XtermSerializer };
	try {
		headless = require("@xterm/headless") as typeof headless;
		serializeAddon = require("@xterm/addon-serialize") as typeof serializeAddon;
	} catch {
		throw new Error(
			"PTY reattach needs @xterm/headless and @xterm/addon-serialize. " +
				"Install them, or pass a custom MirrorScreen to PtyMirror.",
		);
	}

	const terminal = new headless.Terminal({
		cols: clampDimension(options.cols),
		rows: clampDimension(options.rows),
		scrollback: Math.max(0, options.scrollback ?? 0),
		allowProposedApi: true,
	});
	const serializer = new serializeAddon.SerializeAddon();
	terminal.loadAddon(serializer);

	return {
		write(data, callback) {
			terminal.write(data, callback);
		},
		resize(cols, rows) {
			terminal.resize(clampDimension(cols), clampDimension(rows));
		},
		serialize() {
			// `excludeModes` keeps PtyMirror in charge of mode replay. When the
			// child is in the alternate buffer the addon serializes the normal
			// buffer first, then `?1049h`, then the alternate buffer; the outer
			// alt screen is already ours, so keep only the active buffer.
			const serialized = serializer.serialize({ scrollback: 0, excludeModes: true });
			const marker = "\x1b[?1049h";
			const alternate = serialized.lastIndexOf(marker);
			return alternate >= 0 ? serialized.slice(alternate + marker.length) : serialized;
		},
		dispose() {
			terminal.dispose();
		},
	};
}

/**
 * Create a mirror backed by `@xterm/headless`.
 *
 * These two packages are optional at runtime: pi-attach does not force a native
 * PTY or a VT emulator on users who never open a real child TUI. The thrown
 * error is actionable instead of a bare module-resolution failure.
 */
export function createXtermMirror(options: XtermMirrorOptions): PtyMirror {
	return new PtyMirror({ ...options, screen: createXtermScreen(options) });
}

interface XtermTerminal {
	write(data: string, callback?: () => void): void;
	resize(cols: number, rows: number): void;
	loadAddon(addon: XtermSerializer): void;
	dispose(): void;
}

interface XtermSerializer {
	serialize(options?: Record<string, unknown>): string;
}
