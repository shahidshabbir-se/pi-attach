import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, SessionBeforeSwitchEvent } from "@earendil-works/pi-coding-agent";
import {
	canonicalPath,
	isSameSessionFile,
	readPiAttachTaskId,
	readSessionHeader,
	type PiAttachSessionHeader,
} from "./session-tree.ts";

/**
 * In-process protection for a child Pi's `/resume`.
 *
 * A child and its Parent share one session directory, so the child's picker
 * lists the Parent and every sibling. Switching onto one of those files would
 * make two live Pi processes append to the same JSONL history, corrupting both.
 * The launcher cannot fix this by filtering what it reports afterwards: by then
 * the child has already torn down its session and opened the other file.
 *
 * This extension is loaded explicitly into every child (`--extension`, which
 * survives `--no-extensions`), and it cancels the switch *before* Pi replaces
 * the session. It is inert unless `PI_ATTACH_SESSION_GUARD=1`, so loading the
 * file by hand in an ordinary Pi session does nothing.
 */

export const SESSION_GUARD_ENV = "PI_ATTACH_SESSION_GUARD";
/** Path list (joined with `path.delimiter`) of live ownership manifests. */
export const SESSION_GUARD_FILES_ENV = "PI_ATTACH_SESSION_GUARD_FILES";
export const SESSION_GUARD_PARENT_ENV = "PI_ATTACH_SESSION_GUARD_PARENT";
export const SESSION_GUARD_TASK_ENV = "PI_ATTACH_SESSION_GUARD_TASK";
export const SESSION_GUARD_OWN_ENV = "PI_ATTACH_SESSION_GUARD_OWN";

/** The guard extension that ships beside this module. */
export function sessionGuardExtensionPath(): string {
	return fileURLToPath(new URL("./session-guard.ts", import.meta.url));
}

/** One manifest per Parent process, listing every session it currently owns. */
export interface SessionGuardManifest {
	pid?: number;
	parentSessionFile?: string;
	sessions?: Array<{ file?: string; taskId?: string }>;
}

export interface SessionGuardEnvironment {
	active: boolean;
	parentSessionFile?: string;
	taskId?: string;
	ownSessionFile?: string;
	/** Manifest paths, newest last. */
	manifests: string[];
}

export function sessionGuardEnvironment(env: NodeJS.ProcessEnv = process.env): SessionGuardEnvironment {
	const manifests = (env[SESSION_GUARD_FILES_ENV] ?? "")
		.split(path.delimiter)
		.map((entry) => entry.trim())
		.filter(Boolean);
	return {
		active: env[SESSION_GUARD_ENV] === "1",
		parentSessionFile: nonEmpty(env[SESSION_GUARD_PARENT_ENV]),
		taskId: nonEmpty(env[SESSION_GUARD_TASK_ENV]),
		ownSessionFile: nonEmpty(env[SESSION_GUARD_OWN_ENV]),
		manifests,
	};
}

/** A manifest path unique to the process writing it, inside the support dir. */
export function sessionGuardManifestPath(sessionDir: string, pid: number = process.pid): string {
	return path.join(sessionDir, `session-guard-${pid}.json`);
}

/** Add this process's manifest to the inherited chain for a child process. */
export function sessionGuardManifestChain(sessionDir: string, inherited: string | undefined = process.env[SESSION_GUARD_FILES_ENV]): string {
	const own = sessionGuardManifestPath(sessionDir);
	const entries = (inherited ?? "")
		.split(path.delimiter)
		.map((entry) => entry.trim())
		.filter(Boolean);
	if (!entries.includes(own)) entries.push(own);
	return entries.join(path.delimiter);
}

/** Write atomically so a child never parses a half-written manifest. */
export function writeSessionGuardManifest(file: string, manifest: SessionGuardManifest): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(temporary, `${JSON.stringify(manifest)}\n`, { encoding: "utf-8", mode: 0o600 });
	try {
		fs.renameSync(temporary, file);
	} catch (error) {
		fs.rmSync(temporary, { force: true });
		throw error;
	}
}

export function removeSessionGuardManifest(file: string | undefined): void {
	if (!file) return;
	try {
		fs.rmSync(file, { force: true });
	} catch {
		// Best effort: a later Parent process uses its own PID-named file.
	}
}

export interface SessionGuardOptions extends SessionGuardEnvironment {
	/** Injectable for tests. */
	readHeader?(file: string): PiAttachSessionHeader | undefined;
}

export type SessionSwitchDecision = { allow: true } | { allow: false; reason: string };

/**
 * Decide whether a child may switch to `targetSessionFile`. `undefined` is
 * `/new`, which never opens another writer's file and is always allowed.
 *
 * The guard is deliberately allow-list based. A target is safe only when it
 * belongs to this child: its current or remembered `/new` sessions, a session
 * marked with its Task id, or a fork whose `parentSession` chain reaches one of
 * those. Manifests are checked before the header so an unreadable file that a
 * live process owns is still refused. Anything the guard cannot prove is this
 * child's history is refused: a lateral `/new` file from another Parent, a
 * nested child of a sibling, or a session whose header cannot be parsed.
 */
export function evaluateSessionSwitch(
	targetSessionFile: string | undefined,
	options: SessionGuardOptions & { ownSessionFiles?: readonly string[] },
): SessionSwitchDecision {
	// `/new` has no target file. A blank target is Pi's own "nothing to resume".
	if (!targetSessionFile || !targetSessionFile.trim()) return { allow: true };
	const target = path.resolve(targetSessionFile);
	const own = new Set<string>();
	for (const file of [...(options.ownSessionFiles ?? []), ...(options.ownSessionFile ? [options.ownSessionFile] : [])]) {
		if (file) own.add(canonicalPath(file));
	}
	const targetPath = canonicalPath(target);
	if (own.has(targetPath)) return { allow: true };

	const readHeader = options.readHeader ?? readHeaderIfPresent;
	const targetHeader = readHeader(target);

	// The Parent's own file is the most dangerous target: Pi would open the
	// live Parent's history and append alongside it.
	if (options.parentSessionFile && isSameSessionFile(target, options.parentSessionFile)) return blocked("parent");
	if (options.parentSessionFile && targetHeader) {
		const parentHeader = readHeader(options.parentSessionFile);
		if (parentHeader && parentHeader.id === targetHeader.id) return blocked("parent");
	}

	// Manifests are the dynamic truth: they include live siblings whose `/new`
	// session has no `piAttach` marker, which a header-only check cannot see.
	// They are consulted before the header so an unreadable live file is still
	// protected. An entry owned by this Task is this child's own `/new` session.
	const manifests = readManifests(options.manifests);
	const manifestOwner = manifests.owners.get(targetPath);
	if (manifestOwner === options.taskId) return { allow: true };
	if (manifests.protectedFiles.has(targetPath)) return blocked("live");

	// With no readable header the target's ownership cannot be established.
	// Refuse it instead of treating every unknown root as a fresh `/new`; the
	// real `/new` switch has no target file and was allowed above.
	if (!targetHeader) return blocked("unowned");

	const marker = readPiAttachTaskId(targetHeader);
	if (marker && marker !== options.taskId) return blocked("live");
	// A session marked for this Task is this child's own history, even when it
	// predates the current process (for example after Pi remembered it for us).
	if (marker === options.taskId) return { allow: true };

	// A fork or `/new` child has no Task marker of its own. It is safe only when
	// following `parentSession` reaches this child's own session; a chain that
	// ends anywhere else is another owner's history, however it was created.
	for (const ancestor of ancestorChain(target, readHeader)) {
		const ancestorPath = canonicalPath(ancestor);
		// A fork of this child's own session is still this child's history.
		if (own.has(ancestorPath)) return { allow: true };
		if (options.parentSessionFile && isSameSessionFile(ancestor, options.parentSessionFile)) return blocked("live");
		const ancestorOwner = manifests.owners.get(ancestorPath);
		if (ancestorOwner === options.taskId) return { allow: true };
		if (manifests.protectedFiles.has(ancestorPath)) return blocked("live");
		const ancestorHeader = readHeader(ancestor);
		if (!ancestorHeader) return blocked("unowned");
		const ancestorMarker = readPiAttachTaskId(ancestorHeader);
		if (ancestorMarker === options.taskId) return { allow: true };
		if (ancestorMarker) return blocked("live");
	}

	// No parent link, or a chain that never reached this child: unowned.
	return blocked("unowned");
}

/**
 * Decide whether the Parent may switch to `targetSessionFile`.
 *
 * The Parent shares a session directory with its children, so its own
 * `/resume` can select a child that a live process is still writing. Opening
 * it would give that history two writers. Only files currently owned by a
 * live, held, or reopened child are refused; a finished Task's session is
 * safe to open, and `/new` (no target) is always allowed.
 */
export function evaluateParentSessionSwitch(
	targetSessionFile: string | undefined,
	options: { busySessionFiles: Iterable<string | undefined> },
): SessionSwitchDecision {
	if (!targetSessionFile || !targetSessionFile.trim()) return { allow: true };
	const targetPath = canonicalPath(path.resolve(targetSessionFile));
	for (const file of options.busySessionFiles) {
		if (file && canonicalPath(path.resolve(file)) === targetPath) return blocked("parent-busy");
	}
	return { allow: true };
}

/** Register the guard on this Pi process. No-op unless explicitly activated. */
export function registerSessionGuard(api: ExtensionAPI, environment: SessionGuardEnvironment = sessionGuardEnvironment()): () => void {
	if (!environment.active) return () => {};
	const own = new Set<string>();
	if (environment.ownSessionFile) own.add(canonicalPath(environment.ownSessionFile));
	environment.manifests = [...environment.manifests];
	const readHeader = readHeaderIfPresent;

	const remember = (file: string | undefined) => {
		if (file) own.add(canonicalPath(file));
	};
	const rememberCurrent = (ctx: ExtensionContext) => {
		let current: string | undefined;
		try {
			current = ctx.sessionManager.getSessionFile();
		} catch {
			current = undefined;
		}
		remember(current);
	};

	const offStart = api.on("session_start", (event, ctx) => {
		remember(event.previousSessionFile);
		rememberCurrent(ctx);
	});

	const offSwitch = api.on("session_before_switch", (event: SessionBeforeSwitchEvent, ctx) => {
		let current: string | undefined;
		try {
			current = ctx.sessionManager.getSessionFile();
		} catch {
			current = undefined;
		}
		remember(current);
		const decision = evaluateSessionSwitch(event.targetSessionFile, {
			...environment,
			ownSessionFiles: [...own],
			readHeader,
		});
		if (decision.allow) return;
		notify(ctx, decision.reason);
		return { cancel: true };
	});

	return () => {
		offStart();
		offSwitch();
	};
}

/** Pi loads the default export. Inert without the marker environment. */
export default function sessionGuardExtension(pi: ExtensionAPI): void {
	registerSessionGuard(pi);
}

function readManifests(files: readonly string[]): { protectedFiles: Set<string>; owners: Map<string, string | undefined> } {
	const protectedFiles = new Set<string>();
	const owners = new Map<string, string | undefined>();
	const record = (file: string, taskId: string | undefined) => {
		const canonical = canonicalPath(file);
		protectedFiles.add(canonical);
		if (!owners.has(canonical)) owners.set(canonical, taskId);
		else if (owners.get(canonical) !== taskId) owners.set(canonical, undefined);
	};
	for (const file of files) {
		let manifest: SessionGuardManifest;
		try {
			manifest = JSON.parse(fs.readFileSync(file, "utf-8")) as SessionGuardManifest;
		} catch {
			continue;
		}
		if (!manifest || typeof manifest !== "object") continue;
		if (typeof manifest.parentSessionFile === "string" && manifest.parentSessionFile) {
			record(manifest.parentSessionFile, undefined);
		}
		if (!Array.isArray(manifest.sessions)) continue;
		for (const session of manifest.sessions) {
			if (session && typeof session.file === "string" && session.file) record(session.file, session.taskId);
		}
		// A manifest can name the Parent session, but not necessarily its copies.
		// Header identity is checked by the caller.
	}
	return { protectedFiles, owners };
}

/** Follow `parentSession` links from a target, so a child of a sibling is known. */
function* ancestorChain(target: string, readHeader: (file: string) => PiAttachSessionHeader | undefined): Generator<string> {
	const seen = new Set<string>();
	let current = target;
	for (let depth = 0; depth < 16; depth += 1) {
		const header = readHeader(current);
		const parent = header && typeof header.parentSession === "string" && header.parentSession.trim() ? path.resolve(header.parentSession) : undefined;
		if (!parent) return;
		const canonical = canonicalPath(parent);
		if (!seen.add(canonical)) return;
		yield parent;
		current = parent;
	}
}

function readHeaderIfPresent(file: string): PiAttachSessionHeader | undefined {
	try {
		return readSessionHeader(file);
	} catch {
		return undefined;
	}
}

function blocked(kind: "parent" | "live" | "unowned" | "parent-busy"): SessionSwitchDecision {
	return { allow: false, reason: reasonFor(kind) };
}

/** A child TUI can show the refusal; RPC has no interactive surface to notify. */
function notify(ctx: ExtensionContext, message: string): void {
	if (ctx.mode !== "tui") return;
	try {
		ctx.ui.notify(message, "warning");
	} catch {
		// A notification must never turn a cancelled switch into a crash.
	}
}

function reasonFor(kind: "parent" | "live" | "unowned" | "parent-busy" | "parent-session" | "parent-copy" | "other-task" | "unmarked-sibling"): string {
	if (kind === "parent" || kind === "parent-session" || kind === "parent-copy") {
		return "The Parent session cannot be opened inside a Subagent: two live Pi processes would append to the same history. Use /new, or continue the Subagent from its own Agent List.";
	}
	if (kind === "parent-busy") {
		return "That Subagent is still running or held by a live view. Opening its session now would give one history two writers. Wait for it to finish, or return to the Agent List.";
	}
	if (kind === "unowned") {
		return "That session was not created by this Subagent, so opening it could interleave another history. Use /new, or continue this Subagent from its own Agent List.";
	}
	return "That session belongs to another live Subagent or the Parent. Switching would make two writers append to one history, so the switch was cancelled. Use /new, or resume this Subagent from its Agent List.";
}

function nonEmpty(value: string | undefined): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}
