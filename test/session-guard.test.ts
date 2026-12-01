import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	SESSION_GUARD_ENV,
	SESSION_GUARD_FILES_ENV,
	SESSION_GUARD_OWN_ENV,
	SESSION_GUARD_PARENT_ENV,
	SESSION_GUARD_TASK_ENV,
	evaluateParentSessionSwitch,
	evaluateSessionSwitch,
	registerSessionGuard,
	sessionGuardExtensionPath,
	type SessionGuardEnvironment,
} from "../src/session-guard.ts";

function writeSession(
	file: string,
	options: { id: string; parentSession?: string; taskId?: string; cwd?: string; messages?: string[] },
): void {
	const cwd = options.cwd ?? path.dirname(file);
	const header: Record<string, unknown> = { type: "session", version: 3, id: options.id, timestamp: "2026-01-01T00:00:00.000Z", cwd };
	if (options.parentSession) header.parentSession = options.parentSession;
	if (options.taskId) header.piAttach = { taskId: options.taskId };
	const lines = [JSON.stringify(header)];
	for (const message of options.messages ?? []) lines.push(JSON.stringify({ type: "message", message: { role: "user", content: message } }));
	fs.writeFileSync(file, `${lines.join("\n")}\n`);
}

function environment(options: Partial<SessionGuardEnvironment> = {}): SessionGuardEnvironment {
	return {
		active: true,
		manifests: [],
		...options,
	};
}

class FakeApi {
	readonly handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	on(event: string, handler: (event: unknown, ctx: unknown) => unknown): () => void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);
		return () => this.handlers.set(event, (this.handlers.get(event) ?? []).filter((entry) => entry !== handler));
	}
	emit(event: string, payload: unknown, ctx: unknown): unknown {
		let result: unknown;
		for (const handler of this.handlers.get(event) ?? []) result = handler(payload, ctx) ?? result;
		return result;
	}
}

function context(sessionFile: string | undefined, mode = "tui") {
	const notices: string[] = [];
	const ctx = {
		mode,
		ui: {
			notify(message: string) {
				notices.push(message);
			},
		},
		sessionManager: { getSessionFile: () => sessionFile },
	};
	return { ctx: ctx as unknown as ExtensionContext, notices };
}

test("the guard allows /new, own sessions and own forks", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-allow-"));
	try {
		const parent = path.join(dir, "parent.jsonl");
		const child = path.join(dir, "child.jsonl");
		const fork = path.join(dir, "fork.jsonl");
		const forkOfFork = path.join(dir, "fork-of-fork.jsonl");
		writeSession(parent, { id: "parent" });
		writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
		writeSession(fork, { id: "fork", parentSession: child });
		writeSession(forkOfFork, { id: "fork-of-fork", parentSession: fork });
		const base = environment({ parentSessionFile: parent, taskId: "sa-child", ownSessionFile: child });

		assert.deepEqual(evaluateSessionSwitch(undefined, base), { allow: true });
		assert.deepEqual(evaluateSessionSwitch(child, base), { allow: true });
		assert.deepEqual(evaluateSessionSwitch(fork, base), { allow: true });
		assert.deepEqual(evaluateSessionSwitch(forkOfFork, base), { allow: true });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the guard blocks the Parent, a Parent copy, marked siblings and same-Parent legacy files", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-block-"));
	try {
		const parent = path.join(dir, "parent.jsonl");
		const child = path.join(dir, "child.jsonl");
		const sibling = path.join(dir, "sibling.jsonl");
		const legacy = path.join(dir, "legacy.jsonl");
		const parentCopy = path.join(dir, "parent-copy.jsonl");
		writeSession(parent, { id: "parent" });
		writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
		writeSession(sibling, { id: "sibling", parentSession: parent, taskId: "sa-sibling" });
		writeSession(legacy, { id: "legacy", parentSession: parent });
		writeSession(parentCopy, { id: "parent", parentSession: parent, taskId: "sa-copy" });
		const base = environment({ parentSessionFile: parent, taskId: "sa-child", ownSessionFile: child });

		for (const [target, label] of [
			[parent, "Parent session"],
			[parentCopy, "Parent session"],
			[sibling, "another live Subagent"],
			[legacy, "another live Subagent"],
		] as const) {
			const decision = evaluateSessionSwitch(target, base);
			assert.equal(decision.allow, false, target);
			if (!decision.allow) assert.match(decision.reason, new RegExp(label));
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the guard refuses unowned roots, other Parents' sessions, lateral /new files and unreadable headers", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-unowned-"));
	try {
		const parent = path.join(dir, "parent.jsonl");
		const child = path.join(dir, "child.jsonl");
		const fresh = path.join(dir, "fresh.jsonl");
		const otherParent = path.join(dir, "other-parent.jsonl");
		const otherChild = path.join(dir, "other-child.jsonl");
		const lateral = path.join(dir, "lateral-new.jsonl");
		const unreadable = path.join(dir, "unreadable.jsonl");
		writeSession(parent, { id: "parent" });
		writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
		writeSession(fresh, { id: "fresh" });
		writeSession(otherParent, { id: "other-parent" });
		writeSession(otherChild, { id: "other-child", parentSession: otherParent, taskId: "sa-other" });
		writeSession(lateral, { id: "lateral", parentSession: otherChild });
		fs.writeFileSync(unreadable, "{not json}\n");
		const base = environment({ parentSessionFile: parent, taskId: "sa-child", ownSessionFile: child });

		for (const [target, reason] of [
			[fresh, /not created by this Subagent/],
			[otherParent, /not created by this Subagent/],
			[otherChild, /another live Subagent/],
			[lateral, /another live Subagent/],
			[unreadable, /not created by this Subagent/],
		] as const) {
			const decision = evaluateSessionSwitch(target, base);
			assert.equal(decision.allow, false, target);
			if (!decision.allow) assert.match(decision.reason, reason);
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("a live manifest is checked before an unreadable header is allowed", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-unreadable-"));
	try {
		const parent = path.join(dir, "parent.jsonl");
		const child = path.join(dir, "child.jsonl");
		const live = path.join(dir, "live.jsonl");
		const ownRoot = path.join(dir, "own-new-root.jsonl");
		writeSession(parent, { id: "parent" });
		writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
		fs.writeFileSync(live, "partial header without a newline");
		writeSession(ownRoot, { id: "own-new-root" });
		const manifest = path.join(dir, "manifest.json");
		fs.writeFileSync(
			manifest,
			`${JSON.stringify({
				pid: 1,
				parentSessionFile: parent,
				sessions: [
					{ file: live, taskId: "sa-sibling" },
					{ file: ownRoot, taskId: "sa-child" },
				],
			})}\n`,
		);
		const base = environment({ parentSessionFile: parent, taskId: "sa-child", ownSessionFile: child, manifests: [manifest] });

		const decision = evaluateSessionSwitch(live, base);
		assert.equal(decision.allow, false, "the manifest protects a file whose header cannot be read");
		if (!decision.allow) assert.match(decision.reason, /another live Subagent/);
		assert.deepEqual(evaluateSessionSwitch(ownRoot, base), { allow: true }, "the manifest names this child's own /new session");
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the Parent refuses /resume on a live, held, or viewer session but allows a finished one", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-parent-guard-"));
	try {
		const live = path.join(dir, "live.jsonl");
		const held = path.join(dir, "held.jsonl");
		const viewer = path.join(dir, "viewer.jsonl");
		const finished = path.join(dir, "finished.jsonl");
		for (const file of [live, held, viewer, finished]) writeSession(file, { id: path.basename(file, ".jsonl") });
		const busy = [live, held, viewer];

		for (const target of busy) {
			const decision = evaluateParentSessionSwitch(target, { busySessionFiles: busy });
			assert.equal(decision.allow, false, target);
			if (!decision.allow) assert.match(decision.reason, /two writers/);
		}
		assert.deepEqual(evaluateParentSessionSwitch(finished, { busySessionFiles: busy }), { allow: true });
		assert.deepEqual(evaluateParentSessionSwitch(undefined, { busySessionFiles: busy }), { allow: true });
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("the registered handler cancels only unsafe switches and remembers a /new session", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-handler-"));
	try {
		const parent = path.join(dir, "parent.jsonl");
		const child = path.join(dir, "child.jsonl");
		const replacement = path.join(dir, "replacement.jsonl");
		writeSession(parent, { id: "parent" });
		writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
		writeSession(replacement, { id: "replacement" });

		const api = new FakeApi();
		const off = registerSessionGuard(api as unknown as ExtensionAPI, environment({ parentSessionFile: parent, taskId: "sa-child", ownSessionFile: child }));
		try {
			const current = context(child);
			assert.equal(api.emit("session_start", { type: "session_start", reason: "startup" }, current.ctx), undefined);
			assert.equal(api.emit("session_before_switch", { type: "session_before_switch", reason: "new" }, current.ctx), undefined);

			const blocked = api.emit("session_before_switch", { type: "session_before_switch", reason: "resume", targetSessionFile: parent }, current.ctx);
			assert.deepEqual(blocked, { cancel: true });
			assert.equal(current.notices.length, 1);
			assert.match(current.notices[0]!, /Parent session cannot be opened/);

			// `/new` creates a replacement. Remember it, so switching back to it is
			// a valid own switch rather than an unknown root.
			const next = context(replacement);
			api.emit("session_start", { type: "session_start", reason: "new", previousSessionFile: child }, next.ctx);
			assert.equal(api.emit("session_before_switch", { type: "session_before_switch", reason: "resume", targetSessionFile: replacement }, next.ctx), undefined);
			assert.equal(api.emit("session_before_switch", { type: "session_before_switch", reason: "resume", targetSessionFile: child }, next.ctx), undefined);
		} finally {
			off();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	} finally {
		// The guard is inert without its explicit activation marker.
		const api = new FakeApi();
		registerSessionGuard(api as unknown as ExtensionAPI, environment({ active: false }));
		assert.equal(api.handlers.size, 0);
	}
});

test("a real Pi RPC child cancels unsafe switches at session_before_switch, even with --no-extensions", { timeout: 40_000 }, async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-guard-pi-"));
	const agentDir = path.join(dir, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				fake: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					apiKey: "fake",
					models: [{ id: "test-model", name: "Test", input: ["text"], contextWindow: 100_000, maxTokens: 1_000 }],
				},
			},
		}),
	);

	const parent = path.join(dir, "parent.jsonl");
	const child = path.join(dir, "child.jsonl");
	const sibling = path.join(dir, "sibling.jsonl");
	const siblingRoot = path.join(dir, "sibling-new-root.jsonl");
	const unownedRoot = path.join(dir, "unowned-root.jsonl");
	const unreadable = path.join(dir, "unreadable.jsonl");
	writeSession(parent, { id: "parent" });
	writeSession(child, { id: "child", parentSession: parent, taskId: "sa-child" });
	writeSession(sibling, { id: "sibling", parentSession: parent, taskId: "sa-sibling" });
	writeSession(siblingRoot, { id: "sibling-new-root" });
	writeSession(unownedRoot, { id: "unowned-root" });
	fs.writeFileSync(unreadable, "{not json}\n");
	const manifest = path.join(dir, "manifest.json");
	fs.writeFileSync(
		manifest,
		`${JSON.stringify({
			pid: 1,
			parentSessionFile: parent,
			sessions: [
				{ file: siblingRoot, taskId: "sa-sibling" },
				{ file: unreadable, taskId: "sa-sibling" },
			],
		})}\n`,
	);

	const cli = path.join(path.dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
	const proc = spawn(
		process.execPath,
		[
			cli,
			"--mode",
			"rpc",
			"--agent-dir",
			agentDir,
			"--model",
			"fake/test-model",
			"--session",
			child,
			"--session-dir",
			dir,
			"--no-extensions",
			"--extension",
			sessionGuardExtensionPath(),
			"--no-context-files",
			"--no-skills",
			"--no-mcp",
		],
		{
			cwd: dir,
			stdio: ["pipe", "pipe", "pipe"],
			env: {
				...process.env,
				[SESSION_GUARD_ENV]: "1",
				[SESSION_GUARD_FILES_ENV]: manifest,
				[SESSION_GUARD_PARENT_ENV]: parent,
				[SESSION_GUARD_TASK_ENV]: "sa-child",
				[SESSION_GUARD_OWN_ENV]: child,
			},
		},
	);

	let buffer = "";
	let requestId = 0;
	const pending = new Map<number, (response: Record<string, unknown>) => void>();
	proc.stdout.setEncoding("utf-8");
	proc.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (!line.trim()) continue;
			let record: Record<string, unknown>;
			try {
				record = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			const id = typeof record.id === "number" ? record.id : undefined;
			const resolve = id === undefined ? undefined : pending.get(id);
			if (resolve) {
				pending.delete(id!);
				resolve(record);
			}
		}
	});
	let stderr = "";
	proc.stderr.setEncoding("utf-8");
	proc.stderr.on("data", (chunk: string) => {
		stderr += chunk;
	});

	const send = (command: Record<string, unknown>): Promise<Record<string, unknown>> =>
		new Promise((resolve, reject) => {
			const id = ++requestId;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Error(`timed out waiting for ${String(command.type)}: ${stderr}`));
			}, 10_000);
			pending.set(id, (response) => {
				clearTimeout(timer);
				resolve(response);
			});
			proc.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
		});

	try {
		const state = async () => {
			const response = await send({ type: "get_state" });
			const data = response.data as Record<string, unknown>;
			return typeof data?.sessionFile === "string" ? data.sessionFile : undefined;
		};

		assert.equal(await state(), child, "the guard is loaded and the child starts on its own session");

		const parentSwitch = await send({ type: "switch_session", sessionPath: parent });
		assert.equal((parentSwitch.data as Record<string, unknown>)?.cancelled, true, "the Parent switch is cancelled at the Pi event");
		assert.equal(await state(), child, "the Parent's file was never opened");

		const siblingSwitch = await send({ type: "switch_session", sessionPath: sibling });
		assert.equal((siblingSwitch.data as Record<string, unknown>)?.cancelled, true, "a marked sibling is cancelled");

		const rootSwitch = await send({ type: "switch_session", sessionPath: siblingRoot });
		assert.equal((rootSwitch.data as Record<string, unknown>)?.cancelled, true, "a live /new sibling from the manifest is cancelled");

		const unownedSwitch = await send({ type: "switch_session", sessionPath: unownedRoot });
		assert.equal((unownedSwitch.data as Record<string, unknown>)?.cancelled, true, "an unowned root session is cancelled");

		const unreadableSwitch = await send({ type: "switch_session", sessionPath: unreadable });
		assert.equal(
			(unreadableSwitch.data as Record<string, unknown>)?.cancelled,
			true,
			"a file whose header cannot be read is refused, and the live manifest is checked first",
		);

		const fresh = await send({ type: "new_session" });
		assert.equal((fresh.data as Record<string, unknown>)?.cancelled, false, "/new still works");
		const replacement = await state();
		assert.ok(replacement && replacement !== child, "Pi moved to a new session file");
		assert.equal(path.dirname(replacement!), dir);

		const ownNew = await send({ type: "switch_session", sessionPath: replacement });
		assert.equal((ownNew.data as Record<string, unknown>)?.cancelled, false, "the child's own /new session is remembered and allowed");
		assert.equal(await state(), replacement);

		const back = await send({ type: "switch_session", sessionPath: child });
		assert.equal((back.data as Record<string, unknown>)?.cancelled, false, "switching back to the child's own session is valid");
		assert.equal(await state(), child);

		const again = await send({ type: "switch_session", sessionPath: sibling });
		assert.equal((again.data as Record<string, unknown>)?.cancelled, true, "the guard remains active after a valid switch");
	} finally {
		proc.stdin.end();
		proc.kill("SIGTERM");
		await new Promise<void>((resolve) => {
			if (proc.exitCode !== null) return resolve();
			proc.once("exit", () => resolve());
			setTimeout(() => {
				proc.kill("SIGKILL");
				resolve();
			}, 2_000).unref();
		});
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
