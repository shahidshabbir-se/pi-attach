import assert from "node:assert/strict";
import { test } from "node:test";
import {
	agentListHint,
	agentListLayout,
	agentListLines,
	deliveryHeadline,
	formatActivity,
	stateGlyph,
	attachedHeader,
	attachedLines,
	formatElapsed,
	formatToolCall,
	agentLabel,
	launchLine,
	pickerLine,
	usageLine,
	type AgentRow,
	type RenderEnv,
} from "../src/render.ts";
import type { Task } from "../src/tasks.ts";

const env: RenderEnv = {
	style: {
		fg: (token, text) => `{${token}:${text}}`,
		bold: (text) => `*${text}*`,
	},
	fit: (text, width) => (text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`),
	wrap: (text) => text.split("\n"),
};

function task(overrides: Partial<Task> = {}): Task {
	return {
		id: "sa-1",
		agent: "explore",
		name: overrides.name ?? overrides.title ?? "Map the repository",
		title: overrides.title ?? "Map the repository",
		prompt: "Map the repository",
		state: "running",
		createdAt: 1_000,
		startedAt: 1_000,
		transcript: [],
		...overrides,
	};
}

const rows = (tasks: Task[], selected: number): AgentRow[] => [
	{ kind: "main", selected: selected === 0 },
	...tasks.map((entry, index) => ({ kind: "task" as const, task: entry, selected: selected === index + 1 })),
];

test("keyboard selection is the marker; only mouse hover uses the native background", () => {
	const themed: RenderEnv = { ...env, style: { ...env.style, bg: (token, text) => `[${token}]${text}` } };
	const list: AgentRow[] = [
		{ kind: "main", selected: true },
		{ kind: "task", task: task(), selected: true },
		{ kind: "task", task: task({ id: "sa-2" }), selected: false, hovered: true },
	];
	const lines = agentListLines(list, { width: 120, now: 2000, maxRows: 8, env: themed });
	assert.doesNotMatch(lines[0]!, /^\[selectedBg\]/, "main selection is a marker only");
	assert.doesNotMatch(lines[1]!, /^\[selectedBg\]/, "task selection is a marker only");
	assert.match(lines[2]!, /^\[selectedBg\]/, "hover keeps pointer feedback");
});

test("elapsed times read naturally", () => {
	assert.equal(formatElapsed(0), "0s");
	assert.equal(formatElapsed(45_000), "45s");
	assert.equal(formatElapsed(64_000), "1m04s");
	assert.equal(formatElapsed(3_900_000), "1h05m");
});

test("tool calls are described the way the built-in rows describe them", () => {
	assert.equal(formatToolCall("bash", { command: "ls -la" }), "$ ls -la");
	assert.equal(formatToolCall("read", { path: "src/a.ts" }), "read src/a.ts");
	assert.equal(formatToolCall("grep", { pattern: "TODO" }), "grep TODO");
	assert.equal(formatToolCall("task", { agent: "explore" }), "task explore");
	assert.equal(formatToolCall("mystery", { nth: 1 }), "mystery");
});

test("hints sit above the list and describe the current focus", () => {
	assert.equal(agentListHint({ focused: true, childOpen: true, liveSelection: true }), "↑↓ select · enter switch · x stop · esc focus child");
	assert.equal(agentListHint({ focused: true, childOpen: true, liveSelection: false }), "↑↓ select · enter switch · esc focus child");
	assert.equal(agentListHint({ focused: true, liveSelection: false }), "↑↓ select · enter view · esc close list");
	assert.equal(agentListHint({ focused: true, resumeSelection: true }), "↑↓ select · enter resume · esc close list");
	assert.equal(
		agentListHint({ focused: true, childOpen: true, resumeSelection: true }),
		"↑↓ select · enter resume · esc focus child",
		"a finished nested row says what Enter does, even beside a composed child",
	);
	assert.equal(agentListHint({ focused: false, childOpen: true, childFocused: true, liveSelection: true }), "esc stop agent · ↓ list");
	assert.equal(agentListHint({ focused: false, childOpen: true, childFocused: true, liveSelection: false }), "↓ list");
	assert.equal(agentListHint({ focused: false, activeCount: 2 }), "2 running · ↓ to manage");
	assert.equal(agentListHint({ focused: false, activeCount: 0 }), undefined);
});

test("the Agent List is absent when no subagent exists", () => {
	assert.deepEqual(agentListLines([{ kind: "main", selected: false }], { width: 80, now: 0, maxRows: 8, env }), []);
});

test("main shows an active/inactive glyph next to the selection marker", () => {
	const active = agentListLines([{ kind: "main", selected: true, active: true }, { kind: "task", task: task(), selected: false }], {
		width: 120,
		now: 2_000,
		maxRows: 8,
		env,
	});
	const inactive = agentListLines([{ kind: "main", selected: false, active: false }, { kind: "task", task: task(), selected: true }], {
		width: 120,
		now: 2_000,
		maxRows: 8,
		env,
	});
	assert.match(active[0] ?? "", /^\{accent:❯ \}\{accent:●\} \{accent:\*main\*\}$/);
	assert.match(inactive[0] ?? "", /^  \{dim:◯\} \{dim:main\}$/);
});

test("rows show the agent, task title, state, and elapsed time", () => {
	const lines = agentListLines(rows([task()], 1), { width: 120, now: 13_000, maxRows: 8, env });
	assert.equal(lines.length, 2);
	assert.match(lines[0] ?? "", /main/);
	assert.match(lines[1] ?? "", /explore/);
	assert.match(lines[1] ?? "", /Map the repository/);
	assert.match(lines[1] ?? "", /running · 12s/);
});

test("the selected row is marked only while the list has focus", () => {
	const withFocus = agentListLines(rows([task()], 1), { width: 120, now: 2_000, maxRows: 8, env });
	const withoutFocus = agentListLines(rows([task()], 0), { width: 120, now: 2_000, maxRows: 8, env });
	assert.match(withFocus[1] ?? "", /^\{accent:❯ \}/);
	assert.doesNotMatch(withoutFocus[1] ?? "", /❯/);
	assert.match(withoutFocus[0] ?? "", /❯.*main/);
});

test("overflow collapses into summary rows while keeping the selection visible", () => {
	const many = Array.from({ length: 12 }, (_, index) => task({ id: `sa-${index}`, title: `task ${index}` }));
	const first = agentListLines(rows(many, 1), { width: 120, now: 2_000, maxRows: 3, env });
	const last = agentListLines(rows(many, 12), { width: 120, now: 2_000, maxRows: 3, env });

	assert.match(first[1] ?? "", /task 0/);
	assert.match(first.at(-1) ?? "", /\+9 more/);
	assert.match(last.at(-1) ?? "", /task 11/);
	assert.match(last[1] ?? "", /\+9 more/);
});

test("finished rows say transcript missing when it is", () => {
	const lines = agentListLines(rows([task({ state: "done", endedAt: 4_000, transcriptMissing: true })], 0), {
		width: 120,
		now: 9_000,
		maxRows: 8,
		env,
	});
	assert.match(lines[1] ?? "", /transcript missing/);
});

test("the Attach view shows the prompt, output, tools, and a way back", () => {
	const lines = attachedLines(
		task({
			transcript: [
				{ kind: "prompt", text: "Map the repo" },
				{ kind: "tool", text: "read a.ts", status: "ok" },
				{ kind: "assistant", text: "Found three entry points." },
			],
		}),
		{ width: 200, env },
	);

	const text = lines.join("\n");
	assert.match(text, /Map the repo/);
	assert.match(text, /read a\.ts/);
	assert.match(text, /Found three entry points\./);
	assert.match(text, /running/);
	assert.match(text, /working/);
});

test("the Attach header renders without touching the transcript", () => {
	let markdownCalls = 0;
	let toolCalls = 0;
	let wrapCalls = 0;
	const guarded: RenderEnv = {
		...env,
		wrap: (text, width) => {
			wrapCalls++;
			return env.wrap(text, width);
		},
		markdown: (text) => {
			markdownCalls++;
			return text.split("\n");
		},
		tool: () => {
			toolCalls++;
			return [];
		},
	};
	const long = task({
		transcript: Array.from({ length: 500 }, (_, index) => ({ kind: "assistant" as const, text: `answer ${index}` })),
	});
	const header = attachedHeader(long, { width: 120, env: guarded, now: 5_000 });

	assert.equal(header.length, 2);
	assert.match(header[0] ?? "", /explore/i);
	assert.match(header[1] ?? "", /─/);
	assert.equal(markdownCalls, 0, "the header must not render Markdown");
	assert.equal(toolCalls, 0, "the header must not render tool cards");
	assert.equal(wrapCalls, 0, "the header must not wrap transcript text");
});

test("a finished Attach view stops advertising the stop key", () => {
	const text = attachedLines(task({ state: "done", endedAt: 2_000 }), { width: 200, env }).join("\n");
	assert.doesNotMatch(text, /working/);
});

test("a missing transcript is stated instead of rendering an empty view", () => {
	const text = attachedLines(task({ transcriptMissing: true }), { width: 200, env }).join("\n");
	assert.match(text, /missing/);
});

test("a failed Attach view shows the error", () => {
	const text = attachedLines(task({ state: "failed", error: "provider timed out" }), { width: 200, env }).join("\n");
	assert.match(text, /provider timed out/);
});

test("usage is summarised for the interface", () => {
	assert.equal(usageLine(undefined), undefined);
	assert.equal(
		usageLine({ turns: 3, inputTokens: 12_400, outputTokens: 900, costUsd: 0.031, contextPercent: 12, model: "x/y" }),
		"3 turns · 12.4k in · 900 out · $0.031 · ctx 12% · x/y",
	);
});

test("the launch entry offers management only for live tasks", () => {
	const line = launchLine("explore", "Map the repository", env);
	assert.equal(line, "{accent:◇} *Explore* {dim:·} Map the repository");
	assert.doesNotMatch(line, /background|ctrl\+o|↓/);
	for (const state of ["running", "queued"] as const) {
		assert.match(launchLine("explore", "Task", env, state), /↓ to manage/);
	}
	for (const state of ["done", "failed", "stopped"] as const) {
		assert.doesNotMatch(launchLine("explore", "Task", env, state), /↓ to manage/);
	}
	assert.equal(agentLabel("general"), "General");
	assert.equal(agentLabel("code-reviewer"), "Code-reviewer");
});

test("no rendered line exceeds the width", () => {
	const lines = agentListLines(rows([task({ title: "a very long task title that keeps going and going" })], 1), {
		width: 20,
		now: 2_000,
		maxRows: 8,
		env,
	});
	for (const line of lines) assert.ok(line.length <= 20, line);
});

test("a row shows the Task name, not the delegated prompt or its live activity", () => {
	const lines = agentListLines(rows([task({ activity: "read src/router.ts", name: "Inspect ADR Files" })], 1), {
		width: 120,
		now: 2_000,
		maxRows: 8,
		env,
	});
	assert.match(lines[1] ?? "", /Inspect ADR Files/);
	assert.doesNotMatch(lines[1] ?? "", /read src\/router\.ts/);
});

test("token usage is on every row, cost only on the selected one", () => {
	const finished = task({ state: "done", endedAt: 9_000, usage: { turns: 11, inputTokens: 22_300, outputTokens: 4_700, costUsd: 0.004 } });
	const selected = agentListLines(rows([finished], 1), { width: 140, now: 9_000, maxRows: 8, env });
	const plain = agentListLines(rows([finished], 0), { width: 140, now: 9_000, maxRows: 8, env });
	assert.match(plain[1] ?? "", /27\.0k tok/);
	assert.doesNotMatch(plain[1] ?? "", /\$0\.004/);
	assert.match(selected[1] ?? "", /\$0\.004/);
});

test("narrow rows degrade instead of wrapping", () => {
	const finished = task({ state: "done", endedAt: 9_000, usage: { turns: 11, inputTokens: 22_300 } });
	for (const width of [120, 80, 60, 40, 20]) {
		const lines = agentListLines(rows([finished], 1), { width, now: 9_000, maxRows: 8, env });
		for (const line of lines) assert.ok(line.length <= width, `${width}: ${line}`);
	}
	const narrow = agentListLines(rows([finished], 1), { width: 40, now: 9_000, maxRows: 8, env });
	assert.doesNotMatch(narrow[1] ?? "", /11t/);
});

test("the delegated prompt is a message block with one label, not stacked chevrons", () => {
	const text = attachedLines(task({ transcript: [{ kind: "prompt", text: "Do the thing" }] }), { width: 120, env }).join("\n");
	assert.match(text, /From main/);
	assert.doesNotMatch(text, /❯/);
});

test("assistant text is not decorated with a bullet", () => {
	const text = attachedLines(task({ transcript: [{ kind: "assistant", text: "Plain answer" }] }), { width: 120, env }).join("\n");
	assert.match(text, /Plain answer/);
	assert.doesNotMatch(text, /● Plain answer/);
});

test("a delivery is one line that carries the outcome, duration and usage", () => {
	const usage = { turns: 4, inputTokens: 9_000, outputTokens: 700, costUsd: 0.002 };
	const line = deliveryHeadline("done", "general", "Inspect the project", env, { expanded: false, usage, elapsedMs: 34_000 });
	assert.match(line, /Explore|General/);
	assert.match(line, /Inspect the project/);
	assert.match(line, /completed · ctrl\+o · \/agents to view\}$/);
	assert.doesNotMatch(line, /34s|4t|9\.0k/);
	assert.equal(line.split("\n").length, 1);
});

test("the expanded delivery drops the hint, and failures say failed", () => {
	const expanded = deliveryHeadline("done", "general", "t", env, { expanded: true, elapsedMs: 2_000, usage: { turns: 4, inputTokens: 9_000, outputTokens: 700 } });
	assert.match(expanded, /completed · 2s · 4t · 9\.0k in · 700 out/);
	assert.doesNotMatch(expanded, /ctrl\+o/);
	assert.match(expanded, /\/agents to view/);
	for (const state of ["done", "failed", "stopped"] as const) {
		assert.match(deliveryHeadline(state, "explore", "t", env, { expanded: false }), /\/agents to view/);
	}
	assert.match(deliveryHeadline("failed", "explore", "t", env, { expanded: false }), /✗.*failed/);
	assert.match(deliveryHeadline("stopped", "explore", "t", env, { expanded: false }), /■.*stopped/);
});

test("activity labels stay short and identify the tool", () => {
	assert.equal(formatActivity("read", { path: "src/render.ts" }), "read render.ts");
	assert.equal(formatActivity("bash", { command: "cd /home/shahid/.pi && rg needle" }), "bash cd /home/shahid/.pi");
	assert.equal(formatActivity("grep", { pattern: "TODO" }), "grep TODO");
	assert.equal(formatActivity("find", { glob: "**/*.ts" }), "find **/*.ts");
	assert.equal(formatActivity("task", { agent: "explore" }), "task explore");
	assert.equal(formatActivity("mystery", {}), "mystery");
	assert.ok(formatActivity("bash", { command: "x".repeat(200) }).length <= 42);
});

test("a running Task is static by default and can animate", () => {
	assert.equal(stateGlyph("running"), "●");
	assert.equal(stateGlyph("done"), "✓");
	const frames = ["·", "•", "●", "•"];
	assert.equal(stateGlyph("running", { spin: 0, frames }), "·");
	assert.equal(stateGlyph("running", { spin: 2, frames }), "●");
	assert.equal(stateGlyph("running", { spin: 4, frames }), "·", "frames wrap");
});

test("state glyphs can be replaced without touching code", () => {
	const glyphs = { queued: "Q", done: "D", failed: "F", stopped: "S" };
	assert.equal(stateGlyph("done", { glyphs }), "D");
	const lines = agentListLines(rows([task({ state: "done", endedAt: 2_000 })], 0), { width: 120, now: 2_000, maxRows: 8, env, glyphs });
	assert.match(lines[1] ?? "", /\{success:D\}/);
});

test("a configured frame set reaches the Agent List and the Subagent view", () => {
	const running = task({ activity: "read tasks.ts" });
	const frames = ["·", "•", "●", "•"];
	const frame0 = agentListLines(rows([running], 0), { width: 120, now: 2_000, maxRows: 8, env, spin: 0, frames })[1] ?? "";
	const frame2 = agentListLines(rows([running], 0), { width: 120, now: 2_000, maxRows: 8, env, spin: 2, frames })[1] ?? "";
	assert.match(frame0, /\{accent:·\}/);
	assert.match(frame2, /\{accent:●\}/);
	const view = attachedLines(running, { width: 120, env, spin: 2, frames }).join("\n");
	assert.match(view, /\{accent:●\}/);
});

test("the picker line identifies the agent, name, state, time and tokens", () => {
	const finished = task({ state: "done", endedAt: 9_000, usage: { inputTokens: 8_700, outputTokens: 200 } });
	assert.equal(pickerLine(finished, 9_000), "Explore · Map the repository · done · 8s · 8.9k tok");
});

test("the layout maps every line to the row the mouse would hit", () => {
	const first = task({ id: "sa-1", name: "First" });
	const second = task({ id: "sa-2", name: "Second" });
	const layout = agentListLayout(rows([first, second], 0), { width: 120, now: 2_000, maxRows: 8, env });
	assert.deepEqual(layout.hit, ["main", "sa-1", "sa-2"]);

	const many = Array.from({ length: 5 }, (_, index) => task({ id: `sa-${index}`, name: `task ${index}` }));
	const overflow = agentListLayout(rows(many, 0), { width: 120, now: 2_000, maxRows: 2, env });
	assert.equal(overflow.lines.length, overflow.hit.length, "one hit entry per line");
	assert.equal(overflow.hit.at(-1), null, "the +N more line is not clickable");
	assert.match(overflow.lines.at(-1) ?? "", /\+3 more/);
	assert.deepEqual(overflow.hit.slice(0, 3), ["main", "sa-0", "sa-1"]);
});

test("nested rows use the same mouse hover background as direct rows", () => {
	const themed: RenderEnv = { ...env, style: { ...env.style, bg: (token, text) => `[${token}]${text}` } };
	const parent = task({ id: "sa-parent", name: "Write the docs" });
	const rows: AgentRow[] = [
		{ kind: "main", selected: false },
		{ kind: "task", task: parent, selected: false },
		{ kind: "task", task: task({ id: "sa-kid", name: "Find the ADRs" }), selected: false, depth: 1, hovered: true },
	];
	const layout = agentListLayout(rows, { width: 120, now: 2_000, maxRows: 8, env: themed });
	assert.match(layout.lines[2] ?? "", /^\[selectedBg\]/, "a hovered nested row is highlighted");
});

test("nested rows indent, mark their Parent with a count, and carry a routed hit target", () => {
	const parent = task({ id: "sa-parent", name: "Write the docs", descendants: 0 } as Partial<Task>);
	const key = "nested:sa-parent:sa-kid";
	const rows: AgentRow[] = [
		{ kind: "main", selected: false, active: true },
		{ kind: "task", task: parent, selected: false, active: false, descendants: 1 },
		{ kind: "task", task: task({ id: "sa-kid", agent: "Explore", name: "Find the ADRs" }), selected: true, depth: 1, hitId: key },
	];
	const layout = agentListLayout(rows, { width: 200, now: 2_000, maxRows: 8, env });
	const text = layout.lines.join("\n");
	assert.match(text, /\(\+1\)/, "the Parent row counts its descendants");
	assert.match(text, /└/, "the nested Task is drawn under its Parent");
	assert.match(layout.lines[2] ?? "", /\{accent:❯ \}/, "a nested row can be selected");
	assert.equal(layout.hit[1], "sa-parent");
	assert.equal(layout.hit[2], key, "a nested row routes through the child that owns it");
});
