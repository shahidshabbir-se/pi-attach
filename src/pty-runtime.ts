import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

import {
	createPtyLauncher,
	defaultPtySpawner,
	type PtyLaunchHandle,
	type PtyLauncherOptions,
	type PtyExitEvent,
	type PtyProcess,
	type PtySpawnOptions,
	type PtySpawner,
} from "./pty-child.ts";
import { PtySession, childEnvironment, createXtermScreen, piPtyArgs, type PtySessionLike } from "./pty-attach.ts";
import type { MirrorScreen } from "./pty-mirror.ts";
import { piInvocation } from "./rpc-child.ts";
import {
	SESSION_GUARD_ENV,
	SESSION_GUARD_FILES_ENV,
	SESSION_GUARD_OWN_ENV,
	SESSION_GUARD_PARENT_ENV,
	SESSION_GUARD_TASK_ENV,
	sessionGuardExtensionPath,
	sessionGuardManifestChain,
} from "./session-guard.ts";
import { readPiAttachTaskId, readSessionHeader } from "./session-tree.ts";
import type { ControlResponse, PtyCommandInput } from "./pty-protocol.ts";
import type { ChildLauncher } from "./tasks.ts";

/**
 * Wires the PTY launcher and the attach session together.
 *
 * A `PtyChildRun` owns the child process; a `PtySession` owns a live mirror of
 * its terminal. Both must exist from the first byte, or the first attach would
 * paint an empty screen while the child has already negotiated its modes and
 * no longer redraws. This module creates the session at launch time, keeps it
 * addressable by Task, and releases the mirror with the Task.
 *
 * The optional native dependencies are probed before a runtime is created, so
 * the extension can fall back to the RPC launcher instead of failing a Task.
 */

/** The optional packages PTY Subagents need. */
const REQUIRED_PACKAGES = ["node-pty", "@xterm/headless", "@xterm/addon-serialize"] as const;

export interface PtyRuntimeOptions {
	/** Model to give the child when its agent definition does not pin one. */
	parentModel?: string;
	/** The Parent's project-trust decision, carried into the child's arguments. */
	projectTrust?: boolean;
	invocation?: PtyLauncherOptions["invocation"];
	extraArgs?: string[];
	spawnPty?: PtyLauncherOptions["spawnPty"];
	stopGraceMs?: number;
	agentDir?: string;
	controlExtension?: string;
	guardExtension?: string;
	cols?: number;
	rows?: number;
	readyTimeoutMs?: number;
	commandTimeoutMs?: number;
	terminalName?: string;
	tuiMode?: "fullscreen" | "regular";
	env?: NodeJS.ProcessEnv;
	/** Injected in tests; defaults to an xterm headless screen. */
	createScreen?(size: { cols: number; rows: number }): MirrorScreen;
	/** Injected in tests; returns an error message when PTY support is unavailable. */
	probe?(): string | undefined;
}

export interface PtyReopenOptions {
	/** Working directory for the viewer; the session header keeps its own cwd. */
	cwd?: string;
	/** Support directory holding the Parent's live session manifest. */
	guardDir?: string;
	/** How long to wait for the Task's original child to exit before giving up. */
	exitTimeoutMs?: number;
	/** How long the viewer gets to exit after SIGTERM before SIGKILL. */
	closeGraceMs?: number;
	cols?: number;
	rows?: number;
}

/** A real interactive Pi reopened on a finished Task's session file. */
export interface PtyReopenedTerminal {
	readonly session: PtySession;
	/**
	 * Stop the viewer and release its mirror. Resolves after the process exits,
	 * or after the grace period when it ignores SIGTERM and receives SIGKILL.
	 */
	close(): Promise<void>;
}

export type PtyReopenResult = { reopened: PtyReopenedTerminal } | { error: string };

export interface PtyRuntime {
	readonly launcher: ChildLauncher;
	/** The running child's mirrored terminal, while the Task is live. */
	terminalFor(taskId: string): PtySessionLike | undefined;
	/**
	 * Send a control command to a live PTY child. Used to ask the child that
	 * owns a nested Task to open, close or stop it; the Parent cannot own that
	 * grandchild PTY itself.
	 */
	control(taskId: string, command: PtyCommandInput): Promise<ControlResponse>;
	/**
	 * Whether the Task's most recent child process is still running. A settled
	 * Task's mirror can be released before the process has exited, so resuming
	 * one must wait on the process, not on the mirror.
	 */
	childAlive(taskId: string): boolean;
	/**
	 * Open a finished Task's session in a new real Pi TUI.
	 *
	 * The original child must have exited (this waits for it, bounded by
	 * `exitTimeoutMs`), and only one viewer may exist per Task. The viewer is
	 * not a Task and never enters the registry: it writes the same session file,
	 * so it must be the only writer. The caller closes it before resuming.
	 */
	reopen(taskId: string, sessionFile: string, options?: PtyReopenOptions): Promise<PtyReopenResult>;
	/** The viewer currently open for a Task, if any. */
	reopenedFor(taskId: string): PtySession | undefined;
	/** Close a viewer opened by `reopen`; idempotent. */
	closeReopened(taskId: string): Promise<void>;
	/**
	 * Keep the child process alive across settlement. A terminal handoff owns
	 * the screen, so killing the child when its run finishes would close it
	 * under the user. Reference-counted; call the returned function once (it is
	 * idempotent) when the handoff ends.
	 */
	hold(taskId: string): () => void;
	/**
	 * Stop the child if needed and release the mirror. Deferred while a hold or
	 * an attached view owns the child; the caller should call again when the
	 * hold ends, or the hold release performs the pending release itself.
	 */
	release(taskId: string): void;
	/** Release every Task, even held or attached ones. Used at session shutdown. */
	dispose(): void;
}

export type PtyRuntimeResult = { runtime: PtyRuntime } | { error: string };

/** Load each optional dependency so a missing native build fails here, not at attach time. */
export function checkPtySupport(load: (name: string) => unknown = defaultLoad): { ok: true } | { ok: false; error: string } {
	const failed: string[] = [];
	for (const name of REQUIRED_PACKAGES) {
		try {
			load(name);
		} catch (error) {
			failed.push(`${name} (${messageOf(error)})`);
		}
	}
	if (failed.length > 0) {
		return {
			ok: false,
			error: `PTY Subagents need ${failed.join(", ")}. Install the optional dependencies, or set transport to "rpc".`,
		};
	}
	return { ok: true };
}

/**
 * A SIGTERM that arrived while the child was held. The launcher may ask the
 * process to stop (at settlement, for example); a handoff means the user is
 * looking at that process, so the signal waits until the handoff ends.
 */
interface KillGate {
	taskId: string;
	child: PtyProcess;
	exited: boolean;
	pending?: string;
}

interface SessionEntry {
	session: PtySession;
	handle: PtyLaunchHandle;
}

/** A spawned Task child, tracked past its mirror's lifetime so a reopen waits. */
interface ChildExitState {
	exited: boolean;
	waiters: Array<() => void>;
}

/**
 * Create a PTY-backed launcher plus the terminal mirrors an attach view needs.
 * Returns an actionable message instead of throwing when the optional
 * dependencies are absent; the caller keeps the RPC launcher.
 */
export function createPtyRuntime(options: PtyRuntimeOptions = {}): PtyRuntimeResult {
	const problem = (options.probe ?? probePtySupport)();
	if (problem) return { error: problem };

	const cols = clampDimension(options.cols ?? process.stdout.columns ?? 120);
	const rows = clampDimension(options.rows ?? process.stdout.rows ?? 40);
	const createScreen =
		options.createScreen ??
		((size: { cols: number; rows: number }) => createXtermScreen({ ...size, scrollback: 2_000 }));

	const entries = new Map<string, SessionEntry>();
	const holds = new Map<string, number>();
	/** Tasks whose mirror was released while a hold or attach kept the child. */
	const releaseRequests = new Set<string>();
	/** Tasks a caller asked to stop while the handoff owned the child. */
	const deferredStops = new Set<string>();
	const gates = new Set<KillGate>();
	/** The latest Task child per Task; kept after its mirror is released. */
	const childExits = new Map<string, ChildExitState>();
	/** Real TUI viewers reopened on finished sessions, one per Task. */
	const viewers = new Map<string, PtySession>();
	const viewerClosings = new Map<string, Promise<void>>();
	const reopening = new Set<string>();
	let disposed = false;

	const isHeld = (taskId: string): boolean => (holds.get(taskId) ?? 0) > 0;

	/** Apply a stop that was deferred for an attached child. */
	const flushPendingKill = (taskId: string): void => {
		if (isHeld(taskId)) return;
		for (const gate of [...gates]) {
			if (gate.taskId !== taskId || gate.exited || gate.pending === undefined) continue;
			const signal = gate.pending;
			gate.pending = undefined;
			try {
				gate.child.kill(signal);
			} catch {
				// The child may already be gone.
			}
		}
	};

	const disposeEntry = (taskId: string): void => {
		const entry = entries.get(taskId);
		entries.delete(taskId);
		releaseRequests.delete(taskId);
		deferredStops.delete(taskId);
		entry?.session.dispose();
		flushPendingKill(taskId);
	};

	const disposeNow = (taskId: string): void => {
		const entry = entries.get(taskId);
		if (!entry) return;
		if (!disposed && (isHeld(taskId) || entry.session.attached)) {
			releaseRequests.add(taskId);
			return;
		}
		disposeEntry(taskId);
	};

	const baseSpawn: PtySpawner =
		options.spawnPty ?? ((command, args, spawnOptions) => defaultPtySpawner()(command, args, spawnOptions));

	/**
	 * The launcher stops its child when the run finishes. For a PTY child that
	 * is the user's terminal while attached, so intercept the signal here: the
	 * launcher is unchanged and a detached child is still stopped immediately.
	 */
	const spawnPty: PtySpawner = (command, args, spawnOptions) => {
		const child = baseSpawn(command, args, spawnOptions);
		const taskId = taskIdOf(spawnOptions);
		if (!taskId) return child;
		const gate: KillGate = { taskId, child, exited: false };
		gates.add(gate);
		// Keep the exit fact after the mirror is gone. A finished Task's viewer
		// must not open the same session file until this process is really gone.
		const exitState: ChildExitState = { exited: false, waiters: [] };
		childExits.set(taskId, exitState);
		return {
			get pid() {
				return child.pid;
			},
			write: (data) => child.write(data),
			resize: (nextCols, nextRows) => child.resize(nextCols, nextRows),
			kill: (signal) => {
				if (gate.exited) return;
				if (isHeld(taskId)) {
					gate.pending = signal ?? "SIGTERM";
					return;
				}
				child.kill(signal);
			},
			onData: (listener) => child.onData(listener),
			onExit: (listener) =>
				child.onExit((event) => {
					gate.exited = true;
					gates.delete(gate);
					exitState.exited = true;
					for (const waiter of exitState.waiters.splice(0)) waiter();
					listener(event);
				}),
		};
	};

	/**
	 * Resolve when the current Task child has exited. A Task that never spawned a
	 * PTY has nothing to wait for, so a replayed Task can be reopened at once.
	 */
	const waitForChildExit = (taskId: string, timeoutMs: number): Promise<boolean> => {
		const state = childExits.get(taskId);
		if (!state || state.exited) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			let timer: NodeJS.Timeout | undefined;
			const waiter = () => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				resolve(true);
			};
			state.waiters.push(waiter);
			timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				const index = state.waiters.indexOf(waiter);
				if (index >= 0) state.waiters.splice(index, 1);
				resolve(state.exited);
			}, Math.max(0, timeoutMs));
			timer.unref?.();
		});
	};

	const closeViewer = (taskId: string, session: PtySession, graceMs: number): Promise<void> => {
		const pending = viewerClosings.get(taskId);
		if (pending) return pending;
		const closing = (async () => {
			if (!session.alive) {
				session.dispose();
			} else {
				const exited = new Promise<void>((resolve) => {
					const unsubscribe = session.onExit(() => {
						unsubscribe();
						resolve();
					});
				});
				const wait = (ms: number): Promise<boolean> =>
					new Promise<boolean>((resolve) => {
						let done = false;
						const finish = (value: boolean) => {
							if (done) return;
							done = true;
							clearTimeout(timer);
							resolve(value);
						};
						const timer = setTimeout(() => finish(!session.alive), Math.max(0, ms));
						timer.unref?.();
						void exited.then(() => finish(true));
					});
				session.kill("SIGTERM");
				const gracefully = await wait(graceMs);
				if (!gracefully && session.alive) {
					session.kill("SIGKILL");
					await wait(graceMs);
				}
				session.dispose();
			}
			// Keep the viewer registered until it is really gone. The Parent resumes
			// its TUI inside the view's detach, so a snapshot that cleared this map
			// early would let a resume start a second writer during the close.
			if (viewers.get(taskId) === session) viewers.delete(taskId);
		})();
		viewerClosings.set(taskId, closing);
		void closing.finally(() => {
			if (viewerClosings.get(taskId) === closing) viewerClosings.delete(taskId);
		});
		return closing;
	};

	const baseLauncher = createPtyLauncher({
		parentModel: options.parentModel,
		projectTrust: options.projectTrust,
		invocation: options.invocation,
		extraArgs: options.extraArgs,
		spawnPty,
		stopGraceMs: options.stopGraceMs,
		agentDir: options.agentDir,
		controlExtension: options.controlExtension,
		guardExtension: options.guardExtension,
		cols,
		rows,
		readyTimeoutMs: options.readyTimeoutMs,
		commandTimeoutMs: options.commandTimeoutMs,
		terminalName: options.terminalName,
		tuiMode: options.tuiMode,
		env: options.env,
		onLaunch(taskId, handle) {
			// A resume replaces the finished run; its mirror has no more readers.
			entries.get(taskId)?.session.dispose();
			const screen = createScreen({ cols, rows });
			const session = PtySession.adopt({
				process: handle,
				cols,
				rows,
				screen,
				onExit: (listener) => handle.onExit(listener),
				stop: () => handle.stop(),
			});
			entries.set(taskId, { session, handle });
		},
	});

	/**
	 * Expose the hold to the Task registry, and defer a stop that arrives while
	 * the child is the user's screen. The launcher's own stop also sends abort
	 * and shutdown down the control channel, which no signal gate can undo.
	 */
	const launcher: ChildLauncher = {
		launch(request) {
			const taskId = request.task.id;
			// A reopened real TUI owns this session file. Launching a resumed
			// child beside it would give the same conversation two writers.
			if (viewers.has(taskId) || viewerClosings.has(taskId)) {
				throw new Error("This Subagent's session is open in a real Pi TUI. Close it before resuming.");
			}
			const handle = baseLauncher.launch(request) as PtyLaunchHandle;
			// Rebuild the handle instead of spreading it: a spread would evaluate
			// the `pid` getter once, before the child has been spawned.
			return {
				get pid() {
					return handle.pid;
				},
				...(handle.steer ? { steer: (message: string, mode?: "steer" | "queue") => handle.steer!(message, mode) } : {}),
				control: (command: PtyCommandInput) => handle.control(command),
				write: (data: string) => handle.write(data),
				resize: (cols: number, rows: number) => handle.resize(cols, rows),
				onData: (listener: (data: string) => void) => handle.onData(listener),
				onExit: (listener: (event: PtyExitEvent) => void) => handle.onExit(listener),
				held: () => isHeld(taskId),
				stop: () => {
					if (!disposed && isHeld(taskId)) {
						deferredStops.add(taskId);
						return;
					}
					handle.stop();
				},
			};
		},
	};

	const hold = (taskId: string): (() => void) => {
		if (disposed) return () => {};
		holds.set(taskId, (holds.get(taskId) ?? 0) + 1);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			const remaining = (holds.get(taskId) ?? 1) - 1;
			if (remaining > 0) {
				holds.set(taskId, remaining);
				return;
			}
			holds.delete(taskId);
			// A stop from while the handoff owned the child runs on detach.
			if (deferredStops.delete(taskId)) entries.get(taskId)?.handle.stop();
			flushPendingKill(taskId);
			if (releaseRequests.has(taskId) && !entries.get(taskId)?.session.attached) disposeEntry(taskId);
		};
	};

	const reopen = async (taskId: string, sessionFile: string, reopenOptions: PtyReopenOptions = {}): Promise<PtyReopenResult> => {
		if (disposed) return { error: "The PTY runtime has shut down." };
		if (!taskId) return { error: "This Task has no handle to reopen." };
		if (reopening.has(taskId) || viewers.has(taskId) || viewerClosings.has(taskId)) {
			return { error: "This Subagent's session is already open in a real Pi TUI." };
		}
		if (!sessionFile || !fs.existsSync(sessionFile)) return { error: "The transcript file is missing." };

		// The original child may still be in its SIGTERM/SIGKILL window after the
		// Task settled. Spawning the viewer now would give the same session file
		// two writers, so wait for the exit instead of assuming settlement is one.
		if (!(await waitForChildExit(taskId, reopenOptions.exitTimeoutMs ?? 5000)) || entries.get(taskId)?.session.alive) {
			return { error: "The Subagent process is still shutting down. Try again in a moment." };
		}
		if (disposed) return { error: "The PTY runtime has shut down." };
		if (reopening.has(taskId) || viewers.has(taskId) || viewerClosings.has(taskId)) {
			return { error: "This Subagent's session is already open in a real Pi TUI." };
		}

		reopening.add(taskId);
		let session: PtySession | undefined;
		try {
			const invocation = options.invocation ?? piInvocation();
			const viewerCols = clampDimension(reopenOptions.cols ?? process.stdout.columns ?? cols);
			const viewerRows = clampDimension(reopenOptions.rows ?? process.stdout.rows ?? rows);
			const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
			const env: NodeJS.ProcessEnv = {
				...childEnvironment({ ...process.env, ...options.env }),
				PI_SUBAGENT_CHILD: "1",
				PI_SUBAGENT_DEPTH: String((Number.isFinite(depth) ? depth : 0) + 1),
			};
			// A viewer is not a Task: it must not publish a ledger for the Parent or
			// claim the Task's own control channel.
			delete env.PI_ATTACH_TASK_ID;
			delete env.PI_ATTACH_LEDGER;

			// The viewer writes the same session file as the finished child, and
			// its `/resume` lists the Parent and siblings too. Give it the same
			// in-process guard and the parent/task identity from the header.
			let header: ReturnType<typeof readSessionHeader> | undefined;
			try {
				header = readSessionHeader(sessionFile);
			} catch {
				header = undefined;
			}
			const parentSessionFile = header && typeof header.parentSession === "string" && header.parentSession.trim() ? header.parentSession : undefined;
			env[SESSION_GUARD_ENV] = "1";
			env[SESSION_GUARD_FILES_ENV] = sessionGuardManifestChain(
				reopenOptions.guardDir ?? path.join(path.dirname(sessionFile), "subagents"),
				env[SESSION_GUARD_FILES_ENV],
			);
			if (parentSessionFile) env[SESSION_GUARD_PARENT_ENV] = parentSessionFile;
			env[SESSION_GUARD_TASK_ENV] = header ? readPiAttachTaskId(header) ?? "" : "";
			env[SESSION_GUARD_OWN_ENV] = sessionFile;

			session = new PtySession({
				spawn: (file, args, spawnOptions) => baseSpawn(file, args, { ...spawnOptions, env }),
				file: invocation.command,
				args: [...invocation.args, ...piPtyArgs({ sessionFile, args: [...(options.extraArgs ?? []), "--extension", sessionGuardExtensionPath()] })],
				cwd: reopenOptions.cwd,
				env,
				cols: viewerCols,
				rows: viewerRows,
				screen: createScreen({ cols: viewerCols, rows: viewerRows }),
				term: options.terminalName,
			});
			viewers.set(taskId, session);
			session.onExit(() => {
				if (viewers.get(taskId) === session) viewers.delete(taskId);
			});
			session.start();
		} catch (error) {
			session?.dispose();
			if (session && viewers.get(taskId) === session) viewers.delete(taskId);
			return { error: `Could not open the real Pi TUI: ${messageOf(error)}` };
		} finally {
			reopening.delete(taskId);
		}
		if (!session) return { error: "Could not open the real Pi TUI." };
		const opened = session;
		return {
			reopened: {
				session: opened,
				close: () => closeViewer(taskId, opened, reopenOptions.closeGraceMs ?? 1500),
			},
		};
	};

	return {
		runtime: {
			launcher,
			terminalFor: (taskId) => entries.get(taskId)?.session,
			control: async (taskId, command) => {
				const handle = entries.get(taskId)?.handle;
				if (!handle) throw new Error("The Subagent is not running in a PTY.");
				const response = await handle.control(command);
				if (!response.success) throw new Error(response.error ?? `The Subagent rejected ${command.type}.`);
				return response;
			},
			childAlive: (taskId) => {
				const exit = childExits.get(taskId);
				if (exit) return !exit.exited;
				return entries.get(taskId)?.session.alive === true;
			},
			reopen,
			reopenedFor: (taskId) => viewers.get(taskId),
			closeReopened: async (taskId) => {
				const session = viewers.get(taskId);
				if (session) await closeViewer(taskId, session, 1500);
			},
			hold,
			release: (taskId) => disposeNow(taskId),
			dispose: () => {
				disposed = true;
				holds.clear();
				releaseRequests.clear();
				deferredStops.clear();
				for (const taskId of [...entries.keys()]) disposeNow(taskId);
				gates.clear();
				for (const [taskId, session] of [...viewers]) {
					viewers.delete(taskId);
					session.dispose();
				}
				viewerClosings.clear();
			},
		},
	};
}

/** Default probe: loads the real optional packages. */
export function probePtySupport(): string | undefined {
	const result = checkPtySupport();
	return result.ok ? undefined : result.error;
}

function taskIdOf(options: PtySpawnOptions): string {
	const value = options.env?.PI_ATTACH_TASK_ID;
	return typeof value === "string" ? value : "";
}

function defaultLoad(name: string): unknown {
	const require = createRequire(import.meta.url);
	return require(name);
}

function clampDimension(value: number): number {
	if (!Number.isFinite(value)) return 1;
	return Math.max(1, Math.min(1000, Math.floor(value)));
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
