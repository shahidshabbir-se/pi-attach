import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * Child sessions are normal Pi session files, written directly into the
 * Parent's session directory. Pi's `/resume` lists `*.jsonl` files flat in that
 * directory and nests entries by the header's `parentSession`; writing anywhere
 * else (the old `<session dir>/subagents/` folder) makes a child invisible to
 * the picker. This module owns the header, so every launch transport gets the
 * same discoverable file and the same parent link.
 */

/** Pi's current session file format version (session-manager.ts). */
export const SESSION_VERSION = 3;

export interface SessionHeader {
	type: "session";
	version: number;
	id: string;
	timestamp: string;
	cwd: string;
	parentSession?: string;
	[key: string]: unknown;
}

export interface PrepareChildSessionOptions {
	/** Directory Pi scans for `/resume`; normally the Parent's session directory. */
	sessionDir: string;
	/** The Parent's Pi session file, or undefined when the Parent is not persisted. */
	parentSessionFile?: string;
	/** The child's working directory, recorded in its header. */
	cwd: string;
	/** Continue this file instead of creating a new session. */
	resumeSessionFile?: string;
	/** Injectable clock and id for tests. */
	now?: () => Date;
	newId?: () => string;
}

export interface PreparedChildSession {
	/** The file to pass to `pi --session`. */
	file: string;
	/** True when the child continues history rather than starting a new session. */
	resumed: boolean;
	/** True when a new file was written by this call. */
	created: boolean;
	/** The original file when a resume was moved or forked. */
	source?: string;
	/** Human-readable reason a new file was chosen, for diagnostics. */
	note?: string;
}

/** Parse the first JSONL entry of a session file. */
export function readSessionHeader(file: string): SessionHeader {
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

export function isSessionHeader(value: unknown): value is SessionHeader {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return record.type === "session" && typeof record.id === "string";
}

/**
 * Resolve the file a child should run, creating, adopting, or forking as
 * needed. The returned file always lives directly in `sessionDir`, so Pi can
 * discover it, and its header points at `parentSessionFile` whenever one is
 * available.
 *
 * - A new Task creates an empty header with the Parent link.
 * - A resume under the same Parent continues in place.
 * - A legacy child (no `parentSession`) is copied into the Parent's directory
 *   and linked, leaving the old file for snapshots that still reference it.
 * - A child spawned by a different Parent is forked into a new file. Appending
 *   to the old file would interleave two histories, exactly the case Pi's own
 *   `/fork` creates when the Parent is cloned.
 */
export function prepareChildSession(options: PrepareChildSessionOptions): PreparedChildSession {
	const sessionDir = path.resolve(options.sessionDir);
	fs.mkdirSync(sessionDir, { recursive: true });
	const parentSessionFile = options.parentSessionFile ? path.resolve(options.parentSessionFile) : undefined;
	const now = options.now ?? (() => new Date());
	const newId = options.newId ?? (() => crypto.randomUUID());

	if (!options.resumeSessionFile) {
		const file = writeSession(sessionDir, { cwd: options.cwd, parentSessionFile, now, newId });
		return { file, resumed: false, created: true };
	}

	const source = path.resolve(options.resumeSessionFile);
	if (!fs.existsSync(source)) throw new Error(`The child session file is missing: ${source}`);
	const header = readSessionHeader(source);
	const owner = typeof header.parentSession === "string" ? path.resolve(header.parentSession) : undefined;
	const inPlace = path.dirname(source) === sessionDir;

	if (owner === parentSessionFile) {
		if (inPlace) return { file: source, resumed: true, created: false };
		const adopted = adoptSession(source, sessionDir, header, { parentSessionFile, now, newId });
		return {
			file: adopted.file,
			resumed: true,
			created: false,
			source,
			note: adopted.forked
				? "forked the session because it belongs to another Parent"
				: "copied the session into the Parent's session directory",
		};
	}

	if (owner === undefined) {
		if (inPlace) {
			if (parentSessionFile) rewriteHeader(source, { ...header, parentSession: parentSessionFile });
			return { file: source, resumed: true, created: false, source };
		}
		const adopted = adoptSession(source, sessionDir, header, { parentSessionFile, now, newId });
		return {
			file: adopted.file,
			resumed: true,
			created: false,
			source,
			note: adopted.forked
				? "forked the session because its copy belongs to another Parent"
				: parentSessionFile
					? "linked a legacy child session to its Parent"
					: "copied a legacy child session into the discoverable directory",
		};
	}

	// The session belongs to another Parent. Fork it so this Parent's
	// continuation does not interleave with the original history.
	const file = forkSession(source, sessionDir, header, { parentSessionFile, now, newId });
	return {
		file,
		resumed: true,
		created: false,
		source,
		note: "forked the session because it belongs to another Parent",
	};
}

function writeSession(
	dir: string,
	options: { cwd: string; parentSessionFile?: string; now: () => Date; newId: () => string },
): string {
	const id = options.newId();
	const timestamp = options.now().toISOString();
	const header: SessionHeader = {
		type: "session",
		version: SESSION_VERSION,
		id,
		timestamp,
		cwd: path.resolve(options.cwd),
	};
	if (options.parentSessionFile) header.parentSession = path.resolve(options.parentSessionFile);
	const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	writeExclusive(file, `${JSON.stringify(header)}\n`);
	return file;
}

/**
 * Give a legacy session a home Pi can discover, reusing an existing copy with
 * the same id instead of duplicating it on every resume.
 */
function adoptSession(
	source: string,
	dir: string,
	header: SessionHeader,
	options: { parentSessionFile?: string; now: () => Date; newId: () => string },
): { file: string; forked: boolean } {
	const existing = findSessionById(dir, header.id);
	if (existing) {
		const existingHeader = readSessionHeader(existing);
		const existingOwner = typeof existingHeader.parentSession === "string" ? path.resolve(existingHeader.parentSession) : undefined;
		const wanted = options.parentSessionFile ? path.resolve(options.parentSessionFile) : undefined;
		if (existingOwner === wanted) return { file: existing, forked: false };
		if (existingOwner === undefined) {
			if (wanted) rewriteHeader(existing, { ...existingHeader, parentSession: wanted });
			return { file: existing, forked: false };
		}
		// The copied session already belongs to another Parent; fork its latest
		// content rather than re-parenting a history that Parent may still use.
		return {
			file: forkSession(existing, dir, existingHeader, { parentSessionFile: wanted, now: options.now, newId: options.newId }),
			forked: true,
		};
	}

	const next: SessionHeader = { ...header };
	if (options.parentSessionFile) next.parentSession = path.resolve(options.parentSessionFile);
	else delete next.parentSession;
	return { file: copySession(source, dir, next, options.now), forked: false };
}

function forkSession(
	source: string,
	dir: string,
	header: SessionHeader,
	options: { parentSessionFile?: string; now: () => Date; newId: () => string },
): string {
	const id = options.newId();
	const timestamp = options.now().toISOString();
	const next: SessionHeader = {
		...header,
		id,
		timestamp,
		parentSession: options.parentSessionFile ? path.resolve(options.parentSessionFile) : undefined,
	};
	if (!next.parentSession) delete next.parentSession;
	const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`);
	writeExclusive(file, serializeWithHeader(source, next));
	return file;
}

function copySession(source: string, dir: string, header: SessionHeader, now: () => Date): string {
	const timestamp = header.timestamp || now().toISOString();
	const file = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_${header.id}.jsonl`);
	writeExclusive(file, serializeWithHeader(source, header));
	return file;
}

/** The new header followed by every non-header entry from `source`. */
function serializeWithHeader(source: string, header: SessionHeader): string {
	const text = readFileText(source);
	const newline = text.indexOf("\n");
	const rest = newline === -1 ? "" : text.slice(newline + 1);
	return `${JSON.stringify(header)}\n${rest}`;
}

function rewriteHeader(file: string, header: SessionHeader): void {
	const text = readFileText(file);
	const newline = text.indexOf("\n");
	const rest = newline === -1 ? "" : text.slice(newline + 1);
	const next = `${JSON.stringify(header)}\n${rest}`;
	const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
	fs.writeFileSync(temp, next, { encoding: "utf-8", mode: 0o600 });
	fs.renameSync(temp, file);
}

function findSessionById(dir: string, id: string): string | undefined {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return undefined;
	}
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
		const file = path.join(dir, entry.name);
		try {
			if (readSessionHeader(file).id === id) return file;
		} catch {
			// Not a session; ignore it, as Pi's discovery does.
		}
	}
	return undefined;
}

function writeExclusive(file: string, contents: string): void {
	fs.writeFileSync(file, contents, { encoding: "utf-8", mode: 0o600, flag: "wx" });
}

function readFileText(file: string): string {
	return fs.readFileSync(file, "utf-8");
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
