import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { formatToolCall } from "./render.ts";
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

export function childArgs(request: LaunchRequest, options: { promptFile: string; parentModel?: string }): string[] {
	const agent = request.agent;
	const resumed = Boolean(request.resumeSessionFile);
	const args = ["--mode", "rpc", "--name", `${agent.name}: ${request.task.name || request.task.title}`];
	if (request.resumeSessionFile) args.push("--session", request.resumeSessionFile);
	else args.push("--session-dir", request.sessionDir);

	// A resumed session already carries its system prompt; appending it again would duplicate it.
	if (!resumed) args.push("--append-system-prompt", options.promptFile);
	const model = request.model ?? agent.model ?? options.parentModel;
	if (model) args.push("--model", model);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	if (agent.extensions === "none") args.push("--no-extensions");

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
			const stopTimers: NodeJS.Timeout[] = [];
			let assistantText = "";
			let assistantError: string | undefined;
			let messageNumber = 0;

			const emit = (event: ChildEvent) => {
				if (stopped) return;
				request.emit(event);
			};

			const finish = (event: ChildEvent) => {
				if (settled || stopped) return;
				settled = true;
				for (const timer of stopTimers) clearTimeout(timer);
				request.emit(event);
				child?.stdin?.end();
				if (promptFile) fs.rmSync(promptFile, { force: true });
			};

			try {
				fs.mkdirSync(request.sessionDir, { recursive: true });
				promptFile = path.join(request.sessionDir, `prompt-${request.task.id}.md`);
				fs.writeFileSync(promptFile, request.agent.systemPrompt, { encoding: "utf-8", mode: 0o600 });
			} catch (error) {
				finish({ kind: "failed", error: `Could not prepare the subagent: ${describe(error)}` });
				return { stop() {} };
			}

			const invocation = options.invocation ?? piInvocation();
			const args = [
				...invocation.args,
				...childArgs(request, { promptFile, parentModel: options.parentModel }),
				...(options.extraArgs ?? []),
			];
			const pending = new Map<string, (response: RpcRecord) => void>();
			let stderr = "";
			let requestId = 0;

			const send = (command: Record<string, unknown>) => {
				child?.stdin?.write(`${JSON.stringify(command)}\n`);
			};

			const sendCommand = (command: Record<string, unknown>): Promise<RpcRecord> => {
				const id = `cmd-${++requestId}`;
				return new Promise((resolve) => {
					pending.set(id, resolve);
					send({ ...command, id });
				});
			};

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
						if (message.stopReason === "error") assistantError = typeof message.errorMessage === "string" ? message.errorMessage : "The model returned an error.";
						else assistantError = undefined;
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
					case "agent_settled": {
						void settle(record.aborted === true);
						return;
					}
					case "extension_error": {
						const message = typeof record.error === "string" ? record.error : "extension error";
						emit({ kind: "transcript", item: { kind: "note", text: `Extension error: ${message}` } });
						return;
					}
				}
			};

			/** Tokens spent so far, so the Agent List can tick while the child works. */
			const refreshUsage = async () => {
				const stats = await sendCommand({ type: "get_session_stats" });
				const usage = usageFromStats(stats.data);
				if (usage) emit({ kind: "usage", usage });
			};

			const settle = async (aborted: boolean) => {
				const [text, stats] = await Promise.all([
					sendCommand({ type: "get_last_assistant_text" }),
					sendCommand({ type: "get_session_stats" }),
				]);
				const answer = typeof text.data?.text === "string" ? text.data.text : assistantText;
				if (assistantError) {
					finish({ kind: "failed", error: assistantError, partial: answer });
					return;
				}
				if (aborted && !answer.trim()) {
					finish({ kind: "failed", error: "The subagent run was aborted before it produced an answer." });
					return;
				}
				finish({ kind: "settled", answer, usage: usageFromStats(stats.data) });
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
				proc = spawnChild(invocation.command, args, { cwd: request.cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PI_SUBAGENT_CHILD: "1" } });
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
				finish({ kind: "failed", error: `Could not start the subagent: ${describe(error)}` });
			});

			proc.on("exit", (code, signal) => {
				for (const resolve of pending.values()) resolve({ type: "response", success: false, error: "child exited" });
				pending.clear();
				if (settled || stopped) return;
				const detail = stderr.trim() ? `\n${stderr.trim()}` : "";
				finish({
					kind: "failed",
					error: `The subagent exited before finishing (${signal ? `signal ${signal}` : `code ${code ?? "unknown"}`}).${detail}`,
				});
			});

			// Ask for the session file path once the child is up; it is not in the spawn result.
			void (async () => {
				await new Promise((resolve) => proc.once("spawn", resolve));
				const stats = await sendCommand({ type: "get_session_stats" });
				const sessionFile = typeof stats.data?.sessionFile === "string" ? stats.data.sessionFile : undefined;
				emit({ kind: "started", sessionFile });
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

function rpcToolResult(value: unknown, isError: boolean, duration: unknown = undefined) {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as { content?: unknown; details?: unknown };
	return { content: Array.isArray(record.content) ? record.content : [], details: record.details, isError, durationMs: typeof duration === "number" ? duration : undefined };
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
