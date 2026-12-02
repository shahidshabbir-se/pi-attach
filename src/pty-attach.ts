/**
 * Real Pi child TUI handoff.
 *
 * The parent Pi TUI is suspended (`tui.stop({ preserveScreen: true })`) and the
 * terminal is handed to a real interactive `pi` child running on a PTY. While
 * attached, bytes are a straight passthrough; when detached the child keeps
 * running and a headless mirror (`PtyMirror`) remains the source of truth for
 * the next reattach.
 *
 * This module owns terminal safety, not product policy:
 * - the parent's TUI is stopped and restarted exactly once;
 * - Kitty and legacy detach keys are recognised without breaking paste;
 * - terminal modes are restored even if the child is killed;
 * - queries the child sent while detached are asked again on reattach;
 * - resizes reach both the mirror and the child PTY.
 */

import { createRequire } from "node:module";
import { writeSync } from "node:fs";

import {
	PtyMirror,
	type MirrorScreen,
	type PtyMirrorState,
	type ScreenFrame,
	type TerminalSize,
} from "./pty-mirror.ts";

export type { TerminalSize } from "./pty-mirror.ts";
export { PtyMirror, createXtermMirror, createXtermScreen } from "./pty-mirror.ts";

// ---------------------------------------------------------------------------
// Terminal sequences

/** Restore the modes a TUI child may leave behind when it is killed. */
const RESET_MODES =
	"\x1b[<u" + // pop the child's Kitty keyboard flags
	"\x1b[>4;0m" + // modifyOtherKeys off
	"\x1b[?2004l" + // bracketed paste off
	"\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l" + // mouse off
	"\x1b[?1004l" + // focus reporting off
	"\x1b[?1l\x1b[?66l" + // application cursor/keypad keys off
	"\x1b[?7h" + // autowrap on
	"\x1b[?25h" + // cursor visible
	"\x1b[0m"; // SGR reset

/** Alt-screen is per terminal, not per process: the handoff owns it. */
export const ENTER_ALT_SCREEN = "\x1b[?1049h\x1b[H\x1b[2J";
export const LEAVE_ALT_SCREEN = "\x1b[?1049l";

/** Full restore, including leaving the alt screen before the parent starts again. */
export function terminalRestoreSequence(options: { leaveAltScreen?: boolean } = {}): string {
	const leave = options.leaveAltScreen ? `${LEAVE_ALT_SCREEN}\x1b[0m\x1b[?25h\x1b[?7h` : "";
	return RESET_MODES + leave;
}

const SYNC_START = "\x1b[?2026h";
const SYNC_END = "\x1b[?2026l";
const PAINT_PREFIX = `${SYNC_START}\x1b[0m\x1b[H\x1b[2J`;

// ---------------------------------------------------------------------------
// Detach key and paste-safe input

const LEGACY_DETACH = "\x1d"; // Ctrl-]
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const KITTY_CTRL_BRACKET = /^\x1b\[93(?::[0-9:]*)?;5(?::([123]))?(?:;[0-9:]*)?u/;
const MODIFY_OTHER_KEYS_CTRL_BRACKET = /^\x1b\[27;5;93(?:;[0-9]+)?~/;

/** Complete sequences that may be split across stdin chunks. */
const DETACH_CANDIDATES = [
	LEGACY_DETACH,
	"\x1b[93;5u",
	"\x1b[93;5:1u",
	"\x1b[93;5:2u",
	"\x1b[93;5:3u",
	"\x1b[93:93;5u",
	"\x1b[93::93;5u",
	"\x1b[27;5;93~",
	PASTE_START,
	PASTE_END,
] as const;

export interface DetachFilterResult {
	/** Bytes to forward to the child, in order. */
	forward: string;
	/** The detach key was pressed outside a paste. */
	detach: boolean;
}

export interface DetachFilterOptions {
	/** Extra literal sequences that should detach. */
	extraDetachSequences?: readonly string[];
	/** While inside `ESC[200~ … ESC[201~`, never treat bytes as a detach key. */
	pasteSafe?: boolean;
}

/**
 * Incremental, paste-aware detach scanner.
 *
 * Terminals split escape sequences across reads. Bytes that could still grow
 * into a detach key or paste marker are held as `carry`; call `flush()` after a
 * short idle so a lone Escape is not delayed forever.
 */
export class DetachFilter {
	private carryValue = "";
	private paste = false;
	private readonly extraDetach: readonly string[];
	private readonly pasteSafe: boolean;

	constructor(options: DetachFilterOptions = {}) {
		this.extraDetach = options.extraDetachSequences ?? [];
		this.pasteSafe = options.pasteSafe ?? true;
	}

	get carry(): string {
		return this.carryValue;
	}

	get inPaste(): boolean {
		return this.paste;
	}

	push(data: string): DetachFilterResult {
		if (!data) return { forward: "", detach: false };
		const text = this.carryValue + data;
		this.carryValue = "";
		let forward = "";
		let index = 0;

		while (index < text.length) {
			if (this.paste && this.pasteSafe) {
				const end = text.indexOf(PASTE_END, index);
				if (end >= 0) {
					forward += text.slice(index, end + PASTE_END.length);
					index = end + PASTE_END.length;
					this.paste = false;
					continue;
				}
				const rest = text.slice(index);
				const hold = prefixLengthAtEnd(rest, PASTE_END);
				forward += rest.slice(0, rest.length - hold);
				this.carryValue = rest.slice(rest.length - hold);
				index = text.length;
				continue;
			}

			// Fast path: a large paste can arrive without bracketed markers.
			// Forward ordinary text up to the next possible special sequence
			// instead of slicing the remainder once per character.
			const next = this.nextSpecialIndex(text, index);
			if (next > index) {
				forward += text.slice(index, next);
				index = next;
				continue;
			}

			const rest = text.slice(index);
			const special = this.matchSpecial(rest);
			if (special) {
				forward += rest.slice(0, special.index);
				if (special.kind === "detach") {
					this.carryValue = "";
					this.paste = false;
					return { forward, detach: true };
				}
				if (special.kind === "paste-start") {
					forward += rest.slice(special.index, special.index + special.length);
					this.paste = this.pasteSafe;
					index += special.index + special.length;
					continue;
				}
				// A stray paste end outside a paste is ordinary input.
				forward += rest.slice(special.index, special.index + special.length);
				index += special.index + special.length;
				continue;
			}

			const partial = this.partialSuffix(rest);
			if (partial > 0) {
				forward += rest.slice(0, rest.length - partial);
				this.carryValue = rest.slice(rest.length - partial);
				index = text.length;
				continue;
			}

			forward += rest[0]!;
			index += 1;
		}

		return { forward, detach: false };
	}

	/**
	 * Release a held suffix. If a paste was stalled on a partial end marker the
	 * paste is considered over, so subsequent keys are scanned again.
	 */
	flush(): string {
		const carry = this.carryValue;
		this.carryValue = "";
		if (carry && this.paste) this.paste = false;
		return carry;
	}

	reset(): void {
		this.carryValue = "";
		this.paste = false;
	}

	private nextSpecialIndex(text: string, start: number): number {
		let next = text.length;
		const escape = text.indexOf("\x1b", start);
		if (escape >= 0) next = escape;
		const legacy = text.indexOf(LEGACY_DETACH, start);
		if (legacy >= 0 && legacy < next) next = legacy;
		for (const sequence of this.extraDetach) {
			if (!sequence) continue;
			const index = text.indexOf(sequence, start);
			if (index >= 0 && index < next) next = index;
		}
		return next;
	}

	private matchSpecial(
		rest: string,
	): { index: number; length: number; kind: "detach" | "paste-start" | "paste-end" } | undefined {
		const candidates: Array<{
			index: number;
			length: number;
			kind: "detach" | "paste-start" | "paste-end";
		}> = [];

		for (const sequence of this.extraDetach) {
			if (!sequence) continue;
			const index = rest.indexOf(sequence);
			if (index >= 0) candidates.push({ index, length: sequence.length, kind: "detach" });
		}

		const legacy = rest.indexOf(LEGACY_DETACH);
		if (legacy >= 0) candidates.push({ index: legacy, length: 1, kind: "detach" });

		const kitty = KITTY_CTRL_BRACKET.exec(rest);
		// `:3` is a Kitty key release; it must not detach.
		if (kitty && kitty[1] !== "3") candidates.push({ index: kitty.index, length: kitty[0].length, kind: "detach" });

		const modify = MODIFY_OTHER_KEYS_CTRL_BRACKET.exec(rest);
		if (modify) candidates.push({ index: modify.index, length: modify[0].length, kind: "detach" });

		const pasteStart = rest.indexOf(PASTE_START);
		if (pasteStart >= 0) candidates.push({ index: pasteStart, length: PASTE_START.length, kind: "paste-start" });
		const pasteEnd = rest.indexOf(PASTE_END);
		if (pasteEnd >= 0) candidates.push({ index: pasteEnd, length: PASTE_END.length, kind: "paste-end" });

		return candidates.sort((a, b) => a.index - b.index || b.length - a.length)[0];
	}

	private partialSuffix(rest: string): number {
		let hold = 0;
		for (const candidate of DETACH_CANDIDATES) {
			const length = prefixLengthAtEnd(rest, candidate);
			if (length > hold) hold = length;
		}
		// Kitty/modifyOtherKeys sequences have variable alternate-key fields; a
		// prefix of any representative complete sequence is enough to wait.
		if (this.pasteSafe) {
			hold = Math.max(hold, prefixLengthAtEnd(rest, PASTE_START), prefixLengthAtEnd(rest, PASTE_END));
		}
		return hold;
	}
}

/** Length of the longest suffix of `text` that is a prefix of `candidate`. */
function prefixLengthAtEnd(text: string, candidate: string): number {
	const max = Math.min(text.length, candidate.length - 1);
	for (let length = max; length > 0; length -= 1) {
		if (candidate.startsWith(text.slice(text.length - length))) return length;
	}
	return 0;
}

// ---------------------------------------------------------------------------
// Child process

export interface PtyExit {
	exitCode: number;
	signal?: number | string;
}

/** The subset of node-pty's process API the handoff needs. */
export interface PtyProcessLike {
	readonly pid?: number;
	onData(listener: (data: string) => void): void | (() => void);
	onExit?(listener: (event: PtyExit) => void): void | (() => void);
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill?(signal?: string): void;
}

export interface PtySpawnOptions {
	name: string;
	cols: number;
	rows: number;
	cwd: string;
	env: NodeJS.ProcessEnv;
}

export interface PtySpawner {
	(file: string, args: string[], options: PtySpawnOptions): PtyProcessLike;
}

export interface PtySessionOptions {
	spawn: PtySpawner;
	file: string;
	args?: readonly string[];
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	cols: number;
	rows: number;
	/** TERM for the child PTY. Defaults to `xterm-256color` (truecolor + Kitty). */
	term?: string;
	/** The headless screen that mirrors the child. */
	screen: MirrorScreen;
	maxPendingQueries?: number;
}

export interface PtyAdoptOptions {
	/** An already-running PTY, for example a `PtyLaunchHandle` from the launcher. */
	process: PtyProcessLike;
	cols: number;
	rows: number;
	screen: MirrorScreen;
	maxPendingQueries?: number;
	/** Register for exit when the existing handle does not expose `onExit`. */
	onExit?: (listener: (event: PtyExit) => void) => void | (() => void);
	/** Stop the existing child when the handle has `stop()` instead of `kill()`. */
	stop?: () => void | Promise<void>;
}

/**
 * Parent-session metadata must not leak into a real child Pi. Pi itself strips
 * these before spawning shell tools; a handoff spawn is not a shell tool.
 */
const PARENT_SESSION_ENV = [
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"PI_PROVIDER",
	"PI_MODEL",
	"PI_REASONING_LEVEL",
	"OSC7577_TOKEN",
	// A nested PTY is not the Herdr pane owner. Inheriting its identity makes
	// the child's state extension report against and freeze the parent's pane.
	"HERDR_ENV",
	"HERDR_PANE_ID",
	"HERDR_WORKSPACE_ID",
	"HERDR_TAB_ID",
] as const;

export function childEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = { ...base };
	for (const key of PARENT_SESSION_ENV) delete env[key];
	return env;
}

/**
 * Arguments for a real interactive Pi child.
 *
 * Fullscreen is pinned so the child's frames live in the alt screen and vanish
 * on exit whatever mode the parent is in. A session file is only added when the
 * caller did not choose one; the RPC child for that Task must be gone first.
 */
export function piPtyArgs(options: { sessionFile?: string; args?: readonly string[] } = {}): string[] {
	const args = [...(options.args ?? [])];
	const has = (name: string) => args.some((arg) => arg === name || arg.startsWith(`${name}=`));
	if (options.sessionFile && !has("--session") && !has("--continue") && !has("--resume") && !has("--fork")) {
		args.push("--session", options.sessionFile);
	}
	if (!has("--tui-mode")) args.push("--tui-mode", "fullscreen");
	return args;
}

/**
 * Resolve `node-pty` lazily so the extension still loads in environments that
 * never open a real child TUI.
 */
export function nodePtySpawner(): PtySpawner {
	const require = createRequire(import.meta.url);
	let pty: { spawn: PtySpawner };
	try {
		pty = require("node-pty") as { spawn: PtySpawner };
	} catch {
		throw new Error("PTY handoff needs node-pty. Install it, or pass a PtySpawner to PtySession.");
	}
	return (file, args, options) => pty.spawn(file, args, options);
}

export class PtySession {
	readonly mirror: PtyMirror;
	private readonly options: PtySessionOptions;
	private process: PtyProcessLike | undefined;
	private _size: TerminalSize;
	private _exit: PtyExit | undefined;
	private readonly dataListeners = new Set<(data: string) => void>();
	private readonly exitListeners = new Set<(event: PtyExit) => void>();
	private exitRegistration: ((listener: (event: PtyExit) => void) => void | (() => void)) | undefined;
	private stopOverride: (() => void | Promise<void>) | undefined;
	private dataUnsubscribe: (() => void) | undefined;
	private exitUnsubscribe: (() => void) | undefined;
	private started = false;
	private disposed = false;

	constructor(options: PtySessionOptions) {
		this.options = options;
		this._size = { cols: clampDimension(options.cols), rows: clampDimension(options.rows) };
		this.mirror = new PtyMirror({
			cols: this._size.cols,
			rows: this._size.rows,
			screen: options.screen,
			maxPendingQueries: options.maxPendingQueries,
		});
		// A child spawned in the background is not visible yet; remember the
		// queries it asks so the first attach can answer them.
		this.mirror.setDetached(true);
	}

	/**
	 * Mirror a PTY that was launched elsewhere (the Task launcher already owns a
	 * real child). The caller keeps process ownership; this session owns only the
	 * mirror and the attach bookkeeping.
	 */
	static adopt(options: PtyAdoptOptions): PtySession {
		const session = new PtySession({
			spawn: () => options.process,
			file: "",
			cols: options.cols,
			rows: options.rows,
			screen: options.screen,
			maxPendingQueries: options.maxPendingQueries,
		});
		session.exitRegistration = options.onExit;
		session.stopOverride = options.stop;
		session.start();
		return session;
	}

	get pid(): number | undefined {
		return this.process?.pid;
	}

	get alive(): boolean {
		return !this.disposed && this.started && this.process !== undefined && this._exit === undefined;
	}

	get exited(): PtyExit | undefined {
		return this._exit;
	}

	get size(): TerminalSize {
		return { ...this._size };
	}

	get attached(): boolean {
		return !this.mirror.detached;
	}

	start(): this {
		if (this.started) throw new Error("PTY session already started");
		const processHandle = this.options.spawn(this.options.file, [...(this.options.args ?? [])], {
			name: this.options.term ?? "xterm-256color",
			cols: this._size.cols,
			rows: this._size.rows,
			cwd: this.options.cwd ?? process.cwd(),
			env: childEnvironment(this.options.env ?? process.env),
		});
		this.started = true;
		this.process = processHandle;
		const unsubscribeData = processHandle.onData((data) => {
			this.mirror.write(data);
			for (const listener of this.dataListeners) listener(data);
		});
		if (typeof unsubscribeData === "function") this.dataUnsubscribe = unsubscribeData;
		const registerExit =
			this.exitRegistration ?? (processHandle.onExit ? processHandle.onExit.bind(processHandle) : undefined);
		const unsubscribeExit = registerExit?.((event) => {
			this._exit = event;
			for (const listener of this.exitListeners) listener(event);
		});
		if (typeof unsubscribeExit === "function") this.exitUnsubscribe = unsubscribeExit;
		return this;
	}

	write(data: string): void {
		if (!data || !this.alive) return;
		this.process!.write(data);
	}

	resize(cols: number, rows: number): void {
		const next = { cols: clampDimension(cols), rows: clampDimension(rows) };
		if (next.cols === this._size.cols && next.rows === this._size.rows) return;
		this._size = next;
		this.mirror.resize(next.cols, next.rows);
		if (this.alive) this.process!.resize(next.cols, next.rows);
	}

	/** Called while the child is visible so terminal queries are not recorded for replay. */
	setAttached(attached: boolean): void {
		this.mirror.setDetached(!attached);
		if (attached) this.mirror.clearPendingQueries();
	}

	onData(listener: (data: string) => void): () => void {
		this.dataListeners.add(listener);
		return () => this.dataListeners.delete(listener);
	}

	onExit(listener: (event: PtyExit) => void): () => void {
		this.exitListeners.add(listener);
		if (this._exit) queueMicrotask(() => listener(this._exit!));
		return () => this.exitListeners.delete(listener);
	}

	serializedScreen(): string {
		return this.mirror.serialize();
	}

	/** Whether this session can be drawn inline instead of taking the terminal. */
	canComposite(): boolean {
		return this.mirror.supportsFrame();
	}

	/** Render the active viewport for the inline composite view. */
	screenFrame(cursorMarker?: string): ScreenFrame | undefined {
		return this.mirror.frame(cursorMarker);
	}

	/** Scroll the local mirror viewport; wheel events use this when no child mouse mode is active. */
	scrollLines(amount: number): void {
		this.mirror.scrollLines(amount);
	}

	scrollToBottom(): void {
		this.mirror.scrollToBottom();
	}

	mirrorState(): PtyMirrorState {
		return this.mirror.state();
	}

	replaySequence(): string {
		return this.mirror.replaySequence();
	}

	takePendingQueries(accept?: (query: string) => boolean): string {
		return this.mirror.takePendingQueries(accept);
	}

	whenMirrorIdle(timeoutMs = 500): Promise<void> {
		return this.mirror.whenIdle(timeoutMs);
	}

	kill(signal = "SIGTERM"): void {
		if (!this.alive) return;
		if (this.stopOverride) {
			void this.stopOverride();
			return;
		}
		this.process!.kill?.(signal);
	}

	dispose(): void {
		if (this.disposed) return;
		this.kill("SIGTERM");
		this.disposed = true;
		this.dataUnsubscribe?.();
		this.exitUnsubscribe?.();
		this.dataUnsubscribe = undefined;
		this.exitUnsubscribe = undefined;
		this.dataListeners.clear();
		this.exitListeners.clear();
		this.mirror.dispose();
	}
}

function clampDimension(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.max(1, Math.min(1000, Math.floor(value)));
}

function defaultEscapeFlushMs(): number {
	const configured = Number.parseInt(process.env.PI_TUI_ESC_TIMEOUT ?? "", 10);
	if (Number.isFinite(configured) && configured >= 0) return configured;
	return process.env.SSH_TTY || process.env.SSH_CONNECTION ? 120 : 30;
}

// ---------------------------------------------------------------------------
// TUI handoff

export type DetachReason = "key" | "exit" | "dispose" | "error";

export interface TuiTerminalLike {
	write?(data: string): void;
	setTitle?(title: string): void;
	setProgress?(active: boolean): void;
	setProgramStatus?(status: unknown): void;
	moveBy?(lines: number): void;
	hideCursor?(): void;
	showCursor?(): void;
	clearLine?(): void;
	clearFromCursor?(): void;
	clearScreen?(): void;
}

/** The slice of Pi's TUI the handoff suspends and resumes. */
export interface AttachTuiLike {
	stop(options?: { preserveScreen?: boolean }): void;
	start(): void;
	requestRender(force?: boolean): void;
	terminal?: TuiTerminalLike;
}

export interface AttachStdinLike {
	on(event: "data", listener: (data: string | Buffer) => void): unknown;
	removeListener?(event: "data", listener: (data: string | Buffer) => void): unknown;
	off?(event: "data", listener: (data: string | Buffer) => void): unknown;
	setRawMode?(mode: boolean): unknown;
	resume?(): unknown;
	pause?(): unknown;
	setEncoding?(encoding: BufferEncoding): unknown;
	isTTY?: boolean;
}

export interface AttachStdoutLike {
	write(data: string): unknown;
	on(event: "resize", listener: () => void): unknown;
	removeListener?(event: "resize", listener: () => void): unknown;
	off?(event: "resize", listener: () => void): unknown;
	readonly columns?: number;
	readonly rows?: number;
	readonly isTTY?: boolean;
}

/** Structural session interface, so tests and alternative PTY backends can join. */
export interface PtySessionLike {
	readonly pid?: number;
	readonly alive: boolean;
	readonly size: TerminalSize;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	setAttached(attached: boolean): void;
	onData(listener: (data: string) => void): () => void;
	onExit(listener: (event: PtyExit) => void): () => void;
	serializedScreen(): string;
	replaySequence(): string;
	takePendingQueries(accept?: (query: string) => boolean): string;
	whenMirrorIdle(timeoutMs?: number): Promise<void>;
	/**
	 * The optional compositing surface. `screenFrame` is what makes an inline
	 * child view possible; a session that only serializes can still be handed
	 * the whole terminal by `PtyAttachView`.
	 */
	screenFrame?(cursorMarker?: string): ScreenFrame | undefined;
	/** False when the mirror has no cell renderer, even if `screenFrame` exists. */
	canComposite?(): boolean;
	scrollLines?(amount: number): void;
	scrollToBottom?(): void;
	mirrorState?(): PtyMirrorState;
}

export interface PtyAttachViewOptions {
	session: PtySessionLike;
	tui: AttachTuiLike;
	stdin: AttachStdinLike;
	stdout: AttachStdoutLike;
	/** Extra literal detach sequences, in addition to legacy and Kitty Ctrl-]. */
	extraDetachSequences?: readonly string[];
	pasteSafe?: boolean;
	/** How long a split escape sequence waits before being forwarded. */
	escapeFlushMs?: number;
	/** Repaint delay after a resize so the terminal settles before we draw. */
	resizeRepaintMs?: number;
	/** Hide parent writes (title, progress, program status, images) while attached. */
	gateHostWrites?: boolean;
	/** Write a synchronous terminal restore if the process exits while attached. */
	installExitGuard?: boolean;
	onDetach?: (reason: DetachReason) => void;
	onError?: (error: unknown) => void;
}

type Mode = "detached" | "attaching" | "attached";

const GATED_TERMINAL_METHODS = [
	"write",
	"setTitle",
	"setProgress",
	"setProgramStatus",
	"moveBy",
	"hideCursor",
	"showCursor",
	"clearLine",
	"clearFromCursor",
	"clearScreen",
] as const;

interface GatedMethod {
	terminal: TuiTerminalLike;
	name: (typeof GATED_TERMINAL_METHODS)[number];
	original: (...args: unknown[]) => unknown;
	wrapper: (...args: unknown[]) => undefined;
}

/**
 * One attached interval. Create a view per reattach; the `PtySession` outlives it.
 *
 * The caller usually owns this from `ctx.ui.custom()`:
 * `const view = new PtyAttachView({ session, tui, stdin: process.stdin, stdout: process.stdout, onDetach: done });`
 * then `await view.attach()`.
 */
export class PtyAttachView {
	private readonly session: PtySessionLike;
	private readonly tui: AttachTuiLike;
	private readonly stdin: AttachStdinLike;
	private readonly stdout: AttachStdoutLike;
	private readonly writeOutput: (data: string) => void;
	private readonly filter: DetachFilter;
	private readonly escapeFlushMs: number;
	private readonly resizeRepaintMs: number;
	private readonly gateWrites: boolean;
	private readonly exitGuardEnabled: boolean;
	private readonly onDetach?: (reason: DetachReason) => void;
	private readonly onError?: (error: unknown) => void;

	private mode: Mode = "detached";
	private tuiStopped = false;
	private enteredAlt = false;
	private exited = false;
	private disposed = false;
	private detachNotified = false;

	private unsubscribeData: (() => void) | undefined;
	private unsubscribeExit: (() => void) | undefined;
	private carryTimer: ReturnType<typeof setTimeout> | undefined;
	private resizeTimer: ReturnType<typeof setTimeout> | undefined;
	private exitGuard: (() => void) | undefined;
	private gated: GatedMethod[] = [];
	private resizeHandler: (() => void) | undefined;
	private readonly stdinHandler: (data: string | Buffer) => void;

	constructor(options: PtyAttachViewOptions) {
		this.session = options.session;
		this.tui = options.tui;
		this.stdin = options.stdin;
		this.stdout = options.stdout;
		this.writeOutput = options.stdout.write.bind(options.stdout);
		this.filter = new DetachFilter({
			extraDetachSequences: options.extraDetachSequences,
			pasteSafe: options.pasteSafe,
		});
		this.escapeFlushMs = Math.max(0, options.escapeFlushMs ?? defaultEscapeFlushMs());
		this.resizeRepaintMs = Math.max(0, options.resizeRepaintMs ?? 60);
		this.gateWrites = options.gateHostWrites ?? true;
		this.exitGuardEnabled = options.installExitGuard ?? true;
		this.onDetach = options.onDetach;
		this.onError = options.onError;
		this.stdinHandler = (data) => this.handleStdin(data);

		this.subscribe();
	}

	get attached(): boolean {
		return this.mode === "attached";
	}

	/**
	 * Pi's `ctx.ui.custom()` component surface. While attached the TUI is
	 * stopped, so this renders nothing and input travels through the stdin
	 * bridge instead of `handleInput`.
	 */
	render(_width: number): readonly string[] {
		return [];
	}

	invalidate(): void {}

	handleInput(_data: string): void {}

	/** Take the terminal, paint the mirror, and start forwarding input. */
	async attach(): Promise<void> {
		if (this.disposed) throw new Error("PTY attach view is disposed");
		if (this.mode !== "detached") return;
		if (!this.session.alive) throw new Error("PTY child is not running");

		this.subscribe();
		this.mode = "attaching";
		this.exited = false;

		try {
			this.tui.stop({ preserveScreen: true });
			this.tuiStopped = true;
		} catch (error) {
			this.mode = "detached";
			throw error;
		}

		try {
			this.gateHostWrites(true);
			this.writeOutput(ENTER_ALT_SCREEN);
			this.enteredAlt = true;
			this.installExitGuard();

			const initial = this.terminalSize();
			this.session.resize(initial.cols, initial.rows);
			await this.session.whenMirrorIdle(500);

			if (this.disposed || this.mode !== "attaching") return;
			if (this.exited) {
				this.detach("exit");
				return;
			}

			// The terminal may have resized while the mirror was catching up.
			const size = this.terminalSize();
			if (size.cols !== this.session.size.cols || size.rows !== this.session.size.rows) {
				this.session.resize(size.cols, size.rows);
			}
			this.paint();
			this.session.setAttached(true);

			this.mode = "attached";
			this.installInput();
			// Query replies and keystrokes that arrived during the handoff are
			// buffered by the terminal until stdin resumes.
			this.resumeInput();
		} catch (error) {
			this.mode = "attached"; // make the cleanup path run in full
			this.detach("error");
			throw error;
		}
	}

	/** Return the terminal to the parent and stop forwarding input. */
	detach(reason: DetachReason = "dispose"): void {
		if (this.mode === "detached") {
			this.releaseSessionSubscriptions();
			this.notifyDetach(reason);
			return;
		}
		this.mode = "detached";
		this.clearCarryTimer();
		this.clearResizeTimer();
		this.filter.reset();
		this.removeInput();
		this.session.setAttached(false);
		this.uninstallExitGuard();

		try {
			if (this.enteredAlt) {
				this.writeOutput(terminalRestoreSequence({ leaveAltScreen: true }));
				this.enteredAlt = false;
			} else {
				this.writeOutput(terminalRestoreSequence({ leaveAltScreen: false }));
			}
		} catch (error) {
			this.reportError(error);
		}

		this.gateHostWrites(false);
		this.pauseInput();

		if (this.tuiStopped) {
			this.tuiStopped = false;
			try {
				this.tui.start();
				this.tui.requestRender(true);
			} catch (error) {
				this.reportError(error);
			}
		}

		// A detached view no longer represents an interval; do not keep the
		// session alive through this object if the owner forgets dispose().
		this.releaseSessionSubscriptions();
		this.notifyDetach(reason);
	}

	/** Resize the mirror and the child, then repaint after the terminal settles. */
	handleResize(cols?: number, rows?: number): void {
		if (this.mode === "detached") return;
		const size = cols !== undefined && rows !== undefined
			? { cols: clampDimension(cols), rows: clampDimension(rows) }
			: this.terminalSize();
		if (size.cols === this.session.size.cols && size.rows === this.session.size.rows) return;
		this.session.resize(size.cols, size.rows);
		this.scheduleResizeRepaint();
	}

	/** Run a pending resize repaint immediately (useful in tests and on shutdown). */
	flushResizeRepaint(): void {
		this.clearResizeTimer();
		if (this.mode === "attached") this.repaint();
	}

	/** Forward a held split escape sequence now. */
	flushInputCarry(): void {
		this.clearCarryTimer();
		const carry = this.filter.flush();
		if (carry && this.mode === "attached") this.session.write(carry);
	}

	dispose(): void {
		if (this.disposed) return;
		if (this.mode !== "detached") this.detach("dispose");
		this.disposed = true;
		this.clearCarryTimer();
		this.clearResizeTimer();
		this.uninstallExitGuard();
		this.gateHostWrites(false);
		this.releaseSessionSubscriptions();
		this.filter.reset();
	}

	private subscribe(): void {
		if (this.unsubscribeData && this.unsubscribeExit) return;
		this.unsubscribeData ??= this.session.onData((data) => this.handleChildData(data));
		this.unsubscribeExit ??= this.session.onExit(() => {
			this.exited = true;
			if (this.mode === "detached") return;
			void this.session.whenMirrorIdle(300).then(() => {
				if (this.mode !== "detached") this.detach("exit");
			});
		});
	}

	private releaseSessionSubscriptions(): void {
		this.unsubscribeData?.();
		this.unsubscribeExit?.();
		this.unsubscribeData = undefined;
		this.unsubscribeExit = undefined;
	}

	private terminalSize(): TerminalSize {
		const fallback = this.session.size;
		const cols = Number(this.stdout.columns);
		const rows = Number(this.stdout.rows);
		return {
			cols: Number.isFinite(cols) && cols > 0 ? clampDimension(cols) : fallback.cols,
			rows: Number.isFinite(rows) && rows > 0 ? clampDimension(rows) : fallback.rows,
		};
	}

	private paint(): void {
		const screen = this.session.serializedScreen();
		const modes = this.session.replaySequence();
		const queries = this.session.takePendingQueries();
		this.writeOutput(PAINT_PREFIX + screen + modes + SYNC_END);
		if (queries) this.writeOutput(queries);
	}

	private repaint(): void {
		try {
			this.paint();
		} catch (error) {
			this.reportError(error);
			this.detach("error");
		}
	}

	private handleChildData(data: string): void {
		// While attaching, the mirror already consumed the bytes. They will be in
		// the paint snapshot; forwarding them raw would duplicate the frame.
		if (this.mode !== "attached") return;
		try {
			this.writeOutput(data);
		} catch (error) {
			this.reportError(error);
			this.detach("error");
		}
	}

	private handleStdin(data: string | Buffer): void {
		if (this.mode !== "attached") return;
		const text = typeof data === "string" ? data : data.toString("utf8");
		const result = this.filter.push(text);
		try {
			if (result.forward) this.session.write(result.forward);
		} catch (error) {
			this.reportError(error);
			this.detach("error");
			return;
		}
		if (result.detach) {
			this.detach("key");
			return;
		}
		if (this.filter.carry) this.scheduleCarryFlush();
	}

	private installInput(): void {
		this.stdin.on("data", this.stdinHandler);
		if (this.resizeHandler === undefined) {
			this.resizeHandler = () => this.handleResize();
			this.stdout.on("resize", this.resizeHandler);
		}
	}

	private resumeInput(): void {
		this.stdin.setEncoding?.("utf8");
		this.stdin.setRawMode?.(true);
		this.stdin.resume?.();
	}

	private pauseInput(): void {
		try {
			this.stdin.setRawMode?.(false);
		} catch {
			// A non-TTY test stream or an already-restored terminal.
		}
		this.stdin.pause?.();
	}

	private removeInput(): void {
		if (this.stdin.removeListener) this.stdin.removeListener("data", this.stdinHandler);
		else this.stdin.off?.("data", this.stdinHandler);
		if (this.resizeHandler) {
			if (this.stdout.removeListener) this.stdout.removeListener("resize", this.resizeHandler);
			else this.stdout.off?.("resize", this.resizeHandler);
			this.resizeHandler = undefined;
		}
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

	private scheduleResizeRepaint(): void {
		this.clearResizeTimer();
		this.resizeTimer = setTimeout(() => {
			this.resizeTimer = undefined;
			if (this.mode === "attached") this.repaint();
		}, this.resizeRepaintMs);
		this.resizeTimer.unref?.();
	}

	private clearResizeTimer(): void {
		if (this.resizeTimer) clearTimeout(this.resizeTimer);
		this.resizeTimer = undefined;
	}

	private notifyDetach(reason: DetachReason): void {
		if (this.detachNotified) return;
		this.detachNotified = true;
		this.onDetach?.(reason);
	}

	private reportError(error: unknown): void {
		if (this.onError) this.onError(error);
	}

	/**
	 * Parent Pi writes outside its renderer (title, progress, OSC 7501, OSC 52,
	 * Kitty images) would land on the child's screen. Suppress them while the
	 * child owns the terminal and restore only the methods we replaced.
	 */
	private gateHostWrites(enabled: boolean): void {
		if (!this.gateWrites) return;
		if (!enabled) {
			for (const entry of this.gated.splice(0).reverse()) {
				if (entry.terminal[entry.name] === entry.wrapper) {
					(entry.terminal as Record<string, unknown>)[entry.name] = entry.original;
				}
			}
			return;
		}
		if (this.gated.length > 0) return;
		const terminal = this.tui.terminal;
		if (!terminal) return;
		for (const name of GATED_TERMINAL_METHODS) {
			const original = terminal[name];
			if (typeof original !== "function") continue;
			const wrapper = (): undefined => undefined;
			try {
				(terminal as Record<string, unknown>)[name] = wrapper;
			} catch {
				continue;
			}
			this.gated.push({ terminal, name, original: original as (...args: unknown[]) => unknown, wrapper });
		}
	}

	private installExitGuard(): void {
		if (!this.exitGuardEnabled) return;
		this.uninstallExitGuard();
		const sequence = terminalRestoreSequence({ leaveAltScreen: this.enteredAlt });
		this.exitGuard = () => {
			try {
				const fd = (this.stdout as { fd?: number }).fd;
				writeSync(typeof fd === "number" ? fd : 1, sequence);
			} catch {
				// Exit paths must never throw.
			}
		};
		process.on("exit", this.exitGuard);
	}

	private uninstallExitGuard(): void {
		if (!this.exitGuard) return;
		process.off("exit", this.exitGuard);
		this.exitGuard = undefined;
	}
}
