import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { prepareChildSession, readSessionHeader } from "../src/session-tree.ts";

function root(): string {
	return fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-session-tree-"));
}

function sessionFile(dir: string, id: string, options: { parentSession?: string; messages?: string[]; timestamp?: string } = {}): string {
	const timestamp = options.timestamp ?? new Date().toISOString();
	const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	const header = {
		type: "session",
		version: 3,
		id,
		timestamp,
		cwd: "/work",
		...(options.parentSession ? { parentSession: options.parentSession } : {}),
	};
	const entries = (options.messages ?? []).map((text, index) => ({
		type: "message",
		id: `m${index}`,
		parentId: index === 0 ? null : `m${index - 1}`,
		timestamp,
		message: { role: "user", content: [{ type: "text", text }] },
	}));
	fs.writeFileSync(file, [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
	return file;
}

test("a new child gets a Pi session file in the Parent's session directory", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = prepareChildSession({
			sessionDir: dir,
			parentSessionFile: parent,
			cwd: "/work",
			now: () => new Date("2026-01-02T03:04:05.678Z"),
			newId: () => "child",
		});

		assert.equal(child.resumed, false);
		assert.equal(child.created, true);
		assert.equal(path.dirname(child.file), dir);
		assert.equal(path.basename(child.file), "2026-01-02T03-04-05-678Z_child.jsonl");
		assert.deepEqual(readSessionHeader(child.file), {
			type: "session",
			version: 3,
			id: "child",
			timestamp: "2026-01-02T03:04:05.678Z",
			cwd: "/work",
			parentSession: parent,
		});
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a child of an ephemeral Parent has no parentSession link", () => {
	const dir = root();
	try {
		const child = prepareChildSession({ sessionDir: dir, cwd: "/work", newId: () => "root-child" });
		assert.equal(readSessionHeader(child.file).parentSession, undefined);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("Pi's /resume discovery sees the child nested under its Parent", async () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent", { messages: ["parent prompt"] });
		const child = prepareChildSession({
			sessionDir: dir,
			parentSessionFile: parent,
			cwd: "/work",
			newId: () => "child",
		});
		const sessions = await SessionManager.list("/work", dir);
		const byId = new Map(sessions.map((session) => [session.id, session]));
		assert.equal(byId.get("parent")?.parentSessionPath, undefined);
		assert.equal(byId.get("child")?.parentSessionPath, parent);
		assert.equal(byId.get("child")?.path, child.file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("resuming under the same Parent continues the session in place", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { parentSession: parent, messages: ["keep me"] });
		const before = fs.readFileSync(child, "utf-8");

		const prepared = prepareChildSession({ sessionDir: dir, parentSessionFile: parent, cwd: "/work", resumeSessionFile: child });

		assert.equal(prepared.file, child);
		assert.equal(prepared.resumed, true);
		assert.equal(prepared.created, false);
		assert.equal(fs.readFileSync(child, "utf-8"), before);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a legacy child is copied into the Parent's session directory and linked", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const legacy = sessionFile(legacyDir, "legacy", { messages: ["from before"] });

		const prepared = prepareChildSession({ sessionDir: dir, parentSessionFile: parent, cwd: "/work", resumeSessionFile: legacy });

		assert.notEqual(prepared.file, legacy);
		assert.equal(path.dirname(prepared.file), dir);
		assert.equal(prepared.note, "linked a legacy child session to its Parent");
		const header = readSessionHeader(prepared.file);
		assert.equal(header.id, "legacy");
		assert.equal(header.parentSession, parent);
		const text = fs.readFileSync(prepared.file, "utf-8");
		assert.match(text, /from before/, "the conversation is carried over");
		assert.ok(fs.existsSync(legacy), "the old file stays for snapshots that still point at it");

		// A later resume reuses the adopted copy rather than making another one.
		const again = prepareChildSession({ sessionDir: dir, parentSessionFile: parent, cwd: "/work", resumeSessionFile: legacy });
		assert.equal(again.file, prepared.file);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("an adopted legacy session is forked, not re-parented, when another Parent resumes it", () => {
	const dir = root();
	try {
		const oldParent = sessionFile(dir, "old-parent");
		const newParent = sessionFile(dir, "new-parent");
		const legacyDir = path.join(dir, "subagents");
		fs.mkdirSync(legacyDir);
		const legacy = sessionFile(legacyDir, "legacy", { messages: ["first"] });

		const adopted = prepareChildSession({ sessionDir: dir, parentSessionFile: oldParent, cwd: "/work", resumeSessionFile: legacy });
		fs.appendFileSync(
			adopted.file,
			`${JSON.stringify({ type: "message", id: "m1", parentId: "m0", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "continued" }] } })}\n`,
		);

		const forked = prepareChildSession({
			sessionDir: dir,
			parentSessionFile: newParent,
			cwd: "/work",
			resumeSessionFile: legacy,
			now: () => new Date("2026-03-04T05:06:07.890Z"),
			newId: () => "forked-copy",
		});

		assert.notEqual(forked.file, adopted.file);
		assert.equal(readSessionHeader(forked.file).parentSession, newParent);
		assert.match(fs.readFileSync(forked.file, "utf-8"), /continued/, "the latest copy is the fork source");
		assert.equal(readSessionHeader(adopted.file).parentSession, oldParent, "the old Parent's copy is untouched");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a session resumed from a different Parent is forked instead of interleaved", () => {
	const dir = root();
	try {
		const oldParent = sessionFile(dir, "old-parent");
		const newParent = sessionFile(dir, "new-parent");
		const source = sessionFile(dir, "child", { parentSession: oldParent, messages: ["first parent"] });
		const original = fs.readFileSync(source, "utf-8");

		const prepared = prepareChildSession({
			sessionDir: dir,
			parentSessionFile: newParent,
			cwd: "/work",
			resumeSessionFile: source,
			now: () => new Date("2026-02-03T04:05:06.789Z"),
			newId: () => "forked",
		});

		assert.notEqual(prepared.file, source);
		assert.equal(path.basename(prepared.file), "2026-02-03T04-05-06-789Z_forked.jsonl");
		const header = readSessionHeader(prepared.file);
		assert.equal(header.id, "forked");
		assert.equal(header.parentSession, newParent);
		assert.match(fs.readFileSync(prepared.file, "utf-8"), /first parent/);
		assert.equal(fs.readFileSync(source, "utf-8"), original, "the original history is untouched");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a parentless session is linked in place when it is already discoverable", () => {
	const dir = root();
	try {
		const parent = sessionFile(dir, "parent");
		const child = sessionFile(dir, "child", { messages: ["legacy"] });
		const prepared = prepareChildSession({ sessionDir: dir, parentSessionFile: parent, cwd: "/work", resumeSessionFile: child });

		assert.equal(prepared.file, child);
		assert.equal(readSessionHeader(child).parentSession, parent);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a missing or invalid child session fails instead of silently starting fresh", () => {
	const dir = root();
	try {
		assert.throws(
			() => prepareChildSession({ sessionDir: dir, cwd: "/work", resumeSessionFile: path.join(dir, "missing.jsonl") }),
			/missing/,
		);
		const invalid = path.join(dir, "notes.jsonl");
		fs.writeFileSync(invalid, '{"type":"message"}\n');
		assert.throws(
			() => prepareChildSession({ sessionDir: dir, cwd: "/work", resumeSessionFile: invalid }),
			/Not a Pi session file/,
		);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
