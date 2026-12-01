import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	SESSION_VERSION,
	discardEmptySession,
	discardUnusedSession,
	isParentSessionFile,
	isSessionInitialized,
	ownershipIssueMessage,
	prepareChildSession,
	readPiAttachTaskId,
	readSessionHeader,
	sessionNeedsAgentPrompt,
	sessionOwnershipIssue,
} from "../src/session-tree.ts";

const TASK = "sa-test";

function root(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-session-tree-"));
}

function sessionFile(
	dir: string,
	id: string,
	options: {
		parentSession?: string;
		taskId?: string;
		messages?: string[];
		systemPrompt?: string;
		timestamp?: string;
		version?: number;
	} = {},
): string {
	const timestamp = options.timestamp ?? new Date().toISOString();
	const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	const header = {
		type: "session",
		version: options.version ?? CURRENT_SESSION_VERSION,
		id,
		timestamp,
		cwd: "/work",
		...(options.parentSession ? { parentSession: options.parentSession } : {}),
		...(options.taskId ? { piAttach: { taskId: options.taskId } } : {}),
	};
	const entries: Array<Record<string, unknown>> = [];
	let parentId: string | null = null;
	if (options.systemPrompt !== undefined) {
		const entryId = `s${entries.length}`;
		entries.push({
			type: "message",
			id: entryId,
			parentId,
			timestamp,
			message: { role: "system", content: "", sections: { addendum: options.systemPrompt } },
		});
		parentId = entryId;
	}
	for (const text of options.messages ?? []) {
		const entryId = `m${entries.length}`;
		entries.push({
			type: "message",
			id: entryId,
			parentId,
			timestamp,
			message: { role: "user", content: [{ type: "text", text }] },
		});
		parentId = entryId;
	}
	fs.writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	return file;
}

function prepare(dir: string, options: { parentSessionFile?: string; resumeSessionFile?: string; taskId?: string; newId?: () => string; now?: () => Date } = {}) {
	return prepareChildSession({
		sessionDir: dir,
		parentSessionFile: options.parentSessionFile,
		cwd: "/work",
		taskId: options.taskId ?? TASK,
		resumeSessionFile: options.resumeSessionFile,
		newId: options.newId,
		now: options.now,
	});
}

test("a new child gets a Pi session file in the Parent's session directory", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = prepare(dir, { parentSessionFile: parent, newId: () => "child", now: () => new Date("2026-01-02T03:04:05.678Z") });

		assert.equal(child.created, true);
		assert.equal(child.needsPrompt, true);
		assert.equal(path.dirname(child.file), dir);
		assert.equal(path.basename(child.file), "2026-01-02T03-04-05-678Z_child.jsonl");
		assert.equal(SESSION_VERSION, CURRENT_SESSION_VERSION);
		const header = readSessionHeader(child.file);
		assert.deepEqual(header, {
			type: "session",
			version: CURRENT_SESSION_VERSION,
			id: "child",
			timestamp: "2026-01-02T03:04:05.678Z",
			cwd: "/work",
			piAttach: { taskId: TASK },
			parentSession: parent,
		});
		assert.equal(readPiAttachTaskId(header), TASK);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a child of an ephemeral Parent has no parentSession link", () => {
	const dir = root();
	try {
		const child = prepare(dir, { newId: () => "root-child" });
		const header = readSessionHeader(child.file);
		assert.equal(header.parentSession, undefined);
		assert.equal(readPiAttachTaskId(header), TASK);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi's /resume discovery sees the child nested under its Parent", async () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent", { messages: ["parent prompt"] });
		const child = prepare(dir, { parentSessionFile: parent, newId: () => "child" });
		const sessions = await SessionManager.list("/work", dir);
		const byId = new Map(sessions.map((session) => [session.id, session]));
		assert.equal(byId.get("parent")?.parentSessionPath, undefined);
		assert.equal(byId.get("child")?.parentSessionPath, parent);
		assert.equal(byId.get("child")?.path, child.file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("resuming the Task's own session under the same Parent continues in place", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { parentSession: parent, taskId: TASK, messages: ["keep me"], systemPrompt: "Explore." });
		const before = fs.readFileSync(child, "utf-8");

		const prepared = prepare(dir, { parentSessionFile: parent, resumeSessionFile: child });

		assert.equal(prepared.file, child);
		assert.equal(prepared.created, false);
		assert.equal(prepared.needsPrompt, false, "the persisted system message is reused");
		assert.equal(fs.readFileSync(child, "utf-8"), before);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("resuming a marked session without a recorded prompt asks for the agent prompt", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { parentSession: parent, taskId: TASK, messages: ["legacy"] });

		const prepared = prepare(dir, { parentSessionFile: parent, resumeSessionFile: child });

		assert.equal(prepared.file, child);
		assert.equal(prepared.needsPrompt, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a legacy child is copied to a new id and linked; the old file is untouched", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const legacy = sessionFile(legacyDir, "legacy", { messages: ["from before"] });
		const original = fs.readFileSync(legacy, "utf-8");

		const prepared = prepare(dir, {
			parentSessionFile: parent,
			resumeSessionFile: legacy,
			newId: () => "legacy-copy",
			now: () => new Date("2026-04-05T06:07:08.901Z"),
		});

		assert.notEqual(prepared.file, legacy);
		assert.equal(path.dirname(prepared.file), dir);
		assert.equal(prepared.note, "copied a legacy child session into the Parent's session directory");
		assert.equal(prepared.needsPrompt, true);
		const header = readSessionHeader(prepared.file);
		assert.equal(header.id, "legacy-copy");
		assert.equal(header.parentSession, parent);
		assert.equal(readPiAttachTaskId(header), TASK);
		assert.match(fs.readFileSync(prepared.file, "utf-8"), /from before/, "the conversation is carried over");
		assert.equal(fs.readFileSync(legacy, "utf-8"), original, "the old file is never rewritten");

		// The launcher records the copy as the Task's session; a later resume
		// continues that marked copy in place rather than copying again.
		const again = prepare(dir, { parentSessionFile: parent, resumeSessionFile: prepared.file });
		assert.equal(again.file, prepared.file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a stale legacy copy is not reused after the source grows", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const legacy = sessionFile(legacyDir, "legacy", { messages: ["first"] });

		const first = prepare(dir, {
			parentSessionFile: parent,
			resumeSessionFile: legacy,
			newId: () => "copy-one",
			now: () => new Date("2026-04-05T06:07:08.901Z"),
		});
		fs.appendFileSync(
			legacy,
			`${JSON.stringify({ type: "message", id: "m9", parentId: "m0", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "continued" }] } })}\n`,
		);

		const second = prepare(dir, {
			parentSessionFile: parent,
			resumeSessionFile: legacy,
			newId: () => "copy-two",
			now: () => new Date("2026-05-06T07:08:09.012Z"),
		});

		assert.notEqual(second.file, first.file);
		assert.match(fs.readFileSync(second.file, "utf-8"), /continued/);
		assert.doesNotMatch(fs.readFileSync(first.file, "utf-8"), /continued/, "the stale copy is left alone");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a session owned by another Parent is copied into a new file, not interleaved", () => {
	const dir = root();
	try {
		const oldParent = sessionFile(dir, "old-parent");
		const newParent = sessionFile(dir, "new-parent");
		const source = sessionFile(dir, "child", { parentSession: oldParent, taskId: TASK, messages: ["first parent"], systemPrompt: "Explore." });
		const original = fs.readFileSync(source, "utf-8");

		const prepared = prepare(dir, {
			parentSessionFile: newParent,
			resumeSessionFile: source,
			now: () => new Date("2026-02-03T04:05:06.789Z"),
			newId: () => "forked",
		});

		assert.notEqual(prepared.file, source);
		assert.equal(path.basename(prepared.file), "2026-02-03T04-05-06-789Z_forked.jsonl");
		assert.equal(prepared.needsPrompt, false);
		const header = readSessionHeader(prepared.file);
		assert.equal(header.id, "forked");
		assert.equal(header.parentSession, newParent);
		assert.equal(readPiAttachTaskId(header), TASK);
		assert.match(fs.readFileSync(prepared.file, "utf-8"), /first parent/);
		assert.equal(fs.readFileSync(source, "utf-8"), original, "the original history is untouched");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a parentless legacy session is copied, never linked in place", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { messages: ["legacy"] });
		const original = fs.readFileSync(child, "utf-8");

		const prepared = prepare(dir, { parentSessionFile: parent, resumeSessionFile: child, newId: () => "linked" });

		assert.notEqual(prepared.file, child);
		assert.equal(readSessionHeader(prepared.file).parentSession, parent);
		assert.equal(readSessionHeader(child).parentSession, undefined);
		assert.equal(fs.readFileSync(child, "utf-8"), original);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a same-Parent file without a Task marker is refused instead of adopted", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const sibling = sessionFile(dir, "sibling", { parentSession: parent, messages: ["someone else's history"] });
		assert.throws(
			() => prepare(dir, { parentSessionFile: parent, resumeSessionFile: sibling }),
			/did not create for this Task/,
		);
		assert.doesNotMatch(fs.readFileSync(sibling, "utf-8"), /piAttach/, "the sibling was not rewritten");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("ownership problems are reportable before a resume is queued", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { parentSession: parent, taskId: TASK, messages: ["ours"] });
		const sibling = sessionFile(dir, "sibling", { parentSession: parent, taskId: "sa-other", messages: ["theirs"] });
		const legacy = sessionFile(dir, "legacy", { parentSession: parent, messages: ["old sibling"] });

		assert.equal(sessionOwnershipIssue({ source: child, sessionDir: dir, parentSessionFile: parent, taskId: TASK }), undefined);
		assert.deepEqual(sessionOwnershipIssue({ source: parent, sessionDir: dir, parentSessionFile: parent, taskId: TASK }), { code: "parent-session" });
		assert.deepEqual(sessionOwnershipIssue({ source: sibling, sessionDir: dir, parentSessionFile: parent, taskId: TASK }), { code: "other-task", taskId: "sa-other" });
		assert.deepEqual(sessionOwnershipIssue({ source: legacy, sessionDir: dir, parentSessionFile: parent, taskId: TASK }), { code: "unmarked-sibling" });
		assert.match(ownershipIssueMessage({ code: "other-task", taskId: "sa-other" }), /belongs to a different Subagent/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an untouched prepared copy can be discarded even though it is not empty", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const legacy = sessionFile(legacyDir, "legacy", { messages: ["copied history"] });
		const prepared = prepare(dir, { parentSessionFile: parent, resumeSessionFile: legacy, newId: () => "prepared" });
		assert.equal(prepared.created, true);
		assert.equal(isSessionInitialized(prepared.file), true, "the copy starts with the source's entries");

		const stat = fs.statSync(prepared.file);
		assert.equal(discardUnusedSession(prepared.file, TASK, { size: stat.size, mtimeMs: stat.mtimeMs }), true);
		assert.equal(fs.existsSync(prepared.file), false, "the untouched copy is removed");
		assert.equal(fs.existsSync(legacy), true, "the source is untouched");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the Parent session cannot be resumed as its own child", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent", { messages: ["parent history"] });
		assert.throws(() => prepare(dir, { parentSessionFile: parent, resumeSessionFile: parent }), /Parent session as its own child/);

		const copy = sessionFile(dir, "parent", { timestamp: "2026-01-01T00:00:00.000Z", parentSession: parent, taskId: TASK, messages: ["copied history"] });
		// A different path with the Parent's id is still the Parent's history.
		assert.throws(() => prepare(dir, { parentSessionFile: parent, resumeSessionFile: copy, newId: () => "x" }), /copy of the Parent session/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a session owned by another Task is refused", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const other = sessionFile(dir, "other", { parentSession: parent, taskId: "sa-other", messages: ["not ours"] });
		assert.throws(
			() => prepare(dir, { parentSessionFile: parent, resumeSessionFile: other }),
			/owned by another Task/,
		);
		assert.equal(readPiAttachTaskId(readSessionHeader(other)), "sa-other");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("untrusted header id, timestamp and parentSession cannot escape the session directory", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const evil = path.join(legacyDir, "evil.jsonl");
		const header = {
			type: "session",
			version: 3,
			id: "../../escape",
			timestamp: "../../escape",
			cwd: "/work",
			parentSession: "../../elsewhere",
		};
		const entry = { type: "message", id: "m0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "x" } };
		fs.writeFileSync(evil, `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);

		const prepared = prepare(dir, {
			parentSessionFile: parent,
			resumeSessionFile: evil,
			newId: () => "safe-copy",
			now: () => new Date("2026-06-07T08:09:10.123Z"),
		});

		assert.equal(path.dirname(prepared.file), dir);
		assert.equal(path.basename(prepared.file), "2026-06-07T08-09-10-123Z_safe-copy.jsonl");
		assert.equal(fs.existsSync(path.join(dir, "..", "..", "escape.jsonl")), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a header-only session is not resumable, and an empty file can be discarded", () => {
	const dir = root();
	try {
		const child = prepare(dir, { newId: () => "empty" });
		assert.equal(isSessionInitialized(child.file), false);
		assert.equal(sessionNeedsAgentPrompt(child.file), true);

		fs.appendFileSync(
			child.file,
			`${JSON.stringify({ type: "message", id: "m0", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "hi" } })}\n`,
		);
		assert.equal(isSessionInitialized(child.file), true);
		assert.equal(discardEmptySession(child.file, TASK), false, "a session with entries is kept");
		assert.ok(fs.existsSync(child.file));

		const empty = prepare(dir, { newId: () => "discard-me" });
		assert.equal(discardEmptySession(empty.file, TASK), true);
		assert.equal(fs.existsSync(empty.file), false);

		const other = prepare(dir, { newId: () => "not-ours" });
		assert.equal(discardEmptySession(other.file, "sa-other"), false, "another Task's file is not removed");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the Parent session is recognized through an alias path", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const alias = path.join(dir, "parent-alias.jsonl");
		fs.symlinkSync(parent, alias);
		assert.equal(isParentSessionFile(parent, parent), true);
		assert.equal(isParentSessionFile(alias, parent), true);
		assert.equal(isParentSessionFile(path.join(dir, "child.jsonl"), parent), false);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing or invalid child session fails instead of silently starting fresh", () => {
	const dir = root();
	try {
		assert.throws(() => prepare(dir, { resumeSessionFile: path.join(dir, "missing.jsonl") }), /missing/);
		const invalid = path.join(dir, "notes.jsonl");
		fs.writeFileSync(invalid, '{"type":"message"}\n');
		assert.throws(() => prepare(dir, { resumeSessionFile: invalid }), /Not a Pi session file/);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
