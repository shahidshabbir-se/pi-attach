import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { CURRENT_SESSION_VERSION, type SessionHeader } from "@earendil-works/pi-coding-agent";

/**
 * Child sessions are normal Pi session files, written directly into the
 * Parent's session directory. Pi's `/resume` lists `*.jsonl` files flat in that
 * directory and nests entries by the header's `parentSession`; writing anywhere
 * else (the old `<session dir>/subagents/` folder) makes a child invisible to
 * the picker. This module owns the header, so every launch transport gets the
 * same discoverable file and the same parent link.
 *
 * Ownership is deliberately conservative. A header carries the Task that
 * created it, and only a matching Task continues a session in place. Every
 * other source is copied to a new file with a new id; the source is never
 * rewritten, re-parented, or reused by id. That keeps a child, a sibling, the
 * Parent, or a legacy file from being adopted into a history it does not own.
 */

/** Re-exported for tests and callers; the format belongs to Pi. */
export const SESSION_VERSION = CURRENT_SESSION_VERSION;

/** The part of a child header pi-attach adds. Pi ignores unknown header keys. */
export interface PiAttachSessionHeader extends SessionHeader {
	piAttach?: {
		taskId?: string;
	};
}

export interface PrepareChildSessionOptions {
	/** Directory Pi scans for `/resume`; normally the Parent's session directory. */
	sessionDir: string;
	/** The Parent's Pi session file, or undefined when the Parent is not persisted. */
	parentSessionFile?: string;
	/** The child's working directory, recorded in its header. */
	cwd: string;
	/** The Task that owns this child session. Resume only continues a match. */
	taskId: string;
	/** Continue this file instead of creating a new session. */
	resumeSessionFile?: string;
	/** Injectable clock and id for tests. */
	now?: () => Date;
	newId?: () => string;
}

export interface PreparedChildSession {
	/** The file to pass to `pi --session`. */
	file: string;
	/** True when this call created the file, so a failed launch may remove it. */
	created: boolean;
	/** The original file when a resume was copied or forked. */
	source?: string;
	/** Human-readable reason a new file was chosen, for diagnostics. */
	note?: string;
	/** True when the session has no recorded system prompt and needs the agent's. */
	needsPrompt: boolean;
}

/** Parse the first JSONL entry of a session file. */
export function readSessionHeader(file: string): PiAttachSessionHeader {
	const text = readHeaderLine(file);
	const newline = text.indexOf("\n");
	const line = newline === -1 ? text : text.slice(0, newline);
	if (!line.trim()) throw new Error(`Session file has no header: ${file}`);
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		throw new Error(`Session file is not valid JSONL: ${file}`);
	}
	if (!isSessionHeader(entry)) throw new Error(`Not a Pi session file: ${file}`);
	return entry;
}

export function isSessionHeader(value: unknown): value is PiAttachSessionHeader {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return record.type === "session" && typeof record.id === "string" && record.id.length > 0;
}

/** The Task recorded in a header, when the file was written by pi-attach. */
export function readPiAttachTaskId(header: SessionHeader): string | undefined {
	const value = (header as PiAttachSessionHeader).piAttach;
	if (typeof value !== "object" || value === null) return undefined;
	const taskId = (value as Record<string, unknown>).taskId;
	return typeof taskId === "string" && taskId ? taskId : undefined;
}

/**
 * Why a session cannot be continued for this Task. These are the same refusals
 * `prepareChildSession` makes, exposed separately so a caller can give feedback
 * *before* it queues a Task that would fail at launch (and keep failing).
 */
export type SessionOwnershipIssue =
	| { code: "parent-session" }
	| { code: "parent-copy" }
	| { code: "other-task"; taskId: string }
	| { code: "unmarked-sibling" };

export interface SessionOwnershipOptions {
	/** The session file being considered for a resume. */
	source: string;
	/** Directory Pi scans for `/resume`; normally the Parent's session directory. */
	sessionDir: string;
	parentSessionFile?: string;
	taskId: string;
}

/**
 * Inspect a resume source without creating, copying, or rewriting anything.
 * Returns undefined for a file whose ownership cannot be established (a missing
 * or malformed file is a different problem, and the launcher reports it).
 */
export function sessionOwnershipIssue(options: SessionOwnershipOptions): SessionOwnershipIssue | undefined {
	try {
		const source = path.resolve(options.source);
		if (!fs.existsSync(source)) return undefined;
		const header = readSessionHeader(source);
		const parentSessionFile = options.parentSessionFile ? path.resolve(options.parentSessionFile) : undefined;
		const sourcePath = canonicalPath(source);
		const parentPath = parentSessionFile ? canonicalPath(parentSessionFile) : undefined;

		if (parentPath && sourcePath === parentPath) return { code: "parent-session" };
		const parentHeader = parentSessionFile ? readHeaderIfPresent(parentSessionFile) : undefined;
		if (parentHeader && header.id === parentHeader.id) return { code: "parent-copy" };

		const marker = readPiAttachTaskId(header);
		if (marker && marker !== options.taskId) return { code: "other-task", taskId: marker };

		const owner = typeof header.parentSession === "string" && header.parentSession.trim() ? canonicalPath(header.parentSession) : undefined;
		const ownerIsParent = Boolean(owner && parentPath && owner === parentPath);
		const inPlace = path.dirname(sourcePath) === canonicalPath(path.resolve(options.sessionDir));
		if (!marker && inPlace && ownerIsParent && parentPath) return { code: "unmarked-sibling" };
		return undefined;
	} catch {
		return undefined;
	}
}

/** The internal refusal text shared by `prepareChildSession` and tests. */
export function describeOwnershipIssue(issue: SessionOwnershipIssue): string {
	switch (issue.code) {
		case "parent-session":
			return "Refusing to resume the Parent session as its own child.";
		case "parent-copy":
			return "Refusing to resume a copy of the Parent session as its own child.";
		case "other-task":
			return `Refusing to resume a session owned by another Task (${issue.taskId}).`;
		case "unmarked-sibling":
			return "Refusing to adopt a session that pi-attach did not create for this Task.";
	}
}

/** Human-facing feedback for a resume that would otherwise fail at launch. */
export function ownershipIssueMessage(issue: SessionOwnershipIssue): string {
	switch (issue.code) {
		case "parent-session":
		case "parent-copy":
			return "That Subagent's saved session is the Parent session. Continue from the Parent's own Agent List instead, so two writers never share one history.";
		case "other-task":
			return "That Subagent's saved session belongs to a different Subagent. Resume the owner instead of continuing this Task.";
		case "unmarked-sibling":
			return "That Subagent's saved session was not created by pi-attach for this Task, so continuing it could interleave two histories. Start a new Task instead.";
	}
}

/**
 * True when `file` is the Parent session. A child's `/resume` can select the
 * Parent because they share a session directory; treating that file as the
 * child's session would write a `parentSession` self-link or re-parent the
 * real Parent, so launchers filter it out before recording a Task session.
 */
export function isParentSessionFile(file: string, parentSessionFile: string | undefined): boolean {
	if (!parentSessionFile) return false;
	return canonicalPath(file) === canonicalPath(parentSessionFile);
}

/** True when both paths name the same file, resolving symlinks and case. */
export function isSameSessionFile(left: string, right: string): boolean {
	return canonicalPath(left) === canonicalPath(right);
}

/**
 * True when a Task's recorded session has at least one entry beyond the header.
 * Pi itself only creates a file once a user or assistant message exists, but
 * pi-attach pre-creates a header so the child can be passed with `--session`.
 * A header-only file is not resumable: it has no conversation or agent prompt.
 */
export function isSessionInitialized(file: string): boolean {
	try {
		let header = true;
		let initialized = false;
		forEachLine(file, (line) => {
			if (header) {
				header = false;
				return true;
			}
			if (!line.trim()) return true;
			try {
				const entry = JSON.parse(line) as Record<string, unknown>;
				// Pi writes the system message before the first user turn, so any
				// message entry means the child actually initialized the session.
				if (entry?.type === "message") {
					initialized = true;
					return false;
				}
			} catch {
				// A trailing partial write is not an entry.
			}
			return true;
		});
		return initialized;
	} catch {
		return false;
	}
}

/**
 * True when a session has no persisted system message. Genuine Pi sessions
 * record their structured system prompt as the first message; a header-only
 * file or a pre-prompt legacy session does not. A launched child needs
 * `--append-system-prompt` in that case, or it resumes as a default Pi with no
 * agent prompt.
 */
export function sessionNeedsAgentPrompt(file: string): boolean {
	try {
		let header = true;
		let found = false;
		forEachLine(
			file,
			(line) => {
				if (header) {
					header = false;
					return true;
				}
				if (!line.trim()) return true;
				try {
					const entry = JSON.parse(line) as Record<string, unknown>;
					const message = entry?.message;
					if (entry?.type === "message" && typeof message === "object" && message !== null && (message as Record<string, unknown>).role === "system") {
						found = true;
						return false;
					}
				} catch {
					// Ignore a partial line; the next entry decides.
				}
				return true;
			},
			// The prompt is written before conversation, so this only bounds a
			// pathological file. If it is not found in the prefix, appending the
			// prompt is the safer choice.
			4 * 1024 * 1024,
		);
		return !found;
	} catch {
		return true;
	}
}

/**
 * Remove a session this launcher created if it never received an entry.
 * Called only after the child is gone, and only for a file whose header still
 * names this Task. A source session is never deleted.
 */
export function discardEmptySession(file: string | undefined, taskId: string): boolean {
	if (!file) return false;
	try {
		const header = readSessionHeader(file);
		if (readPiAttachTaskId(header) !== taskId) return false;
		const before = fs.statSync(file);
		if (isSessionInitialized(file)) return false;
		const after = fs.statSync(file);
		// A writer may have appended between the scan and the unlink. Leave it
		// alone rather than deleting a session that just became real.
		if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) return false;
		fs.rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Remove a file a launch prepared but no child ever wrote to. The expected
 * stat is taken immediately after creation, so a copied session (which is
 * non-empty from the first byte) is still an orphan when the child never
 * opened it, while any append makes this return false and keeps the file.
 * The header must still name this Task; a source session is never passed here.
 */
export function discardUnusedSession(
	file: string | undefined,
	taskId: string,
	expected: { size: number; mtimeMs: number } | undefined,
): boolean {
	if (!file || !expected) return false;
	try {
		const header = readSessionHeader(file);
		if (readPiAttachTaskId(header) !== taskId) return false;
		const current = fs.statSync(file);
		if (current.size !== expected.size || current.mtimeMs !== expected.mtimeMs) return false;
		fs.rmSync(file, { force: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Resolve the file a child should run, creating or safely copying as needed.
 * The returned file always lives directly in `sessionDir`, so Pi can discover
 * it, and its header points at `parentSessionFile` whenever one is available.
 *
 * - A new Task creates an empty header with the Parent link and Task marker.
 * - A resume continues in place only when the marker names this Task and the
 *   header already links to the same Parent.
 * - A legacy child (no marker, no Parent link) is copied to a new id,
 *   leaving the old file for snapshots that still reference it.
 * - A session owned by another Parent is copied to a new id. A marker for
 *   another Task, the Parent itself, or a same-Parent file with no marker is
 *   refused: it may be a sibling, and adopting it would merge two histories.
 */
export function prepareChildSession(options: PrepareChildSessionOptions): PreparedChildSession {
	const sessionDir = path.resolve(options.sessionDir);
	fs.mkdirSync(sessionDir, { recursive: true });
	const parentSessionFile = options.parentSessionFile ? path.resolve(options.parentSessionFile) : undefined;
	const now = options.now ?? (() => new Date());
	const newId = options.newId ?? (() => crypto.randomUUID());
	if (!options.taskId) throw new Error("A child session needs a Task id.");

	if (!options.resumeSessionFile) {
		const file = writeSession(sessionDir, { cwd: options.cwd, parentSessionFile, taskId: options.taskId, now, newId });
		return { file, created: true, needsPrompt: true };
	}

	const source = path.resolve(options.resumeSessionFile);
	if (!fs.existsSync(source)) throw new Error(`The child session file is missing: ${source}`);
	const header = readSessionHeader(source);
	const sourcePath = canonicalPath(source);
	const parentPath = parentSessionFile ? canonicalPath(parentSessionFile) : undefined;

	const issue = sessionOwnershipIssue({
		source,
		sessionDir,
		parentSessionFile,
		taskId: options.taskId,
	});
	if (issue) throw new Error(describeOwnershipIssue(issue));

	const marker = readPiAttachTaskId(header);
	const owner = typeof header.parentSession === "string" && header.parentSession.trim() ? canonicalPath(header.parentSession) : undefined;
	const ownerIsParent = Boolean(owner && parentPath && owner === parentPath);
	const inPlace = path.dirname(sourcePath) === canonicalPath(sessionDir);

	if (marker === options.taskId && inPlace && (ownerIsParent || (!parentPath && !owner))) {
		return { file: source, created: false, needsPrompt: sessionNeedsAgentPrompt(source) };
	}

	const copy = copySession(source, sessionDir, header, {
		cwd: options.cwd,
		parentSessionFile,
		taskId: options.taskId,
		now,
		newId,
	});
	return {
		file: copy,
		created: true,
		source,
		note: noteFor(owner, ownerIsParent, Boolean(parentPath)),
		needsPrompt: sessionNeedsAgentPrompt(copy),
	};
}

function noteFor(owner: string | undefined, ownerIsParent: boolean, hasParent: boolean): string {
	if (ownerIsParent) return "copied the session into the Parent's session directory";
	if (!owner) {
		return hasParent
			? "copied a legacy child session into the Parent's session directory"
			: "copied a parentless child session into the discoverable session directory";
	}
	return "forked a session that belongs to another Parent";
}

function writeSession(
	dir: string,
	options: { cwd: string; parentSessionFile?: string; taskId: string; now: () => Date; newId: () => string },
): string {
	const id = safeId(options.newId());
	const timestamp = options.now().toISOString();
	const header: PiAttachSessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id,
		timestamp,
		cwd: path.resolve(options.cwd),
		piAttach: { taskId: options.taskId },
	};
	if (options.parentSessionFile) header.parentSession = path.resolve(options.parentSessionFile);
	const file = path.join(dir, fileName(timestamp, id));
	writeExclusive(file, `${JSON.stringify(header)}\n`);
	return file;
}

/**
 * Copy a session into a fresh file with a fresh id. The source is only read,
 * so a live writer or a stale snapshot can never lose an append to a rename.
 */
function copySession(
	source: string,
	dir: string,
	header: PiAttachSessionHeader,
	options: { cwd: string; parentSessionFile?: string; taskId: string; now: () => Date; newId: () => string },
): string {
	const id = safeId(options.newId());
	const timestamp = options.now().toISOString();
	const next: PiAttachSessionHeader = {
		...header,
		id,
		timestamp,
		version: typeof header.version === "number" ? header.version : CURRENT_SESSION_VERSION,
		cwd: path.resolve(options.cwd),
		piAttach: { taskId: options.taskId },
	};
	if (options.parentSessionFile) next.parentSession = path.resolve(options.parentSessionFile);
	else delete next.parentSession;
	const file = path.join(dir, fileName(timestamp, id));
	writeExclusive(file, serializeWithHeader(source, next));
	return file;
}

/** The new header followed by every complete entry from `source`. */
function serializeWithHeader(source: string, header: PiAttachSessionHeader): string {
	const text = fs.readFileSync(source, "utf-8");
	const lines = text.split("\n");
	lines.shift();
	while (lines.length > 0 && !lines[lines.length - 1]!.trim()) lines.pop();
	// A concurrent append can leave a partial final line. Keep only entries that
	// parse; the source still has the original if this was a live writer.
	while (lines.length > 0) {
		try {
			JSON.parse(lines[lines.length - 1]!);
			break;
		} catch {
			lines.pop();
		}
	}
	const rest = lines.map((line) => `${line}\n`).join("");
	return `${JSON.stringify(header)}\n${rest}`;
}

function readHeaderIfPresent(file: string): PiAttachSessionHeader | undefined {
	try {
		return readSessionHeader(file);
	} catch {
		return undefined;
	}
}

function fileName(timestamp: string, id: string): string {
	return `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`;
}

function safeId(id: string): string {
	if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new Error(`Unsafe session id: ${id}`);
	return id;
}

function writeExclusive(file: string, contents: string): void {
	fs.writeFileSync(file, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
}

const MAX_HEADER_BYTES = 1024 * 1024;

/** Read only the first JSONL entry, so resuming a large session stays cheap. */
function readHeaderLine(file: string): string {
	const fd = fs.openSync(file, "r");
	try {
		const chunks: Buffer[] = [];
		let total = 0;
		for (;;) {
			const buffer = Buffer.allocUnsafe(64 * 1024);
			const read = fs.readSync(fd, buffer, 0, buffer.length, null);
			if (read === 0) break;
			const chunk = buffer.subarray(0, read);
			const newline = chunk.indexOf(10);
			if (newline !== -1) {
				chunks.push(Buffer.from(chunk.subarray(0, newline)));
				break;
			}
			chunks.push(Buffer.from(chunk));
			total += read;
			if (total >= MAX_HEADER_BYTES) throw new Error(`Session header is too large: ${file}`);
		}
		return Buffer.concat(chunks).toString("utf-8");
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Stream JSONL lines without loading a large session. `visit` returns false to
 * stop early. `maxBytes` bounds a scan that never finds what it is looking for.
 */
function forEachLine(file: string, visit: (line: string) => boolean, maxBytes = Number.POSITIVE_INFINITY): void {
	const fd = fs.openSync(file, "r");
	const decoder = new StringDecoder("utf-8");
	let buffer = "";
	let total = 0;
	try {
		for (;;) {
			const chunk = Buffer.allocUnsafe(64 * 1024);
			const read = fs.readSync(fd, chunk, 0, chunk.length, null);
			if (read === 0) break;
			total += read;
			buffer += decoder.write(chunk.subarray(0, read));
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (!visit(line)) return;
				newline = buffer.indexOf("\n");
			}
			if (total >= maxBytes) return;
		}
		buffer += decoder.end();
		if (buffer) visit(buffer);
	} finally {
		fs.closeSync(fd);
	}
}

export function canonicalPath(file: string): string {
	let resolved: string;
	try {
		resolved = fs.realpathSync.native(file);
	} catch {
		resolved = path.resolve(file);
	}
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
