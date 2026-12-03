/**
 * Inline composite view for a real PTY child.
 *
 * The child's PTY output is already mirrored by `PtySession`. This component
 * paints the mirrored viewport as one contiguous block, sized to the whole
 * area the Parent uses for its own conversation and editor. The Parent
 * transcript is blanked while it is open, so the child's real TUI — including
 * its own editor and footer — looks like the main agent; the Agent List and Pi
 * footer stay below it. It is the supported alternative to `PtyAttachView`'s
 * full-screen handoff:
 *
 * - the same live child and mirror are reused; no viewer process is spawned;
 * - Up/Down move through the Parent Agent List instead of reaching the child;
 * - Ctrl-] returns to the Parent and leaves the child running;
 * - keys, paste, mouse and wheel are forwarded to the child;
 * - the child is resized to the host's real available rows;
 * - a child that exits closes the view without taking the Parent with it.
 *
 * The view never splits a child row out into another render slot. In fullscreen
 * Pi, the caller claims the transcript viewport (`takeViewport` on the screen
 * swap) so this component is the whole region from row 0 through the child's
 * footer; in regular mode the document above the editor is blanked instead.
 * Either way child row `n` is painted exactly once, at component row `n`.
 *
 * Compositing depends on `PtySessionLike.screenFrame()`. When a session cannot
 * expose cells (a custom `MirrorScreen` without `frame`), callers must fall
 * back to the full-screen handoff or the reconstructed transcript.
 */

import {
	CURSOR_MARKER,
	Key,
	matchesKey,
	truncateToWidth,
	type Component,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { isKeyRelease } from "./keys.ts";
import { DetachFilter, type PtyExit, type PtySessionLike } from "./pty-attach.ts";
import type { ScreenFrame } from "./pty-mirror.ts";

/** The slice of Pi's TUI the component needs. */
export interface CompositeTuiLike {
	requestRender(force?: boolean): void;
	readonly mode?: "regular" | "fullscreen";
	readonly children?: readonly Component[];
	terminal?: {
		readonly rows?: number;
		readonly columns?: number;
		readonly kittyProtocolActive?: boolean;
	};
}

export type CompositeExitReason = "key" | "switch" | "exit" | "error" | "dispose";

export interface PtyCompositeViewOptions {
	session: PtySessionLike;
	tui: CompositeTuiLike;
	/** Exact rows for the child screen; the host counts the Parent's dock. */
	rows?: (width: number) => number;
	/** Up/Down move through the Agent List instead of reaching the child. */
	onNavigate?: (direction: -1 | 1) => void;
	/**
	 * Whether the Agent List currently owns the arrows. While the child owns
	 * focus this must return false: a child picker, its editor and its
	 * autocomplete all need Up/Down, and the Parent list must not shadow them.
	 */
	navigationActive?: () => boolean;
	onExit(reason: CompositeExitReason): void;
	onError?(error: unknown): void;
	/**
	 * @deprecated The view always paints one contiguous child viewport. Callers
	 * used to split the first row into Pi's transcript slot; that slot is now
	 * claimed (`takeViewport`) instead, so this option is ignored.
	 */
	splitTopRow?: boolean;
	/** How long a split escape sequence waits before being forwarded. */
	escapeFlushMs?: number;
}

const MIN_CHILD_ROWS = 4;

/**
 * The child takes the whole area the Parent would use for its conversation and
 * editor. `reservedRows` is what the Agent List, footer and widgets need. There
 * is no extra transcript row: a fullscreen host claims that viewport for the
 * composite (`takeViewport`), and regular mode blanks the document above the
 * editor. The third parameter is retained for callers compiled against the old
 * API; it no longer changes the result.
 */
export function compositeChildRows(
	terminalRows: number,
	reservedRows = 0,
	_mode: "regular" | "fullscreen" = "regular",
): number {
	const rows = Number.isFinite(terminalRows) ? Math.max(0, Math.floor(terminalRows)) : 30;
	const reserved = Math.max(0, Number.isFinite(reservedRows) ? Math.floor(reservedRows) : 0);
	return Math.max(MIN_CHILD_ROWS, rows - reserved);
}

/**
 * Rows the Parent keeps outside the child: its header, pending/status slots,
 * above-editor widgets, Agent List, and footer. The editor slot is excluded
 * because the composite itself occupies it.
 *
 * The host layout is the same seven-child root Pi mounts in both TUI modes:
 * document, pending, status, widgets above, editor, widgets below, footer.
 */
export function compositeReservedRows(tui: CompositeTuiLike, width: number): number {
	const children = tui.children;
	if (!Array.isArray(children) || children.length !== 7) return 0;
	const document = children[0] as Component & { children?: readonly Component[] };
	const count = (component: Component | undefined): number => {
		if (!component) return 0;
		try {
			return component.render(width).length;
		} catch {
			return 0;
		}
	};
	let used = 0;
	// Header and loaded-resources are inside the document, above the chat slot.
	for (const child of (document?.children ?? []).slice(0, 2)) used += count(child);
	for (const index of [1, 2, 3, 5, 6]) used += count(children[index]);
	return used;
}

const MOUSE_TRACKING = new Set([1000, 1002, 1003]);
const SGR_MOUSE = 1006;

const QUERY_TOKEN = /\x1b\[\?u|\x1b\[\?(\d+)\$p|\x1b\[(?:>0q|>c|>q|c|6n|5n|14t|16t|18t)/g;
const ANSWERABLE_QUERY = /^(?:\x1b\[\?u|\x1b\[\?\d+\$p|\x1b\[(?:>0q|>c|>q|c|6n|5n|14t|16t|18t))$/;

/** Whether `answerTerminalQueries` knows a reply for this complete query. */
export function isAnswerableTerminalQuery(query: string): boolean {
	return ANSWERABLE_QUERY.test(query);
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
/** `esc`/`escape` followed by the action Pi dialogs advertise to dismiss them. */
const DISMISS_PROMPT_RE =
	/\besc(?:ape)?\b[^\n]{0,32}\b(?:cancel|close|back|dismiss|interrupt|stop|abort|skip|exit)\b/i;
/** The same hint without `interrupt`: a running turn may advertise that, but an idle viewer's startup help also does. */
const EXPLICIT_DISMISS_RE =
	/\besc(?:ape)?\b[^\n]{0,32}\b(?:cancel|close|back|dismiss|stop|abort|skip|exit)\b/i;
/**
 * Pi's native session picker does not print an "esc to cancel" hint. Its
 * header is stable, and its search/filter hints are distinctive enough that
 * matching them cannot be confused with an ordinary transcript line. Without
 * this, Escape closes the picker in the child and also stops the Task. Both
 * are anchored at the start of a line because that is how a picker draws them,
 * while a transcript mentions them mid-sentence.
 */
const SESSION_PICKER_TITLE_RE = /^\s*(?:Resume|Fork) Session\b/;
/**
 * The native picker's list is padded, so its filter hints are not in the last
 * rows; they identify the same picker when its title is clipped. The
 * keybindings can be customised, so the stable words are the ones matched.
 */
const SESSION_PICKER_HINT_RE =
	/^\s*(?:\S+\s+)?sort\b[^\n]*\bnamed\b[^\n]*\bdelete\b|^\s*(?:\S+\s+)?path \((?:on|off)\)/i;

/** Pi's horizontal rules, which delimit the editor slot in every TUI mode. */
const RULE_CHAR_RE = /[─━]/g;
/** Shortest run of rule characters still treated as a rule (very narrow terminals). */
const MIN_RULE_CHARS = 6;
/**
 * Keep the short-label check for borders without rules at both ends, such as
 * clipped status rows. Full borders can carry longer model and activity labels.
 */
const MAX_RULE_STATUS = 60;
/** Rows from the bottom that are still considered when a screen shows no rule. */
const TAIL_ROWS = 8;

/** Plain text of each child row, without the child's own escape sequences. */
function plainLines(lines: readonly string[]): string[] {
	return lines.map((line) => line.replace(ANSI_RE, ""));
}

/**
 * Whether a row is one of Pi's horizontal rules. Pi draws the editor between a
 * rule above and a rule below, and every dialog it mounts in the editor slot is
 * drawn the same way, so an open modal always sits inside the bottom-most
 * rule-delimited block of the child's screen.
 */
function isRuleRow(line: string): boolean {
	if (line.replace(/[^─━]/g, "").length < MIN_RULE_CHARS) return false;
	if (line.replace(RULE_CHAR_RE, "").trim().length <= MAX_RULE_STATUS) return true;
	const trimmed = line.trim();
	// A status-heavy border still starts and ends with rule glyphs, with an
	// unbroken separator between the activity label and the model/status block.
	return /^[─━].*[─━]$/.test(trimmed) && /[─━]{6,}/.test(trimmed);
}

/**
 * The rows that are allowed to speak for the child's keyboard: the editor slot
 * (the bottom-most rule-delimited block, where Pi mounts dialogs, pickers and
 * autocomplete) plus the last few rows. Everything above it is transcript,
 * which may *mention* Escape without owning it, so it must never be read as an
 * open modal.
 *
 * A fixed eight-row tail is not enough: the child's own Agent List, footer and
 * a padded picker push a dialog's hint well above the bottom of its screen.
 */
function hintRows(plain: readonly string[]): string[] {
	const rules: number[] = [];
	plain.forEach((line, index) => {
		if (isRuleRow(line)) rules.push(index);
	});
	const tail = plain.slice(-TAIL_ROWS);
	if (rules.length < 2) return tail;
	const top = rules[rules.length - 2]!;
	const bottom = rules[rules.length - 1]!;
	return [...plain.slice(top, bottom + 1), ...tail];
}

/** Down leaves the editor only at its last visible row; unknown layouts fail closed. */
export function screenHasNavigableEditor(lines: readonly string[], cursorRow?: number): boolean {
	const plain = plainLines(lines);
	const rules: number[] = [];
	plain.forEach((line, index) => { if (isRuleRow(line)) rules.push(index); });
	if (rules.length < 2 || screenHasExplicitDialog(lines)) return false;
	const top = rules[rules.length - 2]!;
	const bottom = rules[rules.length - 1]!;
	const editorRows = plain.slice(top + 1, bottom);
	// Pi renders autocomplete suggestions below the lower editor border.
	// Their selection marker owns the arrows even when the draft is one line.
	const below = plain.slice(bottom + 1);
	if (below.some((line) => /^\s*[→❯]\s+\S/.test(line))) return false;
	if (editorRows.length === 1) return true;
	return editorRows.length > 1 && cursorRow === bottom - 1;
}

/** Whether the child's keyboard-owning rows advertise `hint` or a picker header. */
function screenShowsHint(plain: readonly string[], hint: RegExp): boolean {
	const rules: number[] = [];
	plain.forEach((line, index) => { if (isRuleRow(line)) rules.push(index); });
	// Pi's editor autocomplete is rendered below its lower border. It owns Esc
	// as well as arrows, despite not advertising a dismiss hint.
	const autocomplete = rules.length >= 2 && plain.slice(rules[rules.length - 1]! + 1)
		.some((line) => /^\s*[→❯]\s+\S/.test(line));
	return autocomplete || hintRows(plain).some(
		(line) => hint.test(line) || SESSION_PICKER_TITLE_RE.test(line) || SESSION_PICKER_HINT_RE.test(line),
	);
}

/**
 * Whether a child screen currently shows a dialog or picker that owns the
 * keyboard. A composite view answers terminal queries itself, so it must not
 * turn the child's own "esc to cancel" into a request to stop the Task.
 *
 * This is deliberately heuristic: Pi draws dialogs and their key hints in the
 * editor slot, so only that block plus the tail is read, and a normal
 * transcript line that merely mentions Escape is not a reason to keep the stop
 * key from working. A false positive only makes Esc go to the child; the Agent
 * List's `x` remains available for an explicit stop. The native session picker
 * has no Escape hint at all, so its title and filter hints identify it instead;
 * otherwise Escape would close the picker and stop the Task behind it at the
 * same time.
 */
export function screenHasDismissPrompt(lines: readonly string[]): boolean {
	return screenShowsHint(plainLines(lines), DISMISS_PROMPT_RE);
}

/**
 * A dialog that is certainly open, not a running turn's `esc to interrupt`
 * hint. A finished viewer forwards Escape only for this narrower set: its own
 * startup help leaves the words "escape interrupt" on screen even when idle,
 * and treating that as a dialog would make the viewer impossible to close.
 */
export function screenHasExplicitDialog(lines: readonly string[]): boolean {
	return screenShowsHint(plainLines(lines), EXPLICIT_DISMISS_RE);
}

export interface TerminalQueryContext {
	frame?: ScreenFrame;
	cols: number;
	rows: number;
	/** The Parent terminal negotiated Kitty; the child must parse the same mode. */
	kittyActive: boolean;
	/** DEC private modes the child enabled, for DECRQM replies. */
	modes?: readonly number[];
}

/**
 * Answer the terminal queries a child sends while its screen is composited.
 *
 * A full-screen handoff replays these to the real terminal and lets it answer.
 * A composite view owns the terminal, so the emulated child needs a plausible
 * reply for the handful of queries Pi and other TUIs use during startup. A
 * query not understood here is deliberately ignored rather than mis-answered.
 */
export function answerTerminalQueries(queries: string, context: TerminalQueryContext): string {
	const replies: string[] = [];
	for (const match of queries.matchAll(QUERY_TOKEN)) {
		const token = match[0];
		if (token === "\x1b[?u") {
			replies.push(`\x1b[?${context.kittyActive ? 7 : 0}u`);
			continue;
		}
		const modeQuery = /^\x1b\[\?(\d+)\$p$/.exec(token);
		if (modeQuery) {
			const mode = Number.parseInt(modeQuery[1]!, 10);
			const enabled = mode === 2026 || (context.modes ?? []).includes(mode);
			replies.push(`\x1b[?${mode};${enabled ? 1 : 2}$y`);
			continue;
		}
		switch (token) {
			case "\x1b[c":
				replies.push("\x1b[?1;2c");
				break;
			case "\x1b[>c":
				replies.push("\x1b[>0;276;0c");
				break;
			case "\x1b[>0q":
			case "\x1b[>q":
				replies.push("\x1bP>|xterm(370)\x1b\\");
				break;
			case "\x1b[6n": {
				const x = Math.max(0, Math.min(context.cols - 1, context.frame?.cursor?.x ?? 0));
				const y = Math.max(0, Math.min(context.rows - 1, context.frame?.cursor?.y ?? 0));
				replies.push(`\x1b[${y + 1};${x + 1}R`);
				break;
			}
			case "\x1b[5n":
				replies.push("\x1b[0n");
				break;
			case "\x1b[14t":
				replies.push(`\x1b[4;${context.rows * 17};${context.cols * 9}t`);
				break;
			case "\x1b[16t":
				replies.push("\x1b[6;17;9t");
				break;
			case "\x1b[18t":
				replies.push(`\x1b[8;${context.rows};${context.cols}t`);
				break;
		}
	}
	return replies.join("");
}

/**
 * A child terminal painted inline as a normal Pi component.
 *
 * The caller keeps ownership of the session (and of the Task lifecycle). This
 * class only subscribes to the mirror, forwards input, and asks for a repaint
 * after each parsed chunk.
 */
export class PtyCompositeView implements Component {
	focused = true;
	wantsKeyRelease = true;
	/** Page keys must reach the child, not the Parent's fullscreen transcript. */
	capturesViewportInput = true;

	private readonly session: PtySessionLike;
	private readonly tui: CompositeTuiLike;
	private readonly rows: ((width: number) => number) | undefined;
	private readonly onNavigate: ((direction: -1 | 1) => void) | undefined;
	private readonly navigationActive: (() => boolean) | undefined;
	private readonly onExit: (reason: CompositeExitReason) => void;
	private readonly onError: ((error: unknown) => void) | undefined;
	private readonly escapeFlushMs: number;
	private readonly filter: DetachFilter;

	private unsubscribeData: (() => void) | undefined;
	private unsubscribeExit: (() => void) | undefined;
	private carryTimer: ReturnType<typeof setTimeout> | undefined;
	private updateScheduled = false;
	private disposed = false;
	private finished = false;
	private exitEvent: PtyExit | undefined;
	private width = 0;
	private childRows = 0;
	private lastFrame: ScreenFrame | undefined;

	constructor(options: PtyCompositeViewOptions) {
		if (!PtyCompositeView.supported(options.session)) {
			throw new Error("This PTY session cannot expose a composited screen.");
		}
		this.session = options.session;
		this.tui = options.tui;
		this.rows = options.rows;
		this.onNavigate = options.onNavigate;
		this.navigationActive = options.navigationActive;
		this.onExit = options.onExit;
		this.onError = options.onError;
		this.escapeFlushMs = Math.max(0, options.escapeFlushMs ?? 30);
		// `options.splitTopRow` is accepted for compatibility but deliberately
		// ignored: splitting a child row across two host slots is what produced a
		// top gap, a severed startup header and a blank line before the footer.
		this.filter = new DetachFilter({ pasteSafe: true });
		this.subscribe();
		// The child may have asked a terminal query while nobody was attached.
		// Answer what the mirror retained as soon as the view exists, without
		// waiting for another output chunk that may never come.
		this.scheduleUpdate();
	}

	/** Whether this session can be drawn inline instead of taking the terminal. */
	static supported(session: PtySessionLike): boolean {
		return typeof session.screenFrame === "function" && (session.canComposite?.() ?? true);
	}

	render(width: number): readonly string[] {
		if (this.disposed) return [];
		const nextWidth = clamp(width);
		const nextChildRows = this.rowsFor(nextWidth);
		if (nextWidth !== this.width || nextChildRows !== this.childRows) {
			this.width = nextWidth;
			this.childRows = nextChildRows;
			try {
				this.session.resize(nextWidth, nextChildRows);
			} catch (error) {
				this.reportError(error);
			}
		}

		const frame = this.readFrame();
		this.lastFrame = frame;
		return this.screenLines(frame);
	}

	/**
	 * @deprecated Kept only for callers compiled against the split-row API. The
	 * child is now one contiguous viewport, so there is no out-of-band top row.
	 */
	renderTopRow(_width: number): readonly string[] {
		return [];
	}

	handleInput(data: string): void {
		if (this.disposed || this.finished || !data) return;
		if (this.onNavigate && (this.navigationActive?.() ?? true)) {
			if (isKeyRelease(data)) {
				// The Parent owns the arrows; do not leak their release half to the child.
				if (/^\x1b\[[0-9;]*:3[ABCD]$/.test(data)) return;
			} else if (matchesKey(data, Key.up)) {
				this.onNavigate(-1);
				return;
			} else if (matchesKey(data, Key.down)) {
				this.onNavigate(1);
				return;
			}
		}
		if (matchesKey(data, Key.f4)) {
			this.scrollToBottom();
			return;
		}
		const result = this.filter.push(data);
		if (result.forward) this.write(result.forward);
		if (result.detach) {
			this.finish("key");
			return;
		}
		if (this.filter.carry) this.scheduleCarryFlush();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed || this.finished) return undefined;
		const row = this.screenRow(event.y);
		if (row === undefined) return undefined;
		const state = this.session.mirrorState?.();
		const alternate = state?.alternateScreen ?? this.lastFrame?.alternate ?? false;
		const mouse = hasSgrMouse(state?.modes);

		if (event.type === "wheel") {
			const delta =
				typeof event.wheelDelta === "number" && Number.isFinite(event.wheelDelta) && event.wheelDelta !== 0
					? event.wheelDelta
					: event.button === "none"
						? -3
						: 3;
			if (alternate && mouse) {
				this.writeMouse(event, row, delta < 0 ? 64 : 65, "M");
				return { handled: true, render: true, focus: true };
			}
			try {
				this.session.scrollLines?.(Math.trunc(delta));
			} catch (error) {
				this.reportError(error);
			}
			this.tui.requestRender();
			return { handled: true, render: true };
		}

		// Pi's fullscreen mouse dispatcher sends press, release and a synthesized
		// click. Forwarding the click too would duplicate the press.
		if (event.type !== "press" && event.type !== "release" && event.type !== "drag" && event.type !== "move") {
			return undefined;
		}
		if (!mouse) return undefined;

		const modifiers = (event.shift ? 4 : 0) + (event.alt ? 8 : 0) + (event.ctrl ? 16 : 0);
		if (event.type === "move") {
			// 1003 is "report all motion"; SGR encodes a no-button move as 35.
			if (!state?.modes.includes(1003)) return undefined;
			this.writeMouse(event, row, 35 + modifiers, "M");
			return { handled: true, render: true, focus: true };
		}
		const button = event.button === "left" ? 0 : event.button === "middle" ? 1 : event.button === "right" ? 2 : 3;
		const code = button + modifiers + (event.type === "drag" ? 32 : 0);
		this.writeMouse(event, row, code, event.type === "release" ? "m" : "M");
		const capture = event.type === "press" || event.type === "drag";
		return { handled: true, render: true, focus: true, ...(capture ? { capture: true } : {}) };
	}

	/** Forward a held split escape sequence now. */
	flushInputCarry(): void {
		if (this.disposed || this.finished) return;
		this.clearCarryTimer();
		const carry = this.filter.flush();
		if (carry) this.write(carry);
	}

	/** Ask the host to repaint, for example when the Task state changed. */
	requestRepaint(): void {
		if (!this.disposed) this.tui.requestRender();
	}

	/**
	 * The child is showing a dialog or an in-progress status whose own Escape
	 * handler must run before the Parent treats Escape as a stop request.
	 */
	hasDismissibleOverlay(): boolean {
		return screenHasDismissPrompt(this.lastFrame?.lines ?? []);
	}

	/** Whether Down can safely return focus to the Parent list. */
	hasNavigableEditor(): boolean {
		return screenHasNavigableEditor(this.lastFrame?.lines ?? [], this.lastFrame?.cursor?.y);
	}

	/** Whether a real dialog is open, excluding a running turn's interrupt hint. */
	hasExplicitDialog(): boolean {
		return screenHasExplicitDialog(this.lastFrame?.lines ?? []);
	}

	scrollToBottom(): void {
		try {
			this.session.scrollToBottom?.();
		} catch (error) {
			this.reportError(error);
		}
		this.tui.requestRender();
	}

	invalidate(): void {}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.finished = true;
		this.clearCarryTimer();
		this.unsubscribeData?.();
		this.unsubscribeExit?.();
		this.unsubscribeData = undefined;
		this.unsubscribeExit = undefined;
		this.filter.reset();
	}

	private subscribe(): void {
		this.unsubscribeData ??= this.session.onData(() => this.scheduleUpdate());
		this.unsubscribeExit ??= this.session.onExit((event) => {
			this.exitEvent = event;
			this.scheduleUpdate();
		});
	}

	private scheduleUpdate(): void {
		if (this.disposed || this.updateScheduled) return;
		this.updateScheduled = true;
		void this.session
			.whenMirrorIdle(100)
			.then(() => {
				this.updateScheduled = false;
				if (this.disposed) return;
				this.flushQueries();
				this.tui.requestRender();
				if (this.exitEvent) this.finish("exit");
			})
			.catch((error: unknown) => {
				this.updateScheduled = false;
				this.reportError(error);
			});
	}

	private flushQueries(): void {
		const queries = this.session.takePendingQueries(isAnswerableTerminalQuery);
		if (!queries) return;
		const state = this.session.mirrorState?.();
		const frame = this.lastFrame ?? this.session.screenFrame?.("");
		const replies = answerTerminalQueries(queries, {
			frame,
			cols: this.width || this.session.size.cols,
			rows: this.childRows || this.session.size.rows,
			kittyActive: this.tui.terminal?.kittyProtocolActive === true,
			modes: state?.modes,
		});
		if (replies) this.write(replies);
	}

	private write(data: string): void {
		try {
			this.session.write(data);
		} catch (error) {
			this.reportError(error);
			this.finish("error");
		}
	}

	private writeMouse(event: TuiMouseEvent, row: number, code: number, terminator: "M" | "m"): void {
		const x = Math.max(0, Math.min(this.width - 1, Math.floor(event.x))) + 1;
		this.write(`\x1b[<${code};${x};${row + 1}${terminator}`);
	}

	private readFrame(): ScreenFrame | undefined {
		const state = this.session.mirrorState?.();
		const showCursor = this.focused && (state?.cursorVisible ?? true);
		try {
			return this.session.screenFrame?.(showCursor ? CURSOR_MARKER : "");
		} catch (error) {
			this.reportError(error);
			return undefined;
		}
	}

	private rowsFor(width: number): number {
		if (this.rows) {
			try {
				return Math.max(MIN_CHILD_ROWS, Math.floor(this.rows(width)));
			} catch (error) {
				this.reportError(error);
			}
		}
		const terminalRows = Math.max(0, Math.floor(Number(this.tui.terminal?.rows) || 30));
		return compositeChildRows(terminalRows, 0, this.tui.mode ?? "regular");
	}

	private screenLines(frame: ScreenFrame | undefined): string[] {
		const lines: string[] = [];
		// Row 0 of the child is component row 0. Keep a genuinely blank first
		// child row (Pi's startup header starts with one) instead of trimming it:
		// trimming shifted every row and broke mouse coordinates.
		for (let row = 0; row < this.childRows; row += 1) {
			const line = frame?.lines[row];
			lines.push(line === undefined ? " ".repeat(this.width) : truncateToWidth(line, this.width));
		}
		return lines;
	}

	private screenRow(localY: number): number | undefined {
		const row = Math.floor(localY);
		return row >= 0 && row < this.childRows ? row : undefined;
	}

	private scheduleCarryFlush(): void {
		this.clearCarryTimer();
		this.carryTimer = setTimeout(() => this.flushInputCarry(), this.escapeFlushMs);
		this.carryTimer.unref?.();
	}

	private clearCarryTimer(): void {
		if (this.carryTimer) clearTimeout(this.carryTimer);
		this.carryTimer = undefined;
	}

	private finish(reason: CompositeExitReason): void {
		if (this.finished || this.disposed) return;
		this.finished = true;
		this.clearCarryTimer();
		this.unsubscribeData?.();
		this.unsubscribeExit?.();
		this.unsubscribeData = undefined;
		this.unsubscribeExit = undefined;
		this.onExit(reason);
	}

	private reportError(error: unknown): void {
		this.onError?.(error);
	}
}

function hasSgrMouse(modes: readonly number[] | undefined): boolean {
	if (!modes) return false;
	return modes.includes(SGR_MOUSE) && modes.some((mode) => MOUSE_TRACKING.has(mode));
}

function clamp(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.max(1, Math.floor(value));
}
