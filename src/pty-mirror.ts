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

/** A rendered viewport, already styled with SGR sequences. */
export interface ScreenFrame {
	/** Exactly `rows` lines, each at most `cols` visible columns. */
	lines: string[];
	/** Cursor position relative to the viewport, even when the cursor is hidden. */
	cursor: { x: number; y: number } | undefined;
	alternate: boolean;
	viewportY: number;
	baseY: number;
}

/** The slice of a headless terminal emulator the mirror needs. */
export interface MirrorScreen {
	/** Feed bytes to the emulator. `callback` fires once they have been parsed. */
	write(data: string, callback?: () => void): void;
	resize(cols: number, rows: number): void;
	/** Serialize the active screen. Modes are replayed by `PtyMirror`, not here. */
	serialize(): string;
	/**
	 * Render the active viewport into styled lines for an inline composite view.
	 * Optional: mirrors built on a pure serializer (or a test double) can be
	 * used for handoff without supporting compositing.
	 */
	frame?(cursorMarker?: string): ScreenFrame | undefined;
	/** Move the local scrollback viewport; no-op when the screen has none. */
	scrollLines?(amount: number): void;
	scrollToBottom?(): void;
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

	/** Whether the injected screen can expose a viewport for inline drawing. */
	supportsFrame(): boolean {
		return typeof this.screen.frame === "function";
	}

	/**
	 * Render the current viewport for an inline composite view. Returns
	 * undefined when the injected screen cannot expose cells (it is then still
	 * usable for a full-screen handoff, which only needs `serialize()`).
	 */
	frame(cursorMarker = ""): ScreenFrame | undefined {
		return this.screen.frame?.(cursorMarker);
	}

	/** Scroll the child's local scrollback, if the screen kept any. */
	scrollLines(amount: number): void {
		this.screen.scrollLines?.(amount);
	}

	scrollToBottom(): void {
		this.screen.scrollToBottom?.();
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

	/**
	 * Take the queries to re-ask the real terminal after a reattach. An optional
	 * predicate leaves queries it cannot answer queued for the next handoff, so
	 * composite views do not swallow a query the real terminal could have
	 * answered.
	 */
	takePendingQueries(accept?: (query: string) => boolean): string {
		if (!accept) {
			const queries = this._pendingQueries.splice(0);
			this._pendingQuerySet.clear();
			return queries.join("");
		}
		const taken: string[] = [];
		const kept: string[] = [];
		for (const query of this._pendingQueries) {
			if (accept(query)) {
				taken.push(query);
				this._pendingQuerySet.delete(query);
			} else {
				kept.push(query);
			}
		}
		this._pendingQueries.splice(0, this._pendingQueries.length, ...kept);
		return taken.join("");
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

function sgrColor(mode: number, value: number, foreground: boolean): string {
	if (mode === 2) {
		const red = (value >> 16) & 0xff;
		const green = (value >> 8) & 0xff;
		const blue = value & 0xff;
		return `${foreground ? 38 : 48};2;${red};${green};${blue}`;
	}
	if (mode === 1) {
		if (value < 8) return String((foreground ? 30 : 40) + value);
		if (value < 16) return String((foreground ? 90 : 100) + value - 8);
		return `${foreground ? 38 : 48};5;${value}`;
	}
	return "";
}

function cellSgr(cell: XtermCell): string {
	const parts: string[] = [];
	if (cell.isBold()) parts.push("1");
	if (cell.isDim()) parts.push("2");
	if (cell.isItalic()) parts.push("3");
	if (cell.isUnderline()) parts.push("4");
	if (cell.isBlink()) parts.push("5");
	if (cell.isInverse()) parts.push("7");
	if (cell.isInvisible()) parts.push("8");
	if (cell.isStrikethrough()) parts.push("9");
	if (cell.isOverline()) parts.push("53");

	const fg = cell.isFgDefault() ? "" : sgrColor(cell.isFgPalette() ? 1 : cell.isFgRGB() ? 2 : 0, cell.getFgColor(), true);
	const bg = cell.isBgDefault() ? "" : sgrColor(cell.isBgPalette() ? 1 : cell.isBgRGB() ? 2 : 0, cell.getBgColor(), false);
	if (fg) parts.push(fg);
	if (bg) parts.push(bg);
	return parts.join(";");
}

/** Render xterm's active viewport into the same shape as `MirrorScreen.frame`. */
function xtermFrame(terminal: XtermTerminal, cursorMarker: string): ScreenFrame {
	const buffer = terminal.buffer.active;
	const cols = terminal.cols;
	const rows = terminal.rows;
	const nullCell = buffer.getNullCell();
	const cursorRow = buffer.baseY + buffer.cursorY - buffer.viewportY;
	const cursorCol = buffer.cursorX;
	const cursor = { x: Math.max(0, Math.min(cols - 1, cursorCol)), y: cursorRow };
	const lines: string[] = [];

	for (let row = 0; row < rows; row += 1) {
		const line = buffer.getLine(buffer.viewportY + row);
		let output = "";
		let currentStyle = "\u0000";
		let used = 0;
		for (let col = 0; col < cols; ) {
			const cell = line?.getCell(col, nullCell);
			if (!cell) {
				if (currentStyle !== "") {
					output += "\x1b[0m";
					currentStyle = "";
				}
				output += " ".repeat(Math.max(0, cols - used));
				used = cols;
				break;
			}
			const width = cell.getWidth();
			if (width <= 0) {
				col += 1;
				continue;
			}
			const chars = cell.getChars() || " ";
			const style = cellSgr(cell);
			if (style !== currentStyle) {
				output += style ? `\x1b[0;${style}m` : "\x1b[0m";
				currentStyle = style;
			}
			if (cursorMarker && row === cursorRow && col === cursorCol) output += cursorMarker;
			output += chars;
			used += width;
			col += width;
		}
		// xterm puts the cursor at `cols` after writing the last column; show the
		// hardware cursor there too, for IME and cursor-following terminals.
		if (cursorMarker && row === cursorRow && cursorCol >= cols) output += cursorMarker;
		if (currentStyle !== "") output += "\x1b[0m";
		lines.push(output);
	}

	return {
		lines,
		cursor: cursorRow >= 0 && cursorRow < rows ? cursor : undefined,
		alternate: buffer.type === "alternate",
		viewportY: buffer.viewportY,
		baseY: buffer.baseY,
	};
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
		frame(cursorMarker = "") {
			return xtermFrame(terminal, cursorMarker);
		},
		scrollLines(amount) {
			terminal.scrollLines(amount);
		},
		scrollToBottom() {
			terminal.scrollToBottom();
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
	readonly cols: number;
	readonly rows: number;
	readonly buffer: { active: XtermBuffer };
	write(data: string, callback?: () => void): void;
	resize(cols: number, rows: number): void;
	scrollLines(amount: number): void;
	scrollToBottom(): void;
	loadAddon(addon: XtermSerializer): void;
	dispose(): void;
}

interface XtermBuffer {
	readonly type: "normal" | "alternate";
	readonly cursorX: number;
	readonly cursorY: number;
	readonly viewportY: number;
	readonly baseY: number;
	getLine(y: number): XtermLine | undefined;
	getNullCell(): XtermCell;
}

interface XtermLine {
	getCell(x: number, cell?: XtermCell): XtermCell | undefined;
}

interface XtermCell {
	getWidth(): number;
	getChars(): string;
	getFgColorMode(): number;
	getBgColorMode(): number;
	getFgColor(): number;
	getBgColor(): number;
	isBold(): number;
	isItalic(): number;
	isDim(): number;
	isUnderline(): number;
	isBlink(): number;
	isInverse(): number;
	isInvisible(): number;
	isStrikethrough(): number;
	isOverline(): number;
	isFgDefault(): boolean;
	isBgDefault(): boolean;
	isFgRGB(): boolean;
	isBgRGB(): boolean;
	isFgPalette(): boolean;
	isBgPalette(): boolean;
}

interface XtermSerializer {
	serialize(options?: Record<string, unknown>): string;
}
