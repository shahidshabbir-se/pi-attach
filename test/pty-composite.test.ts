import assert from "node:assert/strict";
import { test } from "node:test";

import { CURSOR_MARKER, ScrollView, VStack } from "@earendil-works/pi-tui";
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";

import { focusedChildEscapeAction } from "../src/attach-switch.ts";
import { PtySession, type PtyExit, type PtyProcessLike, type PtySessionLike } from "../src/pty-attach.ts";
import {
	answerTerminalQueries,
	compositeChildRows,
	compositeReservedRows,
	isAnswerableTerminalQuery,
	PtyCompositeView,
	screenHasDismissPrompt,
	screenHasNavigableEditor,
	screenHasExplicitDialog,
} from "../src/pty-composite.ts";
import { createXtermScreen, type PtyMirrorState, type ScreenFrame, type TerminalSize } from "../src/pty-mirror.ts";
import { createScreenSwap } from "../src/screen-swap.ts";

test("single-line child draft can return to the parent list without stealing pickers or multiline input", () => {
	const rule = "────────────────────────────";
	assert.equal(screenHasNavigableEditor([rule, "", rule, "footer"]), true);
	assert.equal(screenHasNavigableEditor([rule, "typed text", rule, "footer"]), true);
	assert.equal(screenHasNavigableEditor([rule, "line one", "line two", rule, "footer"]), false);
	assert.equal(screenHasNavigableEditor([rule, "line one", "line two", rule, "footer"], 1), false);
	assert.equal(screenHasNavigableEditor([rule, "line one", "line two", rule, "footer"], 2), true);
	assert.equal(screenHasNavigableEditor([rule, "/", rule, "→ settings", "  model"]), false);
	assert.equal(screenHasExplicitDialog([rule, "/", rule, "→ settings", "  model"]), true);
	assert.equal(screenHasNavigableEditor([rule, "Subagents", "↑↓ navigate  enter select  escape/ctrl+c cancel", rule]), false);
	assert.equal(screenHasNavigableEditor(["unknown layout"]), false);
});

test("Down recognizes the child editor under a long model and activity status", () => {
	const top = "─ ⠙ Crystallizing… " + "─".repeat(45) + " $0.00 - opendesign/deepseek-v4.1-flash-eco - low - 0.8%/1.0M ─";
	const bottom = "─".repeat(Array.from(top).length);
	const screen = (rows: string[], below: string[] = []) => ["child transcript", top, ...rows, bottom, ...below, "child footer"];
	assert.equal(screenHasNavigableEditor(screen([""]), 2), true, "empty editor");
	assert.equal(screenHasNavigableEditor(screen(["some draft"]), 2), true, "single-line draft");
	assert.equal(screenHasNavigableEditor(screen(["first line", "next line"]), 2), false, "cursor can still move down");
	assert.equal(screenHasNavigableEditor(screen(["first line", "next line"]), 3), true, "cursor at the bottom of a draft");
	assert.equal(screenHasNavigableEditor(screen(["/"], ["→ settings", "  model"]), 2), false, "autocomplete keeps Down");
});

test("the child is one contiguous viewport, including a blank first row", () => {
	const session = new FakeSession();
	session.frameLines = ["", "CHILD HEADER", "BODY", "CHILD INPUT", "CHILD FOOTER"];
	const view = new PtyCompositeView({ session, tui: new FakeTui(), rows: () => 5, onExit: () => {} });
	assert.deepEqual(view.render(80), ["", "CHILD HEADER", "BODY", "CHILD INPUT", "CHILD FOOTER"]);
	assert.deepEqual(view.renderTopRow(80), [], "the split-row API no longer draws an out-of-band row");
	view.dispose();
});

test("a completed child frame is never sliced or reordered", () => {
	const session = new FakeSession();
	session.frameLines = ["ROW 0", "ROW 1", "ROW 2", "ROW 3"];
	const view = new PtyCompositeView({
		session,
		tui: new FakeTui(),
		rows: () => 4,
		splitTopRow: true,
		onExit: () => {},
	});
	assert.deepEqual(view.render(80), ["ROW 0", "ROW 1", "ROW 2", "ROW 3"], "the deprecated option cannot split the viewport");
	view.dispose();
});

class FakeTui {
	requests = 0;
	terminal = { rows: 40, columns: 120, kittyProtocolActive: false };
	requestRender(): void {
		this.requests += 1;
	}
}

class FakeSession implements PtySessionLike {
	alive = true;
	size: TerminalSize = { cols: 80, rows: 24 };
	writes: string[] = [];
	resizes: Array<[number, number]> = [];
	scrolls: number[] = [];
	bottoms = 0;
	queries = "";
	frameLines: string[] = [];
	cursor: { x: number; y: number } | undefined;
	alternate = false;
	viewportY = 0;
	baseY = 0;
	modes: number[] = [];
	cursorMarker = "";

	private dataListeners = new Set<(data: string) => void>();
	private exitListeners = new Set<(event: PtyExit) => void>();

	write(data: string): void {
		this.writes.push(data);
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
		this.size = { cols, rows };
	}
	setAttached(): void {}
	onData(listener: (data: string) => void): () => void {
		this.dataListeners.add(listener);
		return () => this.dataListeners.delete(listener);
	}
	onExit(listener: (event: PtyExit) => void): () => void {
		this.exitListeners.add(listener);
		return () => this.exitListeners.delete(listener);
	}
	serializedScreen(): string {
		return this.frameLines.join("\n");
	}
	replaySequence(): string {
		return "";
	}
	takePendingQueries(): string {
		const queries = this.queries;
		this.queries = "";
		return queries;
	}
	whenMirrorIdle(): Promise<void> {
		return Promise.resolve();
	}
	screenFrame(cursorMarker?: string): ScreenFrame | undefined {
		this.cursorMarker = cursorMarker ?? "";
		return {
			lines: [...this.frameLines],
			cursor: this.cursor,
			alternate: this.alternate,
			viewportY: this.viewportY,
			baseY: this.baseY,
		};
	}
	scrollLines(amount: number): void {
		this.scrolls.push(amount);
	}
	scrollToBottom(): void {
		this.bottoms += 1;
	}
	mirrorState(): PtyMirrorState {
		return {
			cols: this.size.cols,
			rows: this.size.rows,
			bytes: 0,
			pendingWrites: 0,
			modes: [...this.modes],
			kittyFlags: null,
			modifyOtherKeys: 0,
			cursorVisible: true,
			alternateScreen: this.alternate,
			pendingQueries: [],
		};
	}

	emitData(data: string): void {
		for (const listener of this.dataListeners) listener(data);
	}
	exit(event: PtyExit = { exitCode: 0 }): void {
		this.alive = false;
		for (const listener of this.exitListeners) listener(event);
	}
}

function view(
	session = new FakeSession(),
	tui = new FakeTui(),
	options: {
		rows?: () => number;
		onNavigate?: (direction: -1 | 1) => void;
		navigationActive?: () => boolean;
	} = {},
) {
	const exits: string[] = [];
	const errors: unknown[] = [];
	const component = new PtyCompositeView({
		session,
		tui,
		rows: options.rows ?? (() => 24),
		onNavigate: options.onNavigate,
		navigationActive: options.navigationActive,
		onExit: (reason) => exits.push(reason),
		onError: (error) => errors.push(error),
	});
	return { session, tui, exits, errors, component };
}

function mouse(overrides: Partial<Parameters<PtyCompositeView["handleMouse"]>[0]> = {}) {
	return {
		type: "press" as const,
		button: "left" as const,
		x: 2,
		y: 2,
		screenX: 2,
		screenY: 2,
		width: 80,
		height: 30,
		shift: false,
		alt: false,
		ctrl: false,
		...overrides,
	};
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("the composite view fills the area with the child and adds no chrome", () => {
	const f = view();
	f.session.frameLines = ["\x1b[31mchild output\x1b[0m", "second line"];
	f.component.render(80);

	assert.deepEqual(f.session.resizes, [[80, 24]], "the child gets the component's real viewport");
	assert.equal(f.session.cursorMarker, CURSOR_MARKER, "the child cursor is advertised to Pi");
	const lines = f.component.render(80);
	assert.equal(lines.length, 24, "the child screen is the whole component");
	assert.match(lines[0]!, /child output/);
	assert.match(lines[1]!, /second line/);
	assert.ok(!lines.some((line) => /composite|Ctrl-\]|wheel scroll|F4 bottom/.test(line)), "no duplicate navigation chrome");

	// A new width resizes once; an identical render is free.
	f.component.render(60);
	assert.deepEqual(f.session.resizes, [[80, 24], [60, 24]]);
	f.component.render(60);
	assert.equal(f.session.resizes.length, 2);

	f.component.dispose();
});

test("mouse rows map to the same child row that was painted", () => {
	const f = view();
	f.session.frameLines = ["", "ONE", "TWO"];
	f.session.modes = [1000, 1006];
	f.component.render(80);
	f.component.handleMouse(mouse({ type: "press", x: 1, y: 0 }));
	assert.equal(f.session.writes.at(-1), "\x1b[<0;2;1M", "row 0 is the child's own row 0");
	f.component.handleMouse(mouse({ type: "press", x: 1, y: 1 }));
	assert.equal(f.session.writes.at(-1), "\x1b[<0;2;2M");
	f.component.dispose();
});

test("the child rows follow the host's available space", () => {
	let rows = 24;
	const f = view(undefined, undefined, { rows: () => rows });
	f.component.render(80);
	assert.equal(f.session.resizes.at(-1)![1], 24);
	rows = 31;
	f.component.render(80);
	assert.equal(f.session.resizes.at(-1)![1], 31);
	f.component.dispose();
});

test("keys go to the child, Ctrl-] returns, and pasted detach bytes stay safe", () => {
	const f = view();
	f.component.render(80);

	f.component.handleInput("abc");
	f.component.handleInput("\x1b[A");
	assert.deepEqual(f.session.writes, ["abc", "\x1b[A"]);

	f.component.handleInput("\x1b[200~left\x1dright\x1b[201~");
	assert.equal(f.session.writes.at(-1), "\x1b[200~left\x1dright\x1b[201~");
	assert.deepEqual(f.exits, []);

	// Kitty Ctrl-] and its release: only the press detaches.
	f.component.handleInput("\x1b[93;5:3u");
	assert.deepEqual(f.exits, []);
	f.component.handleInput("\x1b[93;5u");
	assert.deepEqual(f.exits, ["key"]);
	f.component.dispose();
});

test("a split detach sequence is held until it is complete", () => {
	const f = view();
	f.component.render(80);
	f.component.handleInput("\x1b[93;5");
	assert.deepEqual(f.session.writes, [], "an incomplete detach sequence is not leaked to the child");
	f.component.handleInput("u");
	assert.deepEqual(f.exits, ["key"]);
	f.component.dispose();
});

test("Up and Down move the Parent selection instead of reaching the child", () => {
	const navigations: number[] = [];
	const f = view(undefined, undefined, { onNavigate: (direction) => navigations.push(direction) });
	f.component.render(80);

	f.component.handleInput("\x1b[A");
	f.component.handleInput("\x1b[B");
	assert.deepEqual(navigations, [-1, 1]);
	assert.deepEqual(f.session.writes, [], "the child never sees the navigation keys");

	f.component.handleInput("abc");
	assert.deepEqual(f.session.writes, ["abc"], "all other keys still belong to the child");
	f.component.dispose();
});

test("Up and Down reach a focused child picker when the Parent list does not own them", () => {
	// Reproduces the attached-child bug: typing /agents or /resume blurs the
	// Parent list, then Down moved the Parent list behind the child's picker.
	const navigations: number[] = [];
	let listFocused = false;
	const f = view(undefined, undefined, {
		onNavigate: (direction) => {
			navigations.push(direction);
			listFocused = true;
		},
		navigationActive: () => listFocused,
	});
	f.component.render(80);

	f.component.handleInput("\x1b[A");
	f.component.handleInput("\x1b[B");
	assert.deepEqual(navigations, [], "the Parent list is blurred");
	assert.deepEqual(f.session.writes, ["\x1b[A", "\x1b[B"], "the child picker owns both arrows");

	// Focusing the list gives it the arrows back, matching Claude navigation.
	listFocused = true;
	f.component.handleInput("\x1b[B");
	assert.deepEqual(navigations, [1]);
	assert.deepEqual(f.session.writes, ["\x1b[A", "\x1b[B"], "the child does not receive a list-owned arrow");
	f.component.dispose();
});

test("F4 scrolls the child to the bottom", () => {
	const f = view();
	f.component.render(80);
	f.component.handleInput("\x1bOS");
	assert.equal(f.session.bottoms, 1);
	assert.deepEqual(f.session.writes, [], "F4 is view chrome, not child input");
	f.component.dispose();
});

test("the wheel is forwarded when the child owns mouse input, and scrolls locally otherwise", () => {
	const f = view();
	f.component.render(80);

	f.session.alternate = true;
	f.session.modes = [1000, 1006];
	assert.deepEqual(f.session.scrolls, [], "no local scrollback in the alternate screen");
	assert.deepEqual(f.component.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: -2 })), {
		handled: true,
		render: true,
		focus: true,
	});
	assert.equal(f.session.writes.at(-1), "\x1b[<64;3;3M");

	f.session.alternate = false;
	f.session.modes = [];
	f.component.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 4 }));
	assert.deepEqual(f.session.scrolls, [4]);
	assert.equal(f.component.handleMouse(mouse({ type: "wheel", button: "none", wheelDelta: 4, y: 24 })), undefined);
	f.component.dispose();
});

test("mouse press, drag and release are re-encoded for the child", () => {
	const f = view();
	f.component.render(80);
	f.session.modes = [1002, 1006];

	const press = f.component.handleMouse(mouse({ type: "press", x: 4, y: 3, ctrl: true }));
	assert.equal(press?.capture, true);
	assert.equal(f.session.writes.at(-1), "\x1b[<16;5;4M");

	f.component.handleMouse(mouse({ type: "drag", x: 5, y: 3 }));
	assert.equal(f.session.writes.at(-1), "\x1b[<32;6;4M");

	f.component.handleMouse(mouse({ type: "release", x: 5, y: 3 }));
	assert.equal(f.session.writes.at(-1), "\x1b[<0;6;4m");

	f.session.modes = [1003, 1006];
	f.component.handleMouse(mouse({ type: "move", button: "none", x: 6, y: 3 }));
	assert.equal(f.session.writes.at(-1), "\x1b[<35;7;4M", "all-motion tracking forwards hover");

	assert.equal(f.component.handleMouse(mouse({ type: "click", x: 5, y: 3 })), undefined, "Pi's synthesized click is ignored");
	f.component.dispose();
});

test("startup queries are answered from the emulated screen", async () => {
	const f = view();
	f.tui.terminal.kittyProtocolActive = true;
	f.session.cursor = { x: 3, y: 2 };
	f.session.queries = "\x1b[?u\x1b[c\x1b[6n\x1b[14t\x1b[?25$p";
	f.session.modes = [25];
	f.component.render(80);
	f.session.queries = "\x1b[?u\x1b[c\x1b[6n\x1b[14t\x1b[?25$p";
	f.session.emitData("x");
	await tick();

	const replies = f.session.writes.join("");
	assert.ok(replies.includes("\x1b[?7u"));
	assert.ok(replies.includes("\x1b[?1;2c"));
	assert.ok(replies.includes("\x1b[3;4R"));
	assert.ok(replies.includes(`\x1b[4;${24 * 17};${80 * 9}t`));
	assert.ok(replies.includes("\x1b[?25;1$y"));
	f.component.dispose();
});

test("a child dialog keeps Escape for the child instead of the Parent stop key", () => {
	assert.equal(screenHasDismissPrompt(["Select a model", "  esc to cancel"]), true);
	assert.equal(screenHasDismissPrompt(["Working... (esc to interrupt)"]), true);
	assert.equal(screenHasDismissPrompt(["\x1b[2mEsc to go back\x1b[0m"]), true);
	assert.equal(screenHasDismissPrompt(["plain transcript"]), false);
	// The native /resume picker prints no "esc to cancel": its header and sort
	// line are what identify it, so Esc must close it instead of stopping the Task.
	const nativeResume = [
		"Resume Session (Current Folder)  ◉ Current Folder | ○ All  Name: All  Sort: Threaded",
		"tab scope · re:<pattern> regex · \"phrase\" exact",
		"ctrl+s sort · ctrl+n named · ctrl+d delete · ctrl+p path (off) · ctrl+r rename",
		">",
		"› PARENT_TRANSCRIPT  now",
		"  CHILD_PROMPT  now",
	];
	assert.equal(screenHasDismissPrompt(nativeResume), true);
	const paddedResume = [
		"─".repeat(80),
		"",
		nativeResume[0]!,
		...Array.from({ length: 8 }, () => ""),
		...nativeResume.slice(1),
		"─".repeat(80),
	];
	assert.equal(
		screenHasDismissPrompt(paddedResume),
		true,
		"a padded native picker is recognised outside the eight-line tail, inside the editor slot",
	);
	assert.equal(screenHasDismissPrompt(Array.from({ length: 10 }, (_, index) => (index === 0 ? "esc to cancel" : `line ${index}`))), false, "only the visible tail is considered");
	assert.equal(screenHasExplicitDialog(["Working... (esc to interrupt)"]), false, "a running-turn hint is not an open dialog");
	assert.equal(screenHasExplicitDialog(["Select a model", "  esc to cancel"]), true);
	assert.equal(screenHasExplicitDialog(nativeResume), true, "the native session picker is an open dialog");

	const f = view();
	f.session.frameLines = ["Select a model", "  esc to cancel"];
	f.component.render(80);
	assert.equal(f.component.hasDismissibleOverlay(), true);
	f.session.frameLines = ["normal child output"];
	f.component.render(80);
	assert.equal(f.component.hasDismissibleOverlay(), false);
	f.component.dispose();
});

const CHILD_COLS = 120;
const childRule = () => "─".repeat(CHILD_COLS);

/**
 * The child's transcript: header, the prompt that started the turn, the nested
 * Agent rows and the finished turn. It is deliberately tall so the editor slot
 * sits far below it, as in a real attached child.
 */
const CHILD_TRANSCRIPT = [
	"",
	"[Skills]",
	"  paseo, paseo-advisor, paseo-committee",
	"",
	"[Extensions]",
	"  pi-attach.ts, pty-control.ts, session-guard.ts",
	"",
	"",
	" CHILD_PROMPT_E2E",
	"",
	"",
	" ◇ Explore · Nested probe one · ↓ to manage",
	"",
	"",
	" ◇ Explore · Nested probe two · ↓ to manage",
	"",
	"",
	" CHILD_TURN_DONE",
	"",
	"",
	"",
];

/** The child's own Agent List (below the editor slot) and its footer. */
const CHILD_DOCK = [
	"  2 running · ↓ to manage",
	"  ◯ main",
	"  ◯ explore  Nested probe one                                            running · 16s",
	"  ◯ explore  Nested probe two                                            running · 16s",
	"/tmp/pi-attach-e2e/work • general-purpose: Live child probe",
	"↑20 ↓10 0.0%/128k (auto)                                                       fake-model",
];

/** An idle child: its editor between the two rules that delimit the slot. */
const IDLE_EDITOR = [childRule(), "", childRule()];

/** A real Pi `ui.select` dialog, as an attached child's `/agents` draws it. */
const AGENTS_PICKER = [
	childRule(),
	"",
	" Subagents",
	"",
	"   Explore · Nested probe one · running · 12s",
	" → Explore · Nested probe two · running · 12s",
	"",
	" ↑↓ navigate  enter select  escape/ctrl+c cancel",
	"",
	childRule(),
];

/** The real 37-row viewport of an attached child (Pi 1.7.0 in a 120x44 host). */
function attachedChildScreen(slot: string[], transcript: string[] = CHILD_TRANSCRIPT): string[] {
	const rows = [...transcript, ...slot, ...CHILD_DOCK];
	return [...rows, ...Array.from({ length: Math.max(0, 37 - rows.length) }, () => "")];
}

test("an attached child's /agents picker keeps Escape above the eight-row tail", () => {
	// The live end-to-end probe produced this exact layout: the child's own
	// Agent List and footer push the picker's hint to row 28 of 37. A fixed tail
	// of eight rows missed it, so Esc closed the picker and stopped the child.
	const screen = attachedChildScreen(AGENTS_PICKER);
	assert.equal(screen.length, 37);
	const hintRow = screen.findIndex((line) => line.includes("escape/ctrl+c cancel"));
	assert.equal(hintRow, 28, "the hint sits where the real capture puts it");
	assert.ok(screen.length - hintRow > 8, "the hint is outside the old eight-row tail");

	assert.equal(screenHasDismissPrompt(screen), true, "the child's picker owns Escape");
	assert.equal(screenHasExplicitDialog(screen), true, "a picker owns Escape even in a finished viewer");
	assert.equal(focusedChildEscapeAction("running", true, screenHasExplicitDialog(screen)), "forward");
	assert.equal(focusedChildEscapeAction("done", true, screenHasExplicitDialog(screen)), "forward");

	const f = view();
	f.session.frameLines = screen;
	f.component.render(CHILD_COLS);
	assert.equal(f.component.hasDismissibleOverlay(), true);
	assert.equal(f.component.hasExplicitDialog(), true);
	f.component.dispose();
});

test("a child transcript is never read as an open modal", () => {
	// A Subagent writing about Pi's own keys, or a session that quotes a picker
	// header, must not pin Escape to the child forever: only the editor slot
	// (where Pi mounts dialogs) may advertise a dismiss key.
	const transcript = [
		"The picker prints esc to cancel, and Resume Session pads its list.",
		" ctrl+s sort · ctrl+n named · ctrl+d delete · ctrl+p path (off)",
		"Resume Session (Current Folder) is the header Pi draws.",
		"↑↓ navigate  enter select  escape/ctrl+c cancel",
		"Done. The child is idle and takes input again.",
	];
	const screen = attachedChildScreen(IDLE_EDITOR, [...transcript, ...CHILD_TRANSCRIPT]);
	assert.equal(screen.length, 37);
	assert.equal(screenHasDismissPrompt(screen), false, "an idle child's editor owns no dialog");
	assert.equal(screenHasExplicitDialog(screen), false);

	// A transcript rule and hint immediately above the editor slot are still
	// transcript, not a dialog.
	const adjacent = attachedChildScreen(IDLE_EDITOR, [
		" CHILD FOLLOW-UP",
		" ↑↓ navigate  enter select  escape/ctrl+c cancel",
		childRule(),
		"",
	]);
	assert.equal(screenHasDismissPrompt(adjacent), false);
	assert.equal(screenHasExplicitDialog(adjacent), false);
});

test("a running turn's interrupt hint in the editor border belongs to the child", () => {
	// Pi embeds the work status in the editor's top border, and that row is the
	// second-to-last rule of the screen, so the dock window still sees it.
	const status = "── ⠋ Thinking ";
	const banner = status + "─".repeat(CHILD_COLS - status.length - " (esc to interrupt) ".length) + " (esc to interrupt) ";
	const screen = attachedChildScreen([banner, "live child input", childRule()]);
	assert.equal(screenHasDismissPrompt(screen), true, "Esc interrupts the child's own turn");
	assert.equal(screenHasExplicitDialog(screen), false, "a turn hint is not an open dialog");
	assert.equal(focusedChildEscapeAction("running", true, screenHasExplicitDialog(screen)), "forward");
	assert.equal(
		focusedChildEscapeAction("done", true, screenHasExplicitDialog(screen)),
		"close",
		"an idle viewer's startup help does not pin it open",
	);
});

test("a padded native session picker is found inside the editor slot", () => {
	// /resume pads its list, so its title and filter hints sit far above the
	// last eight rows; the transcript above it may itself contain rules.
	const sessions = Array.from({ length: 10 }, (_, index) => ` ${index === 0 ? "→ " : "  "}session ${index + 1} · main`);
	const picker = [
		childRule(),
		"",
		"Resume Session (Current Folder)                                  ◉ Current Folder | ○ All  Name: All  Sort: Threaded",
		"tab scope · re:<pattern> regex · \"phrase\" exact",
		"ctrl+s sort · ctrl+n named · ctrl+d delete · ctrl+p path (off) · ctrl+r rename",
		">",
		...sessions,
		"",
		childRule(),
	];
	const screen = attachedChildScreen(picker, [" CHILD_PROMPT", childRule(), "", " CHILD_TURN_DONE", ""]);
	assert.equal(screen.length, 37);
	assert.equal(screenHasDismissPrompt(screen), true);
	assert.equal(screenHasExplicitDialog(screen), true);
});

test("a child that paints no rule still keeps Escape for a hint in the tail", () => {
	// A different TUI (or a clipped dialog) may not draw Pi's rules at all.
	const screen = [...Array.from({ length: 20 }, (_, index) => `transcript ${index}`), "Select a model", "  esc to cancel"];
	assert.equal(screenHasDismissPrompt(screen), true);
	assert.equal(screenHasExplicitDialog(screen), true);
});

test("answerTerminalQueries handles the query forms Pi and other TUIs use", () => {
	const answers = answerTerminalQueries(
		"\x1b[>c\x1b[>0q\x1b[5n\x1b[16t\x1b[18t\x1b[?2026$p\x1b[?2004$p",
		{ cols: 100, rows: 30, kittyActive: false, modes: [2004] },
	);
	assert.ok(answers.includes("\x1b[>0;276;0c"));
	assert.ok(answers.includes("\x1bP>|xterm(370)\x1b\\"));
	assert.ok(answers.includes("\x1b[0n"));
	assert.ok(answers.includes("\x1b[6;17;9t"));
	assert.ok(answers.includes("\x1b[8;30;100t"));
	assert.ok(answers.includes("\x1b[?2026;1$y"));
	assert.ok(answers.includes("\x1b[?2004;1$y"));
	assert.equal(answerTerminalQueries("\x1b[999z", { cols: 80, rows: 24, kittyActive: false }), "");
	assert.equal(isAnswerableTerminalQuery("\x1b[c"), true);
	assert.equal(isAnswerableTerminalQuery("\x1b]11;?\x07"), false);
});

test("queries retained before the view opened are answered on the first update", async () => {
	const session = new FakeSession();
	session.queries = "\x1b[c";
	const f = view(session);
	await tick();
	assert.deepEqual(f.session.writes, ["\x1b[?1;2c"]);
	f.component.dispose();
});

test("a child exit closes the view after the last frame is parsed", async () => {
	const f = view();
	f.component.render(80);
	f.session.exit({ exitCode: 3 });
	assert.deepEqual(f.exits, [], "the final frame is allowed to settle first");
	await tick();
	assert.deepEqual(f.exits, ["exit"]);

	f.session.emitData("late");
	await tick();
	assert.deepEqual(f.exits, ["exit"]);
	f.component.dispose();
});

test("dispose unsubscribes and makes the view inert", () => {
	const f = view();
	f.component.render(80);
	f.component.dispose();
	const requests = f.tui.requests;
	f.session.emitData("ignored");
	f.component.handleInput("ignored");
	assert.equal(f.tui.requests, requests);
	assert.deepEqual(f.session.writes, []);
});

class FakePty implements PtyProcessLike {
	readonly pid = 4242;
	readonly writes: string[] = [];
	readonly resizes: Array<[number, number]> = [];
	private readonly data = new Set<(data: string) => void>();
	private readonly exits = new Set<(event: PtyExit) => void>();

	write(data: string): void {
		this.writes.push(data);
	}
	resize(cols: number, rows: number): void {
		this.resizes.push([cols, rows]);
	}
	kill(): void {}
	onData(listener: (data: string) => void): () => void {
		this.data.add(listener);
		return () => this.data.delete(listener);
	}
	onExit(listener: (event: PtyExit) => void): () => void {
		this.exits.add(listener);
		return () => this.exits.delete(listener);
	}
	emit(data: string): void {
		for (const listener of this.data) listener(data);
	}
}

test("a real PtySession provides the composited frame end to end", async (t) => {
	let screen;
	try {
		screen = createXtermScreen({ cols: 80, rows: 24, scrollback: 20 });
	} catch (error) {
		t.skip(`@xterm/headless not installed: ${String(error)}`);
		return;
	}
	const pty = new FakePty();
	const session = new PtySession({ spawn: () => pty, cols: 80, rows: 24, screen });
	session.start();
	try {
		assert.equal(PtyCompositeView.supported(session), true);
		const tui = new FakeTui();
		const component = new PtyCompositeView({
			session,
			tui,
			rows: () => 24,
			onExit: () => {},
		});
		pty.emit("hello from the child\r\nsecond line");
		await session.whenMirrorIdle(1000);
		const lines = component.render(80);
		assert.ok(lines.some((line) => line.includes("hello from the child")));
		assert.ok(lines.some((line) => line.includes("second line")));
		assert.ok(lines[0]!.includes(CURSOR_MARKER) || lines.some((line) => line.includes(CURSOR_MARKER)));
		component.dispose();
	} finally {
		session.dispose();
	}
});

test("a session without a screen frame is not compositable", () => {
	const session = new FakeSession();
	session.screenFrame = undefined;
	assert.equal(PtyCompositeView.supported(session), false);
	assert.throws(
		() =>
			new PtyCompositeView({
				session,
				tui: new FakeTui(),
				onExit: () => {},
			}),
		/cannot expose a composited screen/,
	);

	// A session can expose the method but still report that its mirror has no
	// cell renderer; that must fall back to a handoff, not draw a blank screen.
	const serializedOnly = new FakeSession();
	serializedOnly.canComposite = () => false;
	assert.equal(PtyCompositeView.supported(serializedOnly), false);
});

test("child rows use the terminal minus the Parent's reserved rows", () => {
	assert.equal(compositeChildRows(0), 4);
	assert.equal(compositeChildRows(12), 12);
	assert.equal(compositeChildRows(24, 8), 16);
	assert.equal(compositeChildRows(24, 8, "fullscreen"), 16, "a claimed transcript viewport leaves no extra row");
	assert.equal(compositeChildRows(100, 10), 90);
	assert.equal(compositeChildRows(Number.NaN), compositeChildRows(30));
});

test("reserved rows are counted from Pi's layout, including the document header", () => {
	const line = (count: number) => ({ render: () => Array.from({ length: count }, () => "x"), invalidate() {} });
	const document = { render: () => [], invalidate() {}, children: [line(1), line(0), line(50)] };
	const tui = {
		requestRender() {},
		children: [document, line(0), line(2), line(1), line(24), line(2), line(2)],
	};
	assert.equal(compositeReservedRows(tui, 80), 8);
	assert.equal(compositeChildRows(30, compositeReservedRows(tui, 80), "regular"), 22);
	assert.equal(compositeReservedRows({ requestRender() {} }, 80), 0, "an unknown layout reserves nothing");
});

const line = (...rows: string[]) => ({ render: () => rows, invalidate() {} });
const box = (...children: any[]) => ({
	children,
	render(width: number) {
		return this.children.flatMap((child: any) => child.render(width));
	},
	invalidate() {},
});
const containerLine = (...rows: string[]) => ({ ...line(...rows), children: [] as any[] });

function fullscreenHost(rows: number) {
	const header = line("PARENT HEADER");
	const loaded = line();
	const chat = containerLine("PARENT TRANSCRIPT");
	const doc = box(header, loaded, chat);
	const pending = box();
	const status = box();
	const agentList = containerLine("", "  main", "❯ Explore  Probe"); // Pi always emits a leading widget spacer
	const editor = box(line("parent editor"));
	const below = box();
	const footer = containerLine("parent footer");
	const selector = line();
	below.children.push(selector);
	const transcript = new ScrollView(doc as any, { follow: "end", primary: true });
	const dock = new VStack([
		{ component: pending, shrink: 1, minSize: 0 },
		{ component: status, shrink: 1, minSize: 0 },
		{ component: agentList, shrink: 1, minSize: 0 },
		{ component: editor, shrink: 1, minSize: 3 },
		{ component: below, shrink: 1, minSize: 0 },
		{ component: footer, shrink: 1, minSize: 0 },
	]);
	const layoutRoot = new VStack([
		{ component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
		{ component: dock, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
	]);
	const tui: any = {
		mode: "fullscreen",
		terminal: { rows, columns: 80 },
		children: [doc, pending, status, agentList, editor, below, footer],
		layoutRoot,
		requestRender() {},
	};
	return { tui, layoutRoot, transcript, editor, selector, rows };
}

test("a fullscreen host paints the child from row 0 with no gaps", () => {
	const rows = 10;
	const host = fullscreenHost(rows);
	const swap = createScreenSwap(host.tui, host.selector, line("parent transcript"))!;
	assert.equal(
		swap.activateWith(line(), { hideDocumentChrome: true, takeViewport: true }),
		true,
		"the host accepts the claimed transcript viewport",
	);
	assert.equal(host.layoutRoot.entries[0]!.minSize, 0, "fullscreen's reserved transcript row is released");

	const session = new FakeSession();
	session.frameLines = Array.from({ length: rows }, (_, index) => `CHILD ${index}`);
	const composite = new PtyCompositeView({
		session,
		tui: host.tui,
		rows: (width) => compositeChildRows(rows, compositeReservedRows(host.tui, width), "regular"),
		onExit: () => {},
	});
	host.editor.children[0] = composite as any;

	const frame = renderLayoutFrame(host.layoutRoot as any, 80, rows, () => {});
	const childRows = rows - 3; // two Agent List rows and the Parent footer
	assert.equal(composite.render(80).length, childRows, "the child fills exactly the free rows");
	assert.equal(frame.lines[0], "  main", "the empty above-editor spacer does not leave a top gap");
	assert.deepEqual(frame.lines.slice(0, 2), ["  main", "❯ Explore  Probe"]);
	assert.deepEqual(
		frame.lines.slice(2, 2 + childRows),
		Array.from({ length: childRows }, (_, index) => `CHILD ${index}`),
		"child rows 0..n are contiguous and complete",
	);
	assert.equal(frame.lines.at(-1), "parent footer");
	assert.ok(!frame.lines.slice(0, -1).includes(""), "no blank line sits between the child footer and the Parent chrome");

	swap.restore();
	assert.equal(host.layoutRoot.entries[0]!.minSize, 1, "the transcript row is handed back exactly");
	composite.dispose();
});
