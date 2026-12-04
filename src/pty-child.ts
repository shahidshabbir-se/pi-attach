import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readMemory } from "./agents.ts";
import { ledgerPath, readLedger } from "./ledger.ts";
import { createFilteredAgentDir } from "./mcp.ts";
import { childEnvironment } from "./pty-attach.ts";
import {
	CONTROL_SOCKET_ENV,
	CONTROL_TOKEN_ENV,
	PTY_PROTOCOL_VERSION,
	createControlDecoder,
	encodeControlMessage,
	isChildToParentMessage,
	isPtyCommand,
	type ChildToParentMessage,
	type ControlReady,
	type ControlResponse,
	type ParentToChildMessage,
	type PtyCommandInput,
	type PtySessionEvent,
} from "./pty-protocol.ts";
import { formatToolCall } from "./render.ts";
import { NestedSettleGate } from "./nested-settle.ts";
import { piInvocation } from "./rpc-child.ts";
import { discardEmptySession, discardUnusedSession, isParentSessionFile, prepareChildSession, sessionOwnershipIssue } from "./session-tree.ts";
import {
	SESSION_GUARD_ENV,
	SESSION_GUARD_FILES_ENV,
	SESSION_GUARD_OWN_ENV,
	SESSION_GUARD_PARENT_ENV,
	SESSION_GUARD_TASK_ENV,
	sessionGuardExtensionPath,
	sessionGuardManifestChain,
} from "./session-guard.ts";
import type { ChildEvent, ChildLauncher, LaunchHandle, LaunchRequest, Usage } from "./tasks.ts";

/**
 * Launches a Subagent as a real interactive `pi` on its own PTY.
 *
 * Why a PTY: Pi only opens its terminal UI when stdin and stdout are TTYs
 * (`pi --mode rpc` deliberately has no UI). A PTY gives the child its own real
 * TUI, so it can be attached to later without re-rendering a transcript.
 *
 * Why a control channel: a PTY is a byte stream, not a command protocol. The
 * child loads `pty-control.ts`, which connects back over a local socket, so the
 * launcher can still prompt, steer, abort, read stats and receive events through
 * the unchanged `ChildLauncher` interface.
 *
 * Everything the Task registry needs is preserved: model selection, the agent's
 * limits, worktree cwd, nested-task ledger and the nesting depth environment.
 */

export interface PtyExitEvent {
	exitCode: number;
	signal?: number | string;
}

/** The small surface of a PTY process this launcher uses. */
export interface PtyProcess {
	readonly pid: number;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(signal?: NodeJS.Signals | string): void;
	/** A disposer is accepted too, matching both node-pty and simple adapters. */
	onData(listener: (data: string) => void): void | (() => void);
	onExit(listener: (event: PtyExitEvent) => void): void | (() => void);
}

export interface PtySpawnOptions {
	cols: number;
	rows: number;
	cwd: string;
	env: NodeJS.ProcessEnv;
	name: string;
}

export type PtySpawner = (command: string, args: string[], options: PtySpawnOptions) => PtyProcess;

export interface PtyLauncherOptions {
	/** Model to give the child when its agent definition does not pin one. */
	parentModel?: string;
	/**
	 * The Parent's project-trust decision for the child's working directory.
	 * Passed as `--approve`/`--no-approve` so a trust-gated project never opens
	 * an invisible startup dialog that the control channel cannot answer.
	 */
	projectTrust?: boolean;
	/** Override how `pi` is invoked; tested separately from the install layout. */
	invocation?: { command: string; args: string[] };
	/** Extra child arguments, used by tests to load a fixture extension. */
	extraArgs?: string[];
	/** The PTY implementation. Defaults to `node-pty`, loaded lazily. */
	spawnPty?: PtySpawner;
	/** Grace period before SIGTERM, then before SIGKILL, in milliseconds. */
	stopGraceMs?: number;
	/** Agent directory to mirror for MCP filtering; defaults to Pi's own. */
	agentDir?: string;
	/** Absolute path to the child control extension. */
	controlExtension?: string;
	/** Absolute path to the child session guard extension. */
	guardExtension?: string;
	/** PTY geometry. The view can resize it later through the launch handle. */
	cols?: number;
	rows?: number;
	/** How long to wait for the child extension to connect and start its session. */
	readyTimeoutMs?: number;
	/** How long a control command may remain unanswered. */
	commandTimeoutMs?: number;
	/**
	 * How long to wait for a replacement session after the child closes its
	 * control channel for `/new`, `/reload` or `/resume`. The child process is
	 * still alive during this window, so it is not treated as an exit.
	 */
	reconnectTimeoutMs?: number;
	/**
	 * How long after a prompt is accepted to wait for the first agent event. A
	 * prompt can be swallowed by a child's `input` handler or an extension
	 * command, in which case no run starts and the Task must not hang.
	 */
	promptStartTimeoutMs?: number;
	/** How long an unauthenticated connection may wait for its hello. */
	handshakeTimeoutMs?: number;
	/**
	 * Grace before a turn boundary with no live nested Tasks is trusted, plus
	 * the watchdog interval and cap for a held nested delivery.
	 */
	nestedGraceMs?: number;
	nestedHoldIntervalMs?: number;
	nestedHoldLimitMs?: number;
	/** Concurrent unauthenticated connections kept before the oldest is dropped. */
	maxPendingConnections?: number;
	/** Live terminal bytes, for a future attach view. */
	onTerminalData?: (data: string) => void;
	/** TERM advertised to the child. */
	terminalName?: string;
	/** The child's TUI mode. Fullscreen is pinned so alt-screen handoff is clean. */
	tuiMode?: "fullscreen" | "regular";
	/** Extra environment for the child; merged after the inherited environment. */
	env?: NodeJS.ProcessEnv;
	/**
	 * Called as soon as the run exists, before the child is spawned. Lets an
	 * attach view adopt the PTY and start mirroring from the first byte.
	 */
	onLaunch?(taskId: string, handle: PtyLaunchHandle): void;
}

/** `LaunchHandle` plus the terminal controls an attach view needs. */
export interface PtyLaunchHandle extends LaunchHandle {
	readonly pid: number | undefined;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	onData(listener: (data: string) => void): () => void;
	onExit(listener: (event: PtyExitEvent) => void): () => void;
	/** Send a control command to the child and wait for its reply. */
	control(command: PtyCommandInput): Promise<ControlResponse>;
}

export function createPtyLauncher(options: PtyLauncherOptions = {}): ChildLauncher {
	return {
		launch(request: LaunchRequest): PtyLaunchHandle {
			return new PtyChildRun(request, options).start();
		},
	};
}

/** The control extension that ships beside this file. */
export function ptyControlExtensionPath(): string {
	return fileURLToPath(new URL("./pty-control.ts", import.meta.url));
}

/**
 * `pi` in interactive mode, with the same session, model and limits the RPC
 * launcher gives a child. No `--mode rpc`: a PTY child must own its TUI.
 */
export function ptyChildArgs(
	request: LaunchRequest,
	options: {
		promptFile: string;
		parentModel?: string;
		controlExtension?: string;
		tuiMode?: "fullscreen" | "regular";
		projectTrust?: boolean;
		sessionFile?: string;
		appendPrompt?: boolean;
		guardExtension?: string;
	},
): string[] {
	const agent = request.agent;
	const resumed = Boolean(request.resumeSessionFile);
	const args = ["--tui-mode", options.tuiMode ?? "fullscreen", "--name", `${agent.name}: ${request.task.name || request.task.title}`];
	// Project trust must be decided before the TUI starts. In a PTY child the
	// built-in prompt is rendered on a terminal the Parent cannot see, so the
	// control extension never connects and the Task times out. The Parent has
	// already made this decision for the same project; carry it explicitly.
	if (options.projectTrust === true) args.push("--approve");
	else if (options.projectTrust === false) args.push("--no-approve");
	const sessionFile = options.sessionFile ?? request.resumeSessionFile;
	if (sessionFile) args.push("--session", sessionFile);
	// Keep the child's own /new, /branch and nested children in the Parent's
	// session directory, which is the directory Pi's /resume reads. A session
	// file and an explicit directory are not both needed, so pass exactly one.
	if (request.sessionFileDir) args.push("--session-dir", request.sessionFileDir);
	else if (!sessionFile) args.push("--session-dir", request.sessionDir);

	// A genuine resumed session carries its persisted system message. A legacy
	// or header-only session does not; the launcher decides from the prepared
	// file so resuming one still restores the agent prompt.
	if (options.appendPrompt ?? !resumed) args.push("--append-system-prompt", options.promptFile);
	const model = request.model ?? agent.model ?? options.parentModel;
	if (model) args.push("--model", model);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	if (agent.extensions === "none") args.push("--no-extensions");

	const limits = request.limits;
	if (limits.effort) args.push("--thinking", limits.effort);
	if (limits.contextFiles === "none") args.push("--no-context-files");

	if (limits.skills === "none") args.push("--no-skills");
	else if (Array.isArray(limits.skills)) for (const skill of limits.skills) args.push("--skill", skill);

	// A named MCP list is handled by a filtered --agent-dir, built in start().
	if (limits.mcpServers === "none") args.push("--no-mcp");

	for (const hook of limits.hooks ?? []) args.push("--extension", hook);

	// Explicit `--extension` survives `--no-extensions`, so the control channel
	// is present even for an agent that inherits nothing else.
	args.push("--extension", options.controlExtension ?? ptyControlExtensionPath());
	// The session guard must also survive `--no-extensions`: it is the only
	// in-process defence against `/resume` opening the Parent or a sibling.
	args.push("--extension", options.guardExtension ?? sessionGuardExtensionPath());
	return args;
}

const MAX_UNAUTHENTICATED_BYTES = 64 * 1024;
const MAX_UNAUTHENTICATED_CONNECTIONS = 8;
const UNAUTHENTICATED_TIMEOUT_MS = 5_000;

class PtyChildRun {
	private readonly request: LaunchRequest;
	private readonly options: PtyLauncherOptions;
	private child: PtyProcess | undefined;
	private server: net.Server | undefined;
	private socket: net.Socket | undefined;
	private readonly pendingConnections = new Set<net.Socket>();
	/** PID the spawned PTY owns; a hello must present it before it may speak. */
	private expectedPid: number | undefined;
	/** PID the first accepted hello presented; only that process may reconnect. */
	private channelPid: number | undefined;
	private handshakeRejection: string | undefined;
	private socketPath: string | undefined;
	private socketDir: string | undefined;
	private token = "";
	private promptFile: string | undefined;
	private filteredAgentDir: string | undefined;

	private stopped = false;
	private settled = false;
	private settling = false;
	private readyReceived = false;
	private prompted = false;
	private agentStarted = false;
	/** A TUI dialog is waiting for the human; the child is not stuck. */
	private uiPromptActive = false;
	/** The session the child last reported; tracks `/new` and `/resume`. */
	private sessionFile: string | undefined;
	/** The file this launch prepared, kept separately from a later switch. */
	private preparedSessionFile: string | undefined;
	/** The prepared file was created by this launch and may still be an orphan. */
	private preparedSessionCreated = false;
	/** Stat immediately after preparation; an unchanged file was never written. */
	private preparedSessionStat: { size: number; mtimeMs: number } | undefined;
	/** The prepared session has no recorded prompt and needs the agent's. */
	private appendPrompt = true;
	private readyTimer: NodeJS.Timeout | undefined;
	private reconnectTimer: NodeJS.Timeout | undefined;
	private promptStartTimer: NodeJS.Timeout | undefined;
	private readonly stopTimers: NodeJS.Timeout[] = [];
	private readonly pending = new Map<
		string,
		{ resolve: (response: ControlResponse) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
	>();

	private requestId = 0;
	private messageNumber = 0;
	private readonly readyPromise: Promise<void>;
	private resolveReady!: () => void;
	private rejectReady!: (error: Error) => void;
	private assistantText = "";
	private assistantError: string | undefined;
	private lastUsage: Usage | undefined;
	/** Incremented on every agent_start; identifies which run settled. */
	private runGeneration = 0;
	private runActive = false;
	private readonly nestedSettle: NestedSettleGate;

	private terminalTail = "";
	private exitEvent: PtyExitEvent | undefined;
	private readonly dataListeners = new Set<(data: string) => void>();
	private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();

	constructor(request: LaunchRequest, options: PtyLauncherOptions) {
		this.request = request;
		this.options = options;
		this.readyPromise = new Promise<void>((resolve, reject) => {
			this.resolveReady = resolve;
			this.rejectReady = reject;
		});
		// A failed launch rejects this promise even when nobody is steering yet.
		void this.readyPromise.catch(() => undefined);
		this.nestedSettle = new NestedSettleGate(
			{
				liveNestedTasks: () =>
					(readLedger(ledgerPath(this.request.sessionDir, this.request.task.id))?.tasks ?? []).filter(
						(nested) => nested.state === "running" || nested.state === "queued",
					).length,
				closed: () => this.stopped || this.settled,
				generation: () => this.runGeneration,
				running: () => this.runActive,
				status: async () => {
					const state = await this.sendCommand({ type: "get_state" }, 1000).catch(() => undefined);
					if (!state?.data) return undefined;
					return { running: state.data.isStreaming === true, pending: state.data.hasPendingMessages === true };
				},
				settle: (aborted) => this.settle(aborted),
				emitActivity: (text) => this.emit({ kind: "activity", text }),
			},
			{
				graceMs: options.nestedGraceMs,
				holdIntervalMs: options.nestedHoldIntervalMs,
				holdLimitMs: options.nestedHoldLimitMs,
			},
		);
	}

	start(): PtyLaunchHandle {
		const run = this;
		const handle: PtyLaunchHandle = {
			get pid() {
				return run.child?.pid;
			},
			steer: (message, mode) => run.steer(message, mode),
			stop: () => run.stop(),
			write: (data) => run.write(data),
			resize: (cols, rows) => run.resize(cols, rows),
			onData: (listener) => run.onData(listener),
			onExit: (listener) => run.onExit(listener),
			control: (command) => run.control(command),
		};
		try {
			run.options.onLaunch?.(run.request.task.id, handle);
		} catch (error) {
			run.complete({ kind: "failed", error: `Could not attach to the subagent terminal: ${describe(error)}` });
			return handle;
		}
		run.prepareAndListen();
		return handle;
	}

	async steer(message: string, mode: "steer" | "queue" = "steer"): Promise<void> {
		if (this.stopped || this.settled) throw new Error("The Subagent has stopped.");
		await this.whenReady();
		const response = await this.sendCommand({ type: mode === "queue" ? "follow_up" : "steer", message });
		if (!response.success) throw new Error(response.error ?? "The Subagent rejected the message.");
	}

	/** Nested routing needs the same ready gate as steering; a reply may be async. */
	async control(command: PtyCommandInput): Promise<ControlResponse> {
		if (this.stopped || this.settled) throw new Error("The Subagent has stopped.");
		await this.whenReady();
		return this.sendCommand(command);
	}

	/** A message can arrive while the child is still opening its session. */
	private async whenReady(): Promise<void> {
		if (this.readyReceived) return;
		if (this.stopped || this.settled) throw new Error("The Subagent has stopped.");
		const timeoutMs = this.options.readyTimeoutMs ?? 30_000;
		let timer: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				this.readyPromise,
				new Promise<void>((_resolve, reject) => {
					timer = setTimeout(() => reject(new Error("The subagent did not become ready in time.")), timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	write(data: string): void {
		if (this.stopped || this.settled) return;
		this.child?.write(data);
	}

	resize(cols: number, rows: number): void {
		if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return;
		this.child?.resize(Math.floor(cols), Math.floor(rows));
	}

	onData(listener: (data: string) => void): () => void {
		this.dataListeners.add(listener);
		return () => this.dataListeners.delete(listener);
	}

	onExit(listener: (event: PtyExitEvent) => void): () => void {
		this.exitListeners.add(listener);
		if (this.exitEvent) queueMicrotask(() => listener(this.exitEvent!));
		return () => this.exitListeners.delete(listener);
	}

	stop(): void {
		if (this.stopped || this.settled) return;
		this.stopped = true;
		this.nestedSettle.dispose();
		this.rejectReady(new Error("The Subagent has stopped."));
		this.clearTimers();

		// Ask politely if the channel is up; the timers below are the guarantee.
		try {
			this.socket?.write(encodeControlMessage({ type: "abort", id: `stop-${++this.requestId}` }));
			this.socket?.write(encodeControlMessage({ type: "shutdown", id: `stop-${++this.requestId}` }));
		} catch {
			// The child may already be gone.
		}

		if (!this.child) {
			// Nothing was spawned, or it has already been reaped. The registry
			// waits for an exit before reclaiming a worktree, so report that this
			// run can never leave a child behind.
			this.discardPreparedSession();
			this.notifyExit({ exitCode: 0 });
			this.cleanup();
			return;
		}

		const grace = this.options.stopGraceMs ?? 3000;
		this.stopTimers.push(
			setTimeout(() => {
				this.killChild("SIGTERM");
			}, grace),
		);
		this.stopTimers.push(
			setTimeout(() => {
				this.killChild("SIGKILL");
				this.cleanup();
			}, grace + 2000),
		);
	}

	private prepareAndListen(): void {
		try {
			fs.mkdirSync(this.request.sessionDir, { recursive: true });
			this.promptFile = path.join(this.request.sessionDir, `prompt-${this.request.task.id}.md`);
			const memory = readMemory(this.request.limits.memory, this.request.environment.cwd);
			if (memory.error) throw new Error(`memory could not be read: ${memory.error}`);
			const prompt = memory.text ? `${this.request.agent.systemPrompt}\n\n${memory.text}` : this.request.agent.systemPrompt;
			fs.writeFileSync(this.promptFile, prompt, { encoding: "utf-8", mode: 0o600 });
			const prepared = prepareChildSession({
				sessionDir: this.request.sessionFileDir ?? this.request.sessionDir,
				parentSessionFile: this.request.parentSessionFile,
				cwd: this.request.environment.cwd,
				taskId: this.request.task.id,
				resumeSessionFile: this.request.resumeSessionFile,
			});
			this.preparedSessionFile = prepared.file;
			this.sessionFile = prepared.file;
			this.request.onSessionPrepared?.(prepared.file);
			this.preparedSessionCreated = prepared.created;
			if (prepared.created) this.preparedSessionStat = statOf(prepared.file);
			this.appendPrompt = prepared.needsPrompt;

			if (Array.isArray(this.request.limits.mcpServers) && this.request.limits.mcpServers.length > 0) {
				this.filteredAgentDir = createFilteredAgentDir(
					path.join(this.request.sessionDir, `mcp-${this.request.task.id}`),
					this.request.limits.mcpServers,
					this.request.parentCwd,
					this.options.agentDir,
				);
			}
		} catch (error) {
			this.complete({ kind: "failed", error: `Could not prepare the subagent: ${describe(error)}` });
			return;
		}

		try {
			this.createControlEndpoint();
		} catch (error) {
			this.complete({ kind: "failed", error: `Could not start the subagent control channel: ${describe(error)}` });
			return;
		}
	}

	private createControlEndpoint(): void {
		this.token = crypto.randomBytes(32).toString("hex");
		const windows = process.platform === "win32";
		if (windows) {
			this.socketPath = `\\\\.\\pipe\\pi-attach-${process.pid}-${crypto.randomBytes(8).toString("hex")}`;
		} else {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-attach-pty-"));
			fs.chmodSync(dir, 0o700);
			this.socketDir = dir;
			this.socketPath = path.join(dir, "control.sock");
		}

		const server = net.createServer((socket) => this.handleConnection(socket));
		this.server = server;
		server.on("error", (error) => {
			if (this.stopped || this.settled) return;
			this.complete({ kind: "failed", error: `The subagent control channel failed: ${describe(error)}` });
		});
		server.listen(this.socketPath, () => {
			if (this.stopped || this.settled) return;
			this.spawnChild();
		});
	}

	private spawnChild(): void {
		const invocation = this.options.invocation ?? piInvocation();
		const args = [
			...invocation.args,
			...ptyChildArgs(this.request, {
				promptFile: this.promptFile!,
				parentModel: this.options.parentModel,
				controlExtension: this.options.controlExtension,
				guardExtension: this.options.guardExtension,
				tuiMode: this.options.tuiMode,
				projectTrust: this.options.projectTrust,
				sessionFile: this.sessionFile,
				appendPrompt: this.appendPrompt,
			}),
			...(this.filteredAgentDir ? ["--agent-dir", this.filteredAgentDir] : []),
			...(this.options.extraArgs ?? []),
		];

		const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
		const env: NodeJS.ProcessEnv = {
			// A real child must not inherit the Parent's own session identity: Pi
			// would treat it as the same conversation and mix the two transcripts.
			...childEnvironment({ ...process.env, ...this.options.env }),
			PI_SUBAGENT_CHILD: "1",
			PI_SUBAGENT_DEPTH: String((Number.isFinite(depth) ? depth : 0) + 1),
			PI_ATTACH_TASK_ID: this.request.task.id,
			PI_ATTACH_LEDGER: ledgerPath(this.request.sessionDir, this.request.task.id),
			[CONTROL_SOCKET_ENV]: this.socketPath!,
			[CONTROL_TOKEN_ENV]: this.token,
			[SESSION_GUARD_ENV]: "1",
			[SESSION_GUARD_FILES_ENV]: sessionGuardManifestChain(this.request.sessionDir),
			[SESSION_GUARD_PARENT_ENV]: this.request.parentSessionFile ?? "",
			[SESSION_GUARD_TASK_ENV]: this.request.task.id,
			[SESSION_GUARD_OWN_ENV]: this.preparedSessionFile ?? "",
			TERM: this.options.terminalName ?? "xterm-256color",
		};

		const spawnPty = this.options.spawnPty ?? defaultPtySpawner();
		let child: PtyProcess;
		try {
			child = spawnPty(invocation.command, args, {
				cols: this.options.cols ?? 120,
				rows: this.options.rows ?? 40,
				cwd: this.request.environment.cwd,
				env,
				name: this.options.terminalName ?? "xterm-256color",
			});
		} catch (error) {
			this.complete({ kind: "failed", error: `Could not start the subagent: ${describe(error)}` });
			return;
		}
		this.child = child;
		// node-pty spawns the child directly, so the PTY pid is the Pi process
		// that will open the control channel. A wrapper that replaces its own PID
		// would break the handshake by design: the token alone must not let an
		// unrelated process (for example a nested child that inherited the
		// environment) claim this Task.
		this.expectedPid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : undefined;

		child.onData((data) => {
			this.terminalTail = `${this.terminalTail}${data}`.slice(-16_384);
			this.options.onTerminalData?.(data);
			for (const listener of this.dataListeners) {
				try {
					listener(data);
				} catch {
					// A view listener must not break the child process.
				}
			}
		});

		child.onExit((event) => this.handleExit(event));

		this.armFirstReadyTimer();
	}

	/** The child has not reported its session yet; a reconnect must not disarm this. */
	private armFirstReadyTimer(): void {
		if (this.readyTimer) clearTimeout(this.readyTimer);
		this.readyTimer = setTimeout(() => {
			if (this.stopped || this.settled || this.readyReceived) return;
			this.complete({
				kind: "failed",
				error: `The subagent did not open its control channel in time.${this.handshakeRejection ? ` ${this.handshakeRejection}` : ""} Check that the child can load pty-control.ts.`,
			});
		}, this.options.readyTimeoutMs ?? 30_000);
		this.readyTimer.unref?.();
	}

	private handleConnection(socket: net.Socket): void {
		if (this.stopped || this.settled || this.exitEvent) {
			socket.destroy();
			return;
		}
		// A later connection is not rejected up front: `/new`, `/reload` and
		// `/resume` tear down the old extension instance and load a new one, which
		// opens a fresh socket. The hello proves it comes from the same child.

		// Bound unauthenticated peers. The oldest is evicted rather than refusing
		// the newest connection, so a stalled or hostile socket cannot block the
		// real child from opening its channel.
		const limit = Math.max(1, this.options.maxPendingConnections ?? MAX_UNAUTHENTICATED_CONNECTIONS);
		while (this.pendingConnections.size >= limit) {
			const oldest = this.pendingConnections.values().next().value;
			if (!oldest) break;
			this.pendingConnections.delete(oldest);
			oldest.destroy();
		}
		this.pendingConnections.add(socket);

		socket.setNoDelay?.(true);
		let authenticated = false;
		let rejected = false;
		let received = 0;
		let handshakeTimer: NodeJS.Timeout | undefined;

		const finishHandshake = (): void => {
			if (handshakeTimer) clearTimeout(handshakeTimer);
			handshakeTimer = undefined;
			this.pendingConnections.delete(socket);
		};

		const reject = (): void => {
			if (rejected) return;
			rejected = true;
			finishHandshake();
			socket.destroy();
		};

		handshakeTimer = setTimeout(() => {
			if (authenticated) return;
			reject();
		}, this.options.handshakeTimeoutMs ?? UNAUTHENTICATED_TIMEOUT_MS);
		handshakeTimer.unref?.();

		const decoder = createControlDecoder(
			(message) => {
				if (rejected) return;
				if (!authenticated) {
					if (message.type !== "hello") {
						reject();
						return;
					}
					if (message.version !== PTY_PROTOCOL_VERSION || !tokenMatches(this.token, message.token)) {
						this.handshakeRejection = "The subagent control channel rejected an invalid handshake.";
						reject();
						return;
					}
					if (!Number.isInteger(message.pid) || message.pid <= 0) {
						this.handshakeRejection = "The subagent control channel did not identify its process.";
						reject();
						return;
					}
					if (!this.adoptSocket(socket, message.pid)) {
						this.handshakeRejection = "The subagent control channel did not come from the spawned child process.";
						reject();
						return;
					}
					authenticated = true;
					finishHandshake();
					return;
				}

				// A child only ever sends child-to-parent records. A command here is
				// a protocol mistake and is ignored rather than executed.
				if (isPtyCommand(message) || !isChildToParentMessage(message)) return;
				this.handleChildMessage(message);
			},
			{
				onError: (error) => {
					if (!authenticated) {
						reject();
						return;
					}
					this.note(`Control channel: ${error.message}`);
				},
			},
		);

		socket.on("data", (chunk: Buffer) => {
			if (rejected) return;
			if (!authenticated) {
				// A hello is tiny. Bound everything buffered before authentication so
				// an unauthenticated peer cannot allocate the full record cap.
				received += chunk.length;
				if (received > MAX_UNAUTHENTICATED_BYTES) {
					reject();
					return;
				}
			}
			decoder.push(chunk);
		});
		socket.on("error", () => {
			// `close` follows and decides whether this was fatal.
		});
		socket.on("close", () => {
			finishHandshake();
			if (this.socket !== socket) return;
			this.socket = undefined;
			this.rejectPending(new Error("The subagent control channel closed."));
			if (this.stopped || this.settled || this.settling) return;
			if (!this.child || this.exitEvent) {
				this.complete({ kind: "failed", error: "The subagent control channel closed before the Task finished." });
				return;
			}
			// The process is still alive: this is a session replacement, not an
			// exit. Keep the Task running and give the new extension instance time
			// to connect and report the session it opened.
			this.armReconnectTimer();
		});
	}

	/**
	 * Authenticate a connection against the child process that already owns the
	 * channel. The token alone is not enough: a stale or unrelated process that
	 * can read it must not take over a live Task. A new extension instance in
	 * the same child presents the same PID and may replace the old socket.
	 */
	private adoptSocket(socket: net.Socket, pid: number): boolean {
		// The first hello names the process that owns this Task. Pin it to the PID
		// the spawner returned, not merely to the first process that guessed the
		// token. Reconnects from a new extension instance keep the same PID.
		if (this.expectedPid !== undefined) {
			if (pid !== this.expectedPid) return false;
		} else if (this.channelPid !== undefined && pid !== this.channelPid) {
			return false;
		}
		if (this.channelPid === undefined) {
			if (!Number.isInteger(pid) || pid <= 0) return false;
		}
		this.channelPid = pid;
		const previous = this.socket;
		this.socket = socket;
		this.clearReconnectTimer();
		if (previous && previous !== socket) {
			// The old bridge is being torn down. Stop using it before destroying it
			// so its close handler does not look like the current channel closing.
			this.rejectPending(new Error("The subagent control channel was replaced by a new session."));
			previous.destroy();
		}
		// A channel can close before the first ready, and its replacement is not
		// guaranteed to report either. Re-arm the startup deadline, or that one
		// close would leave the Task waiting forever with no timer at all.
		if (this.readyReceived) this.armReconnectReadyTimer();
		else this.armFirstReadyTimer();
		return true;
	}

	private armReconnectTimer(): void {
		this.clearReconnectTimer();
		if (this.readyTimer) clearTimeout(this.readyTimer);
		this.readyTimer = undefined;
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			if (this.stopped || this.settled || this.settling || this.socket || this.exitEvent) return;
			this.complete({
				kind: "failed",
				error: "The subagent closed its control channel and did not reconnect before the Task finished.",
			});
		}, this.options.reconnectTimeoutMs ?? this.options.readyTimeoutMs ?? 30_000);
		this.reconnectTimer.unref?.();
	}

	private armReconnectReadyTimer(): void {
		if (this.readyTimer) clearTimeout(this.readyTimer);
		this.readyTimer = setTimeout(() => {
			if (this.stopped || this.settled || this.readyReceived === false) return;
			this.complete({
				kind: "failed",
				error: "The subagent reconnected but did not report its replacement session in time.",
			});
		}, this.options.readyTimeoutMs ?? 30_000);
		this.readyTimer.unref?.();
	}

	private clearReconnectTimer(): void {
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = undefined;
	}

	private handleChildMessage(message: ChildToParentMessage): void {
		if (this.stopped || this.settled) return;
		switch (message.type) {
			case "response": {
				const pending = this.pending.get(message.id);
				if (!pending) return;
				this.pending.delete(message.id);
				clearTimeout(pending.timer);
				pending.resolve(message);
				return;
			}
			case "ready":
				void this.handleReady(message);
				return;
			case "event":
				this.handleEvent(message.event);
				return;
			case "log":
				if (message.level !== "info") this.note(message.message);
				return;
			case "goodbye":
				// Normal shutdown follows; the PTY exit handler reports anything
				// that was not expected.
				return;
			case "hello":
				return;
		}
	}

	private handleReady(ready: ControlReady): void {
		if (this.stopped || this.settled) return;
		if (this.readyTimer) clearTimeout(this.readyTimer);
		this.readyTimer = undefined;
		this.clearReconnectTimer();

		const first = !this.readyReceived;
		const candidate = this.safeReportedSession(ready.sessionFile);
		// A child's `/resume` can select the Parent or a sibling because both
		// files live in the same directory. Keep the child's own session instead
		// of recording a history this Task does not own.
		const reported = candidate ?? this.sessionFile;
		if (first) {
			this.readyReceived = true;
			this.resolveReady();
			this.sessionFile = reported;
			this.emit({ kind: "started", sessionFile: reported });
		} else if (reported && reported !== this.sessionFile) {
			// `/new`, `/resume` and a reload can all put the child in a different
			// session. The finished Task must remember the latest one, or resuming
			// it would reopen the session it has just left.
			this.sessionFile = reported;
			this.emit({ kind: "started", sessionFile: reported });
		}

		if (!reported) {
			// Some Pi versions only know the path after the session is persisted;
			// ask once, without holding up the prompt.
			void this.refreshSessionFile();
		}

		if (first && !this.prompted) {
			this.prompted = true;
			void this.sendInitialPrompt();
		}
	}

	private async sendInitialPrompt(): Promise<void> {
		try {
			const response = await this.sendCommand({ type: "prompt", message: this.request.task.prompt });
			if (!response.success) {
				this.complete({ kind: "failed", error: response.error ?? "The child rejected the prompt." });
				return;
			}
			if (response.data?.disposition === "handled") {
				this.complete({ kind: "failed", error: "The child handled the prompt without starting an agent run." });
				return;
			}
			this.armPromptStartTimer();
		} catch (error) {
			this.complete({ kind: "failed", error: `The subagent did not accept the prompt: ${describe(error)}` });
		}
	}

	private armPromptStartTimer(): void {
		if (this.agentStarted || this.stopped || this.settled || this.uiPromptActive || this.promptStartTimer) return;
		this.promptStartTimer = setTimeout(() => {
			this.promptStartTimer = undefined;
			if (this.agentStarted || this.stopped || this.settled) return;
			// A dialog owns the child's input; the run has not been swallowed.
			if (this.uiPromptActive) return;
			this.complete({
				kind: "failed",
				error: "The child accepted the prompt but did not start an agent run. An input handler or extension command may have handled it.",
			});
		}, this.options.promptStartTimeoutMs ?? 10_000);
		this.promptStartTimer.unref?.();
	}

	private markAgentStarted(): void {
		this.agentStarted = true;
		if (this.promptStartTimer) clearTimeout(this.promptStartTimer);
		this.promptStartTimer = undefined;
	}

	private async refreshSessionFile(): Promise<void> {
		try {
			const stats = await this.sendCommand({ type: "get_session_stats" });
			const sessionFile = this.safeReportedSession(typeof stats.data?.sessionFile === "string" ? stats.data.sessionFile : undefined);
			if (sessionFile && sessionFile !== this.sessionFile) {
				this.sessionFile = sessionFile;
				this.emit({ kind: "started", sessionFile });
			}
		} catch {
			// The session file also arrives with the Delivery's usage stats.
		}
	}

	/** A reported file is usable only when this Task owns it. */
	private safeReportedSession(file: string | undefined): string | undefined {
		if (!file) return undefined;
		if (isParentSessionFile(file, this.request.parentSessionFile)) return undefined;
		const issue = sessionOwnershipIssue({
			source: file,
			sessionDir: this.request.sessionFileDir ?? this.request.sessionDir,
			parentSessionFile: this.request.parentSessionFile,
			taskId: this.request.task.id,
		});
		return issue ? undefined : file;
	}

	private handleEvent(event: PtySessionEvent): void {
		if (this.stopped || this.settled) return;
			switch (event.type) {
			case "agent_start":
				this.markAgentStarted();
				this.runGeneration += 1;
				this.runActive = true;
				this.nestedSettle.runStarted();
				return;
			case "agent_end":
				this.markAgentStarted();
				this.runActive = false;
				return;
			case "message_start": {
				this.markAgentStarted();
				const message = event.message as Record<string, unknown> | undefined;
				if (message?.role === "assistant") this.messageNumber += 1;
				return;
			}
			case "message_update": {
				const update = event.assistantMessageEvent as Record<string, unknown> | undefined;
				if (update?.type === "text_delta" && typeof update.delta === "string" && typeof update.contentIndex === "number") {
					this.emit({ kind: "assistantDelta", blockId: `${this.messageNumber}:${update.contentIndex}`, delta: update.delta });
				}
				const usage = usageFromUpdate(event.usage);
				if (usage) this.emitUsage(usage);
				return;
			}
			case "tool_execution_start": {
				const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
				const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
				this.emit({
					kind: "transcript",
					item: { kind: "tool", text: formatToolCall(toolName, event.args), status: "running", toolCallId, toolName, toolArgs: event.args },
				});
				return;
			}
			case "tool_execution_update": {
				const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
				if (!id) return;
				const result = toolResult(event.partialResult, false);
				if (result) this.emit({ kind: "toolUpdate", toolCallId: id, result, partial: true });
				return;
			}
			case "tool_execution_end": {
				void this.refreshUsage();
				const id = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
				if (!id) return;
				const result = toolResult(event.result, event.isError === true, event.durationMs);
				this.emit({ kind: "toolEnd", toolCallId: id, status: event.isError === true ? "error" : "ok", result });
				return;
			}
			case "message_end": {
				const message = event.message as Record<string, unknown> | undefined;
				const reported = usageFromUpdate(message?.usage);
				if (reported) this.emitUsage(reported);
				else void this.refreshUsage();
				if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
				this.assistantError = assistantFailure(message);
				for (const [index, block] of message.content.entries()) {
					if (typeof block !== "object" || block === null) continue;
					const content = block as Record<string, unknown>;
					if (content.type === "text" && typeof content.text === "string" && content.text.trim()) {
						this.assistantText = content.text;
						this.emit({ kind: "assistantFinal", blockId: `${this.messageNumber}:${index}`, text: content.text });
					}
				}
				return;
			}
			case "agent_settled":
				this.runActive = false;
				this.nestedSettle.agentSettled(event.aborted === true);
				return;
			case "ui_prompt_start":
				this.uiPromptActive = true;
				// A fresh Task prompts immediately. If the child opens a guardrail
				// dialog before the run starts, waiting for the human is expected, not
				// a swallowed prompt. The timer resumes when the dialog closes.
				if (this.promptStartTimer) clearTimeout(this.promptStartTimer);
				this.promptStartTimer = undefined;
				this.emit({ kind: "activity", text: waitingForInputText(event.kind, event.title) });
				return;
			case "ui_prompt_end":
				this.uiPromptActive = false;
				if (this.prompted && !this.agentStarted) this.armPromptStartTimer();
				return;
			default:
				return;
		}
	}

	/**
	 * Emit the Delivery only while the child still agrees that the run it
	 * belongs to has ended and nothing else is queued. Returns false when a
	 * follow-up started in the meantime, so the gate keeps watching.
	 */
	private async settle(aborted: boolean): Promise<boolean> {
		if (this.settling || this.stopped || this.settled) return false;
		this.settling = true;
		const generation = this.runGeneration;

		let text = this.assistantText;
		let usage = this.lastUsage;
		let busy = false;
		try {
			const [textResult, statsResult, stateResult] = await Promise.allSettled([
				this.sendCommand({ type: "get_last_assistant_text" }),
				this.sendCommand({ type: "get_session_stats" }),
				this.sendCommand({ type: "get_state" }, 1000),
			]);
			if (textResult.status === "fulfilled" && typeof textResult.value.data?.text === "string") text = textResult.value.data.text;
			if (statsResult.status === "fulfilled") usage = usageFromStats(statsResult.value.data) ?? usage;
			if (stateResult.status === "fulfilled") {
				busy = stateResult.value.data?.isStreaming === true || stateResult.value.data?.hasPendingMessages === true;
			}
		} catch {
			// The child may exit while its final stats are in flight. The tracked
			// text and usage from the event stream are the fallback.
		}
		// Give an agent_start that is already on the control channel one turn of
		// the event loop before committing.
		await new Promise((resolve) => setTimeout(resolve, 0));
		this.settling = false;

		if (!this.settled && !this.stopped && (busy || this.runActive || this.runGeneration !== generation)) {
			// A follow-up delivery is running or queued. Its own turn is the answer;
			// emitting this turn's text would truncate it.
			return false;
		}
		if (this.settled || this.stopped) return false;

		if (this.assistantError) {
			this.complete({ kind: "failed", error: this.assistantError, partial: text });
			return true;
		}
		if (aborted && !text.trim()) {
			this.complete({ kind: "failed", error: "The subagent run was aborted before it produced an answer." });
			return true;
		}
		this.complete({ kind: "settled", answer: text, usage });
		return true;
	}

	private async refreshUsage(): Promise<void> {
		if (this.stopped || this.settled) return;
		try {
			const stats = await this.sendCommand({ type: "get_session_stats" });
			const usage = usageFromStats(stats.data);
			if (usage) this.emitUsage(usage);
		} catch {
			// Usage is best effort while the child is busy.
		}
	}

	private emitUsage(usage: Usage): void {
		this.lastUsage = mergeUsage(this.lastUsage, usage);
		this.emit({ kind: "usage", usage });
	}

	private sendCommand(command: Record<string, unknown> & { type: string }, timeoutMs = this.options.commandTimeoutMs ?? 15_000): Promise<ControlResponse> {
		if (this.stopped || this.settled) return Promise.reject(new Error("The Subagent has stopped."));
		const socket = this.socket;
		if (!socket) return Promise.reject(new Error("The subagent control channel is not connected."));

		const id = `cmd-${++this.requestId}`;
		return new Promise<ControlResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`The subagent did not answer ${command.type} in time.`));
			}, timeoutMs);
			timer.unref?.();
			this.pending.set(id, { resolve, reject, timer });
			try {
				socket.write(encodeControlMessage({ ...command, id } as ParentToChildMessage));
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(new Error(describe(error)));
			}
		});
	}

	private handleExit(event: PtyExitEvent): void {
		if (this.exitEvent) return;
		this.child = undefined;
		// The child is gone; a pre-created session with no entries is an orphan.
		this.discardPreparedSession();
		this.notifyExit(event);
		if (this.stopped) {
			this.cleanup();
			return;
		}
		if (this.settled || this.settling) return;
		const detail = this.terminalTail.trim() ? `\n${plainTerminal(this.terminalTail).trim().slice(-2000)}` : "";
		const reason = event.signal ? `signal ${event.signal}` : `code ${event.exitCode ?? "unknown"}`;
		this.complete({ kind: "failed", error: `The subagent exited before finishing (${reason}).${detail}` });
	}

	/**
	 * A run that never spawned a PTY still has to report an exit. The registry
	 * holds a worktree until it sees one, so a failed spawn or a stop before the
	 * child exists would otherwise leave the Task waiting on a process that can
	 * never exit.
	 */
	private notifyExit(event: PtyExitEvent): void {
		if (this.exitEvent) return;
		this.exitEvent = event;
		for (const listener of this.exitListeners) {
			try {
				listener(event);
			} catch {
				// A terminal listener must not break the launcher's teardown.
			}
		}
	}

	private complete(event: ChildEvent): void {
		if (this.settled || this.stopped) return;
		this.settled = true;
		this.nestedSettle.dispose();
		this.rejectReady(new Error(event.kind === "failed" ? event.error : "The Task finished."));
		this.clearTimers();
		this.rejectPending(new Error("The Task finished."));
		// A failure before the PTY exists cannot have a writer, so remove the
		// empty header now. A spawned child is handled when its exit arrives.
		if (!this.child && !this.exitEvent) {
			this.discardPreparedSession();
			this.notifyExit({ exitCode: event.kind === "failed" ? 1 : 0 });
		}
		this.request.emit(event);
		this.stopChildAfterFinish();
		this.cleanup();
	}

	/**
	 * Remove the file this launch prepared when no child ever wrote to it, even
	 * if it was a non-empty copy of an existing session. If it changed, only a
	 * still-empty new header is removed; a real transcript is kept.
	 */
	private discardPreparedSession(): void {
		if (!this.preparedSessionCreated) return;
		this.preparedSessionCreated = false;
		const file = this.preparedSessionFile;
		if (discardUnusedSession(file, this.request.task.id, this.preparedSessionStat)) return;
		discardEmptySession(file, this.request.task.id);
	}

	private stopChildAfterFinish(): void {
		if (!this.child) return;
		try {
			this.child.kill("SIGTERM");
		} catch {
			// Already gone.
		}
		const timer = setTimeout(() => {
			try {
				this.child?.kill("SIGKILL");
			} catch {
				// Already gone.
			}
		}, 2000);
		timer.unref?.();
	}

	private cleanup(): void {
		this.clearTimers();
		for (const pending of this.pendingConnections) {
			try {
				pending.destroy();
			} catch {
				// Already gone, or never fully connected.
			}
		}
		this.pendingConnections.clear();
		if (this.socket) {
			try {
				this.socket.end();
				this.socket.destroy();
			} catch {
				// Parent-side teardown is best effort.
			}
			this.socket = undefined;
		}
		if (this.server) {
			try {
				this.server.close();
			} catch {
				// Not listening any more.
			}
			this.server = undefined;
		}
		if (this.socketDir) {
			fs.rmSync(this.socketDir, { recursive: true, force: true });
			this.socketDir = undefined;
		}
		this.cleanupFiles();
	}

	private cleanupFiles(): void {
		if (this.promptFile) {
			fs.rmSync(this.promptFile, { force: true });
			this.promptFile = undefined;
		}
		if (this.filteredAgentDir) {
			fs.rmSync(this.filteredAgentDir, { recursive: true, force: true });
			this.filteredAgentDir = undefined;
		}
	}

	private clearTimers(): void {
		for (const timer of this.stopTimers.splice(0)) clearTimeout(timer);
		if (this.readyTimer) clearTimeout(this.readyTimer);
		this.readyTimer = undefined;
		this.clearReconnectTimer();
		if (this.promptStartTimer) clearTimeout(this.promptStartTimer);
		this.promptStartTimer = undefined;
	}

	private rejectPending(error: Error): void {
		for (const pending of this.pending.values()) {
			clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}

	private killChild(signal: NodeJS.Signals): void {
		try {
			this.child?.kill(signal);
		} catch {
			// The process already exited.
		}
	}

	private emit(event: ChildEvent): void {
		if (this.stopped || this.settled) return;
		this.request.emit(event);
	}

	private note(text: string): void {
		this.emit({ kind: "transcript", item: { kind: "note", text } });
	}
}

let cachedSpawner: PtySpawner | undefined;

/** Load `node-pty` on first use, so existing RPC-only users need no native module. */
export function defaultPtySpawner(): PtySpawner {
	if (cachedSpawner) return cachedSpawner;
	cachedSpawner = createNodePtySpawner();
	return cachedSpawner;
}

export function createNodePtySpawner(load: () => unknown = loadNodePty): PtySpawner {
	return (command, args, options) => {
		const pty = load() as {
			spawn(
				file: string,
				argv: string[],
				options: { name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv },
			): {
				pid: number;
				write(data: string): void;
				resize(cols: number, rows: number): void;
				kill(signal?: string): void;
				onData(listener: (data: string) => void): { dispose?(): void } | void;
				onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose?(): void } | void;
			};
		};
		const child = pty.spawn(command, args, {
			name: options.name,
			cols: options.cols,
			rows: options.rows,
			cwd: options.cwd,
			env: options.env,
		});
		return {
			pid: child.pid,
			write: (data) => child.write(data),
			resize: (cols, rows) => child.resize(cols, rows),
			kill: (signal) => child.kill(typeof signal === "string" ? signal : undefined),
			onData: (listener) => {
				const disposable = child.onData(listener);
				return () => disposable?.dispose?.();
			},
			onExit: (listener) => {
				const disposable = child.onExit((event) => listener({ exitCode: event.exitCode, signal: event.signal }));
				return () => disposable?.dispose?.();
			},
		};
	};
}

function loadNodePty(): unknown {
	const require = createRequire(import.meta.url);
	const moduleName = process.env.PI_ATTACH_NODE_PTY ?? "node-pty";
	try {
		return require(moduleName);
	} catch (error) {
		throw new Error(
			`PTY subagents need the optional node-pty package (${moduleName}). Install it, set PI_ATTACH_NODE_PTY to its path, or pass a spawnPty implementation. ${describe(error)}`,
		);
	}
}

function tokenMatches(expected: string, actual: unknown): boolean {
	if (typeof actual !== "string") return false;
	const left = Buffer.from(expected, "utf8");
	const right = Buffer.from(actual, "utf8");
	return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function usageFromStats(data: unknown): Usage | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const record = data as Record<string, unknown>;
	const tokens = typeof record.tokens === "object" && record.tokens !== null ? (record.tokens as Record<string, unknown>) : {};
	const cost = typeof record.cost === "number" ? record.cost : undefined;
	const context = typeof record.contextUsage === "object" && record.contextUsage !== null ? (record.contextUsage as Record<string, unknown>) : {};

	return {
		turns: typeof record.assistantMessages === "number" ? record.assistantMessages : undefined,
		inputTokens: typeof tokens.input === "number" ? tokens.input : undefined,
		outputTokens: typeof tokens.output === "number" ? tokens.output : undefined,
		costUsd: cost,
		contextPercent: typeof context.percent === "number" ? context.percent : undefined,
	};
}

/**
 * Failure for a finalized assistant message, if the run did not complete.
 *
 * Pi reports a token-limit cut-off as `stopReason: "length"`: the model never
 * finished, so any text is partial and the Task must not look completed. A
 * later assistant message overwrites this outcome, so a successful retry or
 * compaction still settles normally.
 */
function assistantFailure(message: Record<string, unknown>): string | undefined {
	if (message.stopReason === "error") {
		return typeof message.errorMessage === "string" ? message.errorMessage : "The model returned an error.";
	}
	if (message.stopReason === "length") {
		return 'The subagent\'s response was truncated at the model\'s output token limit (stopReason "length"). Retry with a higher max output limit or split the Task into smaller steps.';
	}
	return undefined;
}

function usageFromUpdate(value: unknown): Usage | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const cost = typeof record.cost === "object" && record.cost !== null ? (record.cost as Record<string, unknown>) : {};
	const usage: Usage = {
		inputTokens: typeof record.input === "number" ? record.input : undefined,
		outputTokens: typeof record.output === "number" ? record.output : undefined,
		costUsd: typeof cost.total === "number" ? cost.total : undefined,
	};
	return Object.values(usage).some((entry) => entry !== undefined) ? usage : undefined;
}

function toolResult(value: unknown, isError: boolean, duration: unknown = undefined) {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { content?: unknown; details?: unknown };
	return {
		content: Array.isArray(record.content) ? record.content : [],
		details: record.details,
		isError,
		durationMs: typeof duration === "number" ? duration : undefined,
	};
}

function mergeUsage(base: Usage | undefined, next: Usage | undefined): Usage | undefined {
	if (!base) return next;
	if (!next) return base;
	const pick = (a?: number, b?: number) => {
		if (a === undefined) return b;
		if (b === undefined) return a;
		return Math.max(a, b);
	};
	return {
		turns: pick(base.turns, next.turns),
		inputTokens: pick(base.inputTokens, next.inputTokens),
		outputTokens: pick(base.outputTokens, next.outputTokens),
		costUsd: pick(base.costUsd, next.costUsd),
		contextPercent: pick(base.contextPercent, next.contextPercent),
		model: next.model ?? base.model,
	};
}

/** Best-effort readable tail for a failure message, without terminal control noise. */
function plainTerminal(text: string): string {
	return text
		.replace(/\x1b\][^\u0007]*(?:\u0007|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\r/g, "");
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function statOf(file: string): { size: number; mtimeMs: number } | undefined {
	try {
		const stat = fs.statSync(file);
		return { size: stat.size, mtimeMs: stat.mtimeMs };
	} catch {
		return undefined;
	}
}

function waitingForInputText(kind: unknown, title: unknown): string {
	const label = typeof title === "string" && title.trim() ? title.trim().replace(/\s+/g, " ") : "";
	const clipped = label.length <= 60 ? label : `${label.slice(0, 59)}…`;
	const what = typeof kind === "string" && kind ? ` (${kind})` : "";
	return `waiting for input${what}${clipped ? `: ${clipped}` : ""}`;
}
