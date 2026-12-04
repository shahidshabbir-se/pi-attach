import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readMemory } from "./agents.ts";
import { ledgerPath, readLedger } from "./ledger.ts";
import { createFilteredAgentDir } from "./mcp.ts";
import { NestedSettleGate } from "./nested-settle.ts";
import { formatToolCall } from "./render.ts";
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

export interface DialogRequest {
	id: string;
	method: "select" | "confirm" | "input" | "editor";
	title?: string;
	message?: string;
	options?: string[];
	placeholder?: string;
	prefill?: string;
}

export type DialogResponse = { value?: string; confirmed?: boolean; cancelled?: boolean };

export interface RpcLauncherOptions {
	/** Model to give the child when its agent definition does not pin one. */
	parentModel?: string;
	onDialog?(request: DialogRequest, agentName: string): Promise<DialogResponse>;
	/** Override how `pi` is invoked; tested separately from the install layout. */
	invocation?: { command: string; args: string[] };
	/** Extra child arguments, used by tests to load a fixture extension. */
	extraArgs?: string[];
	spawnChild?: typeof spawn;
	/** Grace period before SIGTERM, then before SIGKILL, in milliseconds. */
	stopGraceMs?: number;
	/**
	 * Grace before a turn boundary with no live nested Tasks is trusted.
	 * Overridable so tests can exercise the race without waiting 600ms.
	 */
	nestedGraceMs?: number;
	/** Watchdog interval and cap for a held nested delivery. */
	nestedHoldIntervalMs?: number;
	nestedHoldLimitMs?: number;
	/** Agent directory to mirror for MCP filtering; defaults to Pi's own. */
	agentDir?: string;
	/** The child's explicit session guard extension; overridable in tests. */
	guardExtension?: string;
}

/**
 * Split a byte stream into JSONL records. Only LF ends a record; U+2028 and
 * U+2029 are legal inside JSON strings and must not split it.
 */
export function createLineSplitter(onLine: (line: string) => void): (chunk: string) => void {
	let buffer = "";
	return (chunk: string) => {
		buffer += chunk;
		for (;;) {
			const index = buffer.indexOf("\n");
			if (index === -1) return;
			let line = buffer.slice(0, index);
			buffer = buffer.slice(index + 1);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			if (line.trim()) onLine(line);
		}
	};
}

/** Resolve the installed Pi CLI so a child runs the same build as its parent. */
export function piInvocation(): { command: string; args: string[] } {
	const script = process.argv[1];
	const isBunVirtual = script !== undefined && (script.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script));
	if (script && !isBunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script] };

	const execName = path.basename(process.execPath).toLowerCase();
	if (/^(node|bun)(\.exe)?$/.test(execName)) return { command: "pi", args: [] };
	return { command: process.execPath, args: [] };
}

export function childArgs(
	request: LaunchRequest,
	options: { promptFile: string; parentModel?: string; sessionFile?: string; appendPrompt?: boolean; guardExtension?: string },
): string[] {
	const agent = request.agent;
	const resumed = Boolean(request.resumeSessionFile);
	const args = ["--mode", "rpc", "--name", `${agent.name}: ${request.task.name || request.task.title}`];
	const sessionFile = options.sessionFile ?? request.resumeSessionFile;
	if (sessionFile) args.push("--session", sessionFile);
	// Keep the child's own /new, /branch and nested children in the Parent's
	// session directory, which is the directory Pi's /resume reads. A session
	// file and an explicit directory are not both needed, so pass exactly one.
	if (request.sessionFileDir) args.push("--session-dir", request.sessionFileDir);
	else if (!sessionFile) args.push("--session-dir", request.sessionDir);

	// A genuine resumed session carries its persisted system message. A legacy
	// or header-only session does not, and resuming without the agent prompt
	// would start a default Pi; the launcher decides from the prepared file.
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

	// A named list is handled by a filtered --agent-dir, built in launch().
	if (limits.mcpServers === "none") args.push("--no-mcp");

	// Hooks are extensions, which Pi loads in order.
	for (const hook of limits.hooks ?? []) args.push("--extension", hook);

	// Explicit `--extension` survives `--no-extensions`; RPC clients can switch
	// sessions too, so the same in-process guard protects this transport.
	args.push("--extension", options.guardExtension ?? sessionGuardExtensionPath());
	return args;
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
 * Runs each Subagent as a separate `pi --mode rpc` process, translating RPC
 * records into the ChildEvents the Task registry understands.
 */
export function createRpcLauncher(options: RpcLauncherOptions): ChildLauncher {
	const spawnChild = options.spawnChild ?? spawn;

	return {
		launch(request: LaunchRequest): LaunchHandle {
			let stopped = false;
			let settled = false;
			let child: ChildProcess | undefined;
			let promptFile: string | undefined;
			/** The file this launch prepared; kept separate from a later switch. */
			let preparedSessionFile: string | undefined;
			let preparedSessionCreated = false;
			let preparedSessionStat: { size: number; mtimeMs: number } | undefined;
			/** The session the child currently expects to append to. */
			let childSessionFile: string | undefined;
			let appendPrompt = true;
			let filteredAgentDir: string | undefined;
			const stopTimers: NodeJS.Timeout[] = [];
			let assistantText = "";
			let assistantError: string | undefined;
			let messageNumber = 0;
			/** Incremented on every agent_start; identifies which run settled. */
			let runGeneration = 0;
			let runActive = false;
			let settling = false;
			/** Declared before `finish` so a preparation failure can dispose it. */
			let nestedSettle: NestedSettleGate | undefined;

			const emit = (event: ChildEvent) => {
				if (stopped) return;
				request.emit(event);
			};

			/**
			 * Remove a prepared file no child ever wrote to; a changed file is
			 * kept (an empty new header is still removed) so real transcripts stay.
			 * Declared before `finish` (function declarations are hoisted) because a
			 * preparation failure reaches `finish` before this line would run if this
			 * were a `const`.
			 */
			function discardPreparedSession(): void {
				if (!preparedSessionCreated) return;
				preparedSessionCreated = false;
				if (discardUnusedSession(preparedSessionFile, request.task.id, preparedSessionStat)) return;
				discardEmptySession(preparedSessionFile, request.task.id);
			}

			const finish = (event: ChildEvent) => {
				// Settlement is once-only. A preparation failure, a spawn error and
				// an exit can all race to report the same launch; only the first may
				// emit, clean up, or settle the file.
				if (settled || stopped) return;
				settled = true;
				nestedSettle?.dispose();
				for (const timer of stopTimers) clearTimeout(timer);
				request.emit(event);
				child?.stdin?.end();
				if (promptFile) fs.rmSync(promptFile, { force: true });
				if (filteredAgentDir) fs.rmSync(filteredAgentDir, { recursive: true, force: true });
				// A spawn that never produced a process has no writer, so its
				// prepared file (including a non-empty copy) is safe to remove.
				if (!child && event.kind !== "settled") discardPreparedSession();
			};

			try {
				fs.mkdirSync(request.sessionDir, { recursive: true });
				promptFile = path.join(request.sessionDir, `prompt-${request.task.id}.md`);
				const memory = readMemory(request.limits.memory, request.environment.cwd);
				if (memory.error) throw new Error(`memory could not be read: ${memory.error}`);
				const prompt = memory.text ? `${request.agent.systemPrompt}\n\n${memory.text}` : request.agent.systemPrompt;
				fs.writeFileSync(promptFile, prompt, { encoding: "utf-8", mode: 0o600 });

				const prepared = prepareChildSession({
					sessionDir: request.sessionFileDir ?? request.sessionDir,
					parentSessionFile: request.parentSessionFile,
					cwd: request.environment.cwd,
					taskId: request.task.id,
					resumeSessionFile: request.resumeSessionFile,
				});
				preparedSessionFile = prepared.file;
				childSessionFile = prepared.file;
				request.onSessionPrepared?.(prepared.file);
				preparedSessionCreated = prepared.created;
				if (prepared.created) preparedSessionStat = statOf(prepared.file);
				appendPrompt = prepared.needsPrompt;

				// Only the servers this agent named may connect: Pi reads mcp.json
				// from the agent directory, so give the child a mirrored one.
				if (Array.isArray(request.limits.mcpServers) && request.limits.mcpServers.length > 0) {
					filteredAgentDir = createFilteredAgentDir(
						path.join(request.sessionDir, `mcp-${request.task.id}`),
						request.limits.mcpServers,
						request.parentCwd,
						options.agentDir,
					);
				}
			} catch (error) {
				finish({ kind: "failed", error: `Could not prepare the subagent: ${describe(error)}` });
				return { stop() {} };
			}

			const invocation = options.invocation ?? piInvocation();
			const args = [
				...invocation.args,
				...childArgs(request, {
					promptFile,
					parentModel: options.parentModel,
					sessionFile: childSessionFile,
					appendPrompt,
					guardExtension: options.guardExtension,
				}),
				...(filteredAgentDir ? ["--agent-dir", filteredAgentDir] : []),
				...(options.extraArgs ?? []),
			];
			const pending = new Map<string, (response: RpcRecord) => void>();
			let stderr = "";
			let requestId = 0;

			const send = (command: Record<string, unknown>) => {
				child?.stdin?.write(`${JSON.stringify(command)}\n`);
			};

			const sendCommand = (command: Record<string, unknown>, timeoutMs?: number): Promise<RpcRecord> => {
				const id = `cmd-${++requestId}`;
				return new Promise((resolve) => {
					let timer: NodeJS.Timeout | undefined;
					if (timeoutMs !== undefined) {
						timer = setTimeout(() => {
							if (!pending.delete(id)) return;
							// A status probe must not hold up a Delivery. The caller treats an
							// unanswered probe as "unknown" and falls back to the ledger and
							// lifecycle events.
							resolve({ type: "response", success: false, error: `No answer to ${String(command.type)} in time.` });
						}, timeoutMs);
						timer.unref?.();
					}
					pending.set(id, (record) => {
						if (timer) clearTimeout(timer);
						resolve(record);
					});
					send({ ...command, id });
				});
			};

			/**
			 * A child that delegates is not finished when its first turn ends: its
			 * nested Tasks deliver into its own session, which starts another turn,
			 * and only that turn carries the child's real answer. The gate watches
			 * the run lifecycle, Pi's control status and the nested ledger together;
			 * a timer alone would truncate a delivery that starts late.
			 */
			const ledgerFile = ledgerPath(request.sessionDir, request.task.id);
			nestedSettle = new NestedSettleGate(
				{
					liveNestedTasks: () =>
						(readLedger(ledgerFile)?.tasks ?? []).filter((nested) => nested.state === "running" || nested.state === "queued").length,
					closed: () => stopped || settled,
					generation: () => runGeneration,
					running: () => runActive,
					status: async () => {
						const state = await sendCommand({ type: "get_state" }, 1000);
						if (state.success === false || !state.data) return undefined;
						return {
							running: state.data.isStreaming === true,
							pending: typeof state.data.pendingMessageCount === "number" && state.data.pendingMessageCount > 0,
						};
					},
					settle: (aborted) => settle(aborted),
					emitActivity: (text) => emit({ kind: "activity", text }),
				},
				{
					graceMs: options.nestedGraceMs,
					holdIntervalMs: options.nestedHoldIntervalMs,
					holdLimitMs: options.nestedHoldLimitMs,
				},
			);

			const handleRecord = (record: RpcRecord) => {
				if (record.type === "response") {
					const id = typeof record.id === "string" ? record.id : undefined;
					const resolve = id ? pending.get(id) : undefined;
					if (id && resolve) {
						pending.delete(id);
						resolve(record);
					}
					return;
				}

				if (record.type === "extension_ui_request") {
					void handleDialog(record);
					return;
				}

				switch (record.type) {
					case "message_start": {
						const message = record.message as Record<string, unknown> | undefined;
						if (message?.role === "assistant") messageNumber++;
						return;
					}
					case "message_update": {
						const update = record.assistantMessageEvent as Record<string, unknown> | undefined;
						if (update?.type === "text_delta" && typeof update.delta === "string" && typeof update.contentIndex === "number") {
							emit({ kind: "assistantDelta", blockId: `${messageNumber}:${update.contentIndex}`, delta: update.delta });
						}
						// Cumulative usage for this response, so the Agent List can show live tokens.
						const usage = usageFromUpdate(record.usage);
						if (usage) emit({ kind: "usage", usage });
						return;
					}
					case "tool_execution_start": {
						const toolName = typeof record.toolName === "string" ? record.toolName : "tool";
						const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
						const text = formatToolCall(toolName, record.args);
						emit({ kind: "transcript", item: { kind: "tool", text, status: "running", toolCallId, toolName, toolArgs: record.args } });
						return;
					}
					case "tool_execution_update": {
						const id = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
						const result = rpcToolResult(record.partialResult, false);
						if (id && result) emit({ kind: "toolUpdate", toolCallId: id, result, partial: true });
						return;
					}
					case "tool_execution_end": {
						void refreshUsage();
						const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : undefined;
						if (toolCallId) emit({ kind: "toolEnd", toolCallId, status: record.isError === true ? "error" : "ok", result: rpcToolResult(record.result, record.isError === true, record.durationMs) });
						return;
					}
					case "message_end": {
						const message = record.message as Record<string, unknown> | undefined;
						const reported = usageFromUpdate(message?.usage);
						if (reported) emit({ kind: "usage", usage: reported });
						else void refreshUsage();
						if (message?.role !== "assistant" || !Array.isArray(message.content)) return;
						assistantError = assistantFailure(message);
						for (const [index, block] of message.content.entries()) {
							if (typeof block !== "object" || block === null) continue;
							const content = block as Record<string, unknown>;
							if (content.type === "text" && typeof content.text === "string" && content.text.trim()) {
								assistantText = content.text;
								emit({ kind: "assistantFinal", blockId: `${messageNumber}:${index}`, text: content.text });
							}
						}
						return;
					}
					case "agent_start": {
						runGeneration += 1;
						runActive = true;
						nestedSettle?.runStarted();
						return;
					}
					case "agent_end": {
						runActive = false;
						return;
					}
					case "agent_settled": {
						runActive = false;
						nestedSettle?.agentSettled(record.aborted === true);
						return;
					}
					case "extension_error": {
						const message = typeof record.error === "string" ? record.error : "extension error";
						emit({ kind: "transcript", item: { kind: "note", text: `Extension error: ${message}` } });
						return;
					}
				}
			};

			/**
			 * Tokens spent so far, so the Agent List can tick while the child works.
			 */
			const refreshUsage = async () => {
				const stats = await sendCommand({ type: "get_session_stats" });
				const usage = usageFromStats(stats.data);
				if (usage) emit({ kind: "usage", usage });
			};

			/**
			 * Emit the Delivery only while the child still agrees that the run it
			 * belongs to has ended and nothing else is queued. Returns false when a
			 * follow-up started in the meantime, so the gate keeps watching.
			 */
			const settle = async (aborted: boolean): Promise<boolean> => {
				if (settling || settled || stopped) return false;
				settling = true;
				const generation = runGeneration;
				try {
					const [text, stats, state] = await Promise.all([
						sendCommand({ type: "get_last_assistant_text" }),
						sendCommand({ type: "get_session_stats" }),
						sendCommand({ type: "get_state" }, 1000),
					]);
					// Give an agent_start that is already in the pipe one turn of the event
					// loop before committing. The status answer and the lifecycle record are
					// written by the same child, so this closes the window where a follow-up
					// began after the query was answered but before we read the query.
					await new Promise((resolve) => setTimeout(resolve, 0));
					const busy =
						state.data?.isStreaming === true ||
						(typeof state.data?.pendingMessageCount === "number" && state.data.pendingMessageCount > 0);
					if (!settled && !stopped && (busy || runActive || runGeneration !== generation)) {
						// A follow-up delivery is running or queued. Its own turn is the
						// answer; emitting this turn's text would truncate it.
						return false;
					}
					if (settled || stopped) return false;

					const reported = typeof stats.data?.sessionFile === "string" ? stats.data.sessionFile : undefined;
					reportSessionFile(reported);
					const answer = typeof text.data?.text === "string" ? text.data.text : assistantText;
					if (assistantError) {
						finish({ kind: "failed", error: assistantError, partial: answer });
						return true;
					}
					if (aborted && !answer.trim()) {
						finish({ kind: "failed", error: "The subagent run was aborted before it produced an answer." });
						return true;
					}
					finish({ kind: "settled", answer, usage: usageFromStats(stats.data) });
					return true;
				} finally {
					settling = false;
				}
			};

			const handleDialog = async (record: RpcRecord) => {
				const id = typeof record.id === "string" ? record.id : undefined;
				if (!id) return;
				const method = record.method;
				if (method !== "select" && method !== "confirm" && method !== "input" && method !== "editor") return;

				let response: DialogResponse = { cancelled: true };
				if (options.onDialog) {
					try {
						response = await options.onDialog(
							{
								id,
								method,
								title: typeof record.title === "string" ? record.title : undefined,
								message: typeof record.message === "string" ? record.message : undefined,
								options: Array.isArray(record.options) ? record.options.filter((value): value is string => typeof value === "string") : undefined,
								placeholder: typeof record.placeholder === "string" ? record.placeholder : undefined,
								prefill: typeof record.prefill === "string" ? record.prefill : undefined,
							},
							request.agent.name,
						);
					} catch (error) {
						emit({ kind: "transcript", item: { kind: "note", text: `Dialog failed: ${describe(error)}` } });
					}
				}
				send({ type: "extension_ui_response", id, ...response });
			};

			let proc: ChildProcess;
			try {
				const depth = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "0", 10);
				proc = spawnChild(invocation.command, args, {
					cwd: request.environment.cwd,
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						PI_SUBAGENT_CHILD: "1",
						PI_SUBAGENT_DEPTH: String((Number.isFinite(depth) ? depth : 0) + 1),
						// The child publishes its own Task list here, so the Parent can
						// draw nested rows without a second channel.
						PI_ATTACH_TASK_ID: request.task.id,
						PI_ATTACH_LEDGER: ledgerPath(request.sessionDir, request.task.id),
						[SESSION_GUARD_ENV]: "1",
						[SESSION_GUARD_FILES_ENV]: sessionGuardManifestChain(request.sessionDir),
						[SESSION_GUARD_PARENT_ENV]: request.parentSessionFile ?? "",
						[SESSION_GUARD_TASK_ENV]: request.task.id,
						[SESSION_GUARD_OWN_ENV]: preparedSessionFile ?? "",
					},
				});
			} catch (error) {
				finish({ kind: "failed", error: `Could not start the subagent: ${describe(error)}` });
				return { stop() {} };
			}
			child = proc;

			proc.stdout?.setEncoding("utf-8");
			proc.stdout?.on(
				"data",
				createLineSplitter((line) => {
					let record: RpcRecord;
					try {
						record = JSON.parse(line) as RpcRecord;
					} catch {
						return;
					}
					try {
						handleRecord(record);
					} catch (error) {
						emit({ kind: "transcript", item: { kind: "note", text: `Protocol error: ${describe(error)}` } });
					}
				}),
			);

			proc.stderr?.setEncoding("utf-8");
			proc.stderr?.on("data", (chunk: string) => {
				stderr = `${stderr}${chunk}`.slice(-4000);
			});

			proc.on("error", (error) => {
				// A spawn error may never produce an `exit`, so clean up here too.
				discardPreparedSession();
				finish({ kind: "failed", error: `Could not start the subagent: ${describe(error)}` });
			});

			proc.on("exit", (code, signal) => {
				for (const resolve of pending.values()) resolve({ type: "response", success: false, error: "child exited" });
				pending.clear();
				discardPreparedSession();
				if (settled || stopped) return;
				const detail = stderr.trim() ? `\n${stderr.trim()}` : "";
				finish({
					kind: "failed",
					error: `The subagent exited before finishing (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}).${detail}`,
				});
			});

			/** Record a session the child reports, ignoring the Parent's own file. */
			const reportSessionFile = (reported: string | undefined): void => {
				// A child's `/resume` can select the Parent or a sibling because both
				// files live in the same directory. Keep the prepared child file
				// instead of recording a history this Task does not own.
				const usable =
					reported &&
					!isParentSessionFile(reported, request.parentSessionFile) &&
					!sessionOwnershipIssue({
						source: reported,
						sessionDir: request.sessionFileDir ?? request.sessionDir,
						parentSessionFile: request.parentSessionFile,
						taskId: request.task.id,
					});
				const next = usable ? reported : childSessionFile;
				if (next && next !== childSessionFile) {
					childSessionFile = next;
					emit({ kind: "started", sessionFile: next });
				}
			};

			// Ask for the session file path once the child is up; it is not in the spawn result.
			void (async () => {
				await new Promise((resolve) => proc.once("spawn", resolve));
				const stats = await sendCommand({ type: "get_session_stats" });
				const reported = typeof stats.data?.sessionFile === "string" ? stats.data.sessionFile : undefined;
				reportSessionFile(reported);
				const response = await sendCommand({ type: "prompt", message: request.task.prompt });
				if (!response.success) finish({ kind: "failed", error: response.error ?? "The child rejected the prompt." });
				else if (response.data?.disposition === "handled") finish({ kind: "failed", error: "The child handled the prompt without starting an agent run." });
			})();

			return {
				async steer(message: string, mode: "steer" | "queue" = "steer") {
					if (stopped || settled) throw new Error("The Subagent has stopped.");
					const response = await sendCommand({ type: mode === "queue" ? "follow_up" : "steer", message });
					if (!response.success) throw new Error(response.error ?? "The Subagent rejected the message.");
				},
				stop() {
					if (stopped || settled) return;
					stopped = true;
					nestedSettle?.dispose();
					try {
						send({ type: "abort" });
					} catch {
						// The child may already be gone.
					}
					const grace = options.stopGraceMs ?? 3000;
					stopTimers.push(
						setTimeout(() => {
							if (proc.exitCode === null) proc.kill("SIGTERM");
						}, grace),
					);
					stopTimers.push(
						setTimeout(() => {
							if (proc.exitCode === null) proc.kill("SIGKILL");
							if (promptFile) fs.rmSync(promptFile, { force: true });
						}, grace + 2000),
					);
				},
			};
		},
	};
}

interface RpcRecord {
	type?: string;
	id?: string;
	success?: boolean;
	error?: string;
	data?: Record<string, unknown>;
	method?: string;
	title?: string;
	message?: unknown;
	options?: unknown[];
	placeholder?: string;
	prefill?: string;
	toolName?: string;
	toolCallId?: string;
	args?: unknown;
	isError?: boolean;
	aborted?: boolean;
	[key: string]: unknown;
}

/** Streaming usage is provider-reported per response: input/output plus total cost. */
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

function rpcToolResult(value: unknown, isError: boolean, duration: unknown = undefined) {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { content?: unknown; details?: unknown };
	return { content: Array.isArray(record.content) ? record.content : [], details: record.details, isError, durationMs: typeof duration === "number" ? duration : undefined };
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
