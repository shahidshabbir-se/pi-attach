import assert from "node:assert/strict";
import { test } from "node:test";
import type { RenderEnv } from "../src/render.ts";
import type { Task } from "../src/tasks.ts";
import { createAttachedTranscript } from "../src/transcript-view.ts";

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

function body(text: string) {
	return { render: () => [text], invalidate() {} };
}

test("navigation and clock ticks refresh the header without rebuilding the transcript body", () => {
	let current = task({
		activity: "read render.ts",
		transcript: [
			{ kind: "prompt", text: "Map the repo" },
			{ kind: "assistant", text: "Found three entry points." },
			{ kind: "tool", text: "read render.ts", status: "ok" },
		],
	});
	let revision = 0;
	let spin = 0;
	let now = 5_000;
	const builds: Array<{ id: string; expanded: boolean }> = [];

	const view = createAttachedTranscript({
		getTask: () => current,
		getExpanded: () => false,
		getRevision: () => revision,
		env: () => env,
		spin: () => spin,
		now: () => now,
		buildBody: (entry, expanded) => {
			builds.push({ id: entry.id, expanded });
			return body(`body:${entry.transcript.length}`);
		},
	});

	const first = view.render(200);
	assert.equal(builds.length, 1);
	assert.match(first[0] ?? "", /4s/);
	assert.deepEqual(first.slice(-2), ["", "{accent:●} {dim:read render.ts}"]);

	// Repaints from arrow keys, hover, the one-second clock, and spinner frames.
	for (let index = 0; index < 20; index++) {
		now += 1_000;
		spin += 1;
		view.render(200);
	}

	assert.equal(builds.length, 1, "a repaint must not rebuild a long transcript");
	const latest = view.render(200);
	assert.match(latest[0] ?? "", /24s/, "the clock still advances");
	assert.match(latest.at(-1) ?? "", /read render\.ts/, "the activity line still follows the Task");
	assert.ok(latest.includes("body:3"), "the cached body is still drawn");

	// A transcript event bumps the revision, so the body is rebuilt.
	current = { ...current, transcript: [...current.transcript, { kind: "assistant", text: "One more." }] };
	view.render(200);
	assert.equal(builds.length, 1, "the body key is deliberate, not object identity");
	revision++;
	view.render(200);
	assert.equal(builds.length, 2);
	assert.ok(view.render(200).includes("body:4"));
});

test("switching Task, expanding tools, and invalidating rebuild the body", () => {
	let current: Task | undefined = task();
	let revision = 0;
	let expanded = false;
	const builds: Array<{ id: string; expanded: boolean }> = [];

	const view = createAttachedTranscript({
		getTask: () => current,
		getExpanded: () => expanded,
		getRevision: () => revision,
		env: () => env,
		buildBody: (entry, isExpanded) => {
			builds.push({ id: entry.id, expanded: isExpanded });
			return body(`${entry.id}:${isExpanded}`);
		},
	});

	assert.equal(view.render(200)[0]?.includes("explore"), true);
	assert.equal(builds.length, 1);

	current = task({ id: "sa-2", name: "Second task" });
	view.render(200);
	assert.equal(builds.length, 2, "a different Task cannot reuse the previous body");
	assert.deepEqual(builds.at(-1), { id: "sa-2", expanded: false });

	expanded = true;
	assert.ok(view.render(200).includes("sa-2:true"));
	assert.equal(builds.length, 3);
	assert.deepEqual(builds.at(-1), { id: "sa-2", expanded: true });

	view.invalidate();
	view.render(200);
	assert.equal(builds.length, 4);

	current = undefined;
	assert.deepEqual(view.render(200), []);
	assert.equal(builds.length, 4, "no Task means no body build");
});

test("the worktree line stays above the rule, and a missing transcript is handed to the body", () => {
	let current = task({ environmentKind: "worktree", worktreeBranch: "pi-attach/map-repo-abc123" });
	let revision = 0;
	const view = createAttachedTranscript({
		getTask: () => current,
		getExpanded: () => false,
		getRevision: () => revision,
		env: () => env,
		buildBody: (entry) => body(entry.transcriptMissing ? "missing body" : "normal body"),
	});

	const lines = view.render(200);
	assert.match(lines[0] ?? "", /explore/);
	assert.match(lines[1] ?? "", /worktree pi-attach\/map-repo-abc123/);
	assert.match(lines[2] ?? "", /─/);
	assert.ok(lines.includes("normal body"));

	current = task({ transcriptMissing: true });
	view.render(200);
	assert.ok(!view.render(200).includes("missing body"), "the body waits for its revision");
	revision += 1;
	assert.ok(view.render(200).includes("missing body"));
});
