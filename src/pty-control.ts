import * as net from "node:net";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	CONTROL_SOCKET_ENV,
	CONTROL_TOKEN_ENV,
	PTY_PROTOCOL_VERSION,
	commandContent,
	createControlDecoder,
	encodeControlMessage,
	isPtyCommand,
	type ControlImage,
	type PtyCommand,
	type PtySessionEvent,
} from "./pty-protocol.ts";
import { controlResponse, requestNestedControl } from "./nested-control.ts";

/**
 * Child side of the PTY control channel.
 *
 * A PTY child is a real interactive `pi`: its stdin is a terminal, not an RPC
 * command stream. This extension is loaded into that child with
 * `--extension <this file>` and connects back to the parent launcher. Commands
 * arrive on the socket, are performed through the normal extension API
 * (`sendUserMessage`, `abort`, `shutdown`), and Pi's own events are mirrored
 * back so the parent can build the same transcript and Delivery it always has.
 *
 * The extension is deliberately inert when `PI_ATTACH_CONTROL` is absent, so
 * loading it by hand in an ordinary Pi session does nothing.
 */

export interface PtyControlOptions {
	socketPath: string;
	token: string;
	/** Injected in tests; defaults to `net.connect`. */
	connect?: (path: string) => net.Socket;
	/** Startup connection retries, before the first successful connection. */
	connectAttempts?: number;
	connectDelayMs?: number;
	/** Cap on queued bytes while the socket is still connecting. */
	maxQueuedBytes?: number;
}

export interface PtyControlBridge {
	/** Stop forwarding events and close the socket. Safe to call repeatedly. */
	close(reason?: string): void;
	readonly connected: boolean;
	readonly socketPath: string;
}

type EventHandler = (event: unknown, ctx: ExtensionContext) => void;

const FORWARDED_EVENTS = [
	"agent_start",
	"agent_end",
	"agent_settled",
	"message_start",
	"message_update",
	"message_end",
	"tool_execution_start",
	"tool_execution_update",
	"tool_execution_end",
	"queue_update",
	"session_info_changed",
	"ui_prompt_start",
	"ui_prompt_end",
] as const;

const MAX_QUEUED_BYTES = 8 * 1024 * 1024;

/**
 * A session event is a status update, not a copy of the session. Large images
 * and tool output are truncated before they enter the control socket, because
 * one oversized critical record would otherwise close the channel and fail a
 * Task that is still running fine. The limits leave room for the framing and
 * for several fields in one record under the 8 MiB queue cap.
 */
const MAX_FORWARDED_TEXT_CHARS = 1_500_000;
const MAX_FORWARDED_IMAGE_CHARS = 3_000_000;
const MAX_FORWARDED_CONTENT_CHARS = 5_000_000;

/**
 * Handshake, readiness and command replies are control frames: losing one
 * leaves the parent waiting forever or acting on a stale view. Session events
 * are also semantic state, so they are only droppable when a later event
 * supersedes them completely: incremental message/tool updates. In particular,
 * agent_end, agent_settled and tool_execution_end must never be shed; dropping
 * one leaves a Task wedged forever. Unknown event types fail closed.
 */
const DROPPABLE_EVENT_TYPES: ReadonlySet<PtySessionEvent["type"]> = new Set([
	"message_update",
	"tool_execution_update",
]);

function isCriticalFrame(message: Parameters<typeof encodeControlMessage>[0]): boolean {
	switch (message.type) {
		case "hello":
		case "ready":
		case "response":
		case "goodbye":
			return true;
		case "event":
			return !DROPPABLE_EVENT_TYPES.has(message.event.type);
		default:
			return false;
	}
}

interface QueuedFrame {
	frame: string;
	bytes: number;
	critical: boolean;
}

export function startPtyControl(api: ExtensionAPI, options: PtyControlOptions): PtyControlBridge {
	return new ControlBridge(api, options);
}

/** Pi loads the default export; with no environment this is a no-op. */
export default function ptyControlExtension(pi: ExtensionAPI): void {
	const socketPath = process.env[CONTROL_SOCKET_ENV];
	const token = process.env[CONTROL_TOKEN_ENV];
	if (!socketPath || !token) return;
	startPtyControl(pi, { socketPath, token });
}

class ControlBridge implements PtyControlBridge {
	readonly socketPath: string;
	private readonly api: ExtensionAPI;
	private readonly token: string;
	private readonly connect: (path: string) => net.Socket;
	private readonly connectAttempts: number;
	private readonly connectDelayMs: number;
	private readonly maxQueuedBytes: number;

	private socket: net.Socket | undefined;
	private isConnected = false;
	private disposed = false;
	private closing = false;
	private everConnected = false;
	private attempt = 0;
	private retryTimer: NodeJS.Timeout | undefined;
	private readonly unsubscribers: Array<() => void> = [];
	private readonly outbound: QueuedFrame[] = [];
	private outboundBytes = 0;
	private waitingForDrain = false;
	private context: ExtensionContext | undefined;
	private lastAssistantText: string | null = null;

	private readonly decoder = createControlDecoder(
		(message) => {
			if (isPtyCommand(message)) this.handleCommand(message);
		},
		{
			onError: (error) => {
				this.sendLog("warn", error.message);
			},
		},
	);

	constructor(api: ExtensionAPI, options: PtyControlOptions) {
		this.api = api;
		this.socketPath = options.socketPath;
		this.token = options.token;
		this.connect = options.connect ?? ((path) => net.connect(path));
		this.connectAttempts = options.connectAttempts ?? 20;
		this.connectDelayMs = options.connectDelayMs ?? 50;
		this.maxQueuedBytes = options.maxQueuedBytes ?? MAX_QUEUED_BYTES;
		this.register();
		this.open();
	}

	get connected(): boolean {
		return this.isConnected;
	}

	close(reason?: string): void {
		if (this.disposed) return;
		this.disposed = true;
		this.closing = true;
		if (this.retryTimer) clearTimeout(this.retryTimer);
		this.retryTimer = undefined;
		for (const unsubscribe of this.unsubscribers.splice(0)) {
			try {
				unsubscribe();
			} catch {
				// An extension unload may already have removed the handler.
			}
		}
		if (this.socket) {
			try {
				if (this.isConnected) this.socket.write(encodeControlMessage({ type: "goodbye", reason }));
				this.socket.end();
			} catch {
				// The parent may already be gone.
			}
			this.socket = undefined;
		}
		this.isConnected = false;
		this.waitingForDrain = false;
		this.outbound.length = 0;
		this.outboundBytes = 0;
		this.decoder.reset();
	}

	private register(): void {
		const on = this.api.on.bind(this.api) as (event: string, handler: EventHandler) => () => void;

		this.unsubscribers.push(
			on("session_start", (_event, ctx) => {
				this.context = ctx;
				// A replacement session (`/new`, `/reload`, `/resume`) gets a new
				// extension instance, but readiness is not a one-shot fact: the
				// parent needs the new session file and must not keep the old one.
				this.lastAssistantText = null;
				this.sendReady();
			}),
		);
		this.unsubscribers.push(
			on("session_shutdown", () => {
				if (this.closing) return;
				this.close("session shutdown");
			}),
		);

		for (const type of FORWARDED_EVENTS) {
			this.unsubscribers.push(
				on(type, (event, ctx) => {
					this.context = ctx;
					if (type === "message_end") this.captureAssistantText(event);
					const wire = toWireEvent(type, event);
					if (wire) this.send({ type: "event", event: wire });
				}),
			);
		}
	}

	private open(): void {
		if (this.disposed || this.closing) return;
		let socket: net.Socket;
		try {
			socket = this.connect(this.socketPath);
		} catch {
			this.scheduleRetry();
			return;
		}
		this.socket = socket;
		socket.setNoDelay?.(true);

		socket.on("connect", () => {
			if (this.socket !== socket || this.disposed) return;
			this.isConnected = true;
			this.everConnected = true;
			this.attempt = 0;
			this.waitingForDrain = false;
			// The hello is always the first record on a connection.
			this.enqueue(
				{
					frame: encodeControlMessage({
						type: "hello",
						version: PTY_PROTOCOL_VERSION,
						token: this.token,
						pid: process.pid,
						cwd: process.cwd(),
					}),
					critical: true,
				},
				true,
			);
			this.flush();
		});

		socket.on("data", (chunk: Buffer) => {
			if (this.socket !== socket || this.disposed) return;
			this.decoder.push(chunk);
		});

		socket.on("error", () => {
			// `close` follows; retry is handled there.
		});

		socket.on("close", () => {
			if (this.socket !== socket) return;
			this.isConnected = false;
			this.waitingForDrain = false;
			this.socket = undefined;
			this.decoder.reset();
			if (this.disposed || this.closing) return;
			// Only the initial handshake is retried. Once connected, a closed
			// channel means the parent is going away; reconnecting would duplicate
			// the event stream.
			if (!this.everConnected) this.scheduleRetry();
			else this.close("parent closed the control channel");
		});
	}

	private scheduleRetry(): void {
		if (this.disposed || this.closing || this.everConnected) return;
		if (this.attempt >= this.connectAttempts) return;
		this.attempt += 1;
		this.retryTimer = setTimeout(() => {
			this.retryTimer = undefined;
			this.open();
		}, this.connectDelayMs);
		this.retryTimer.unref?.();
	}

	private send(message: Parameters<typeof encodeControlMessage>[0]): void {
		if (this.disposed || this.closing) return;
		this.enqueue(
			{ frame: encodeControlMessage(message), critical: isCriticalFrame(message) },
			false,
		);
		this.flush();
	}

	/**
	 * Queue a frame without silently losing critical ones. Only incremental
	 * updates and logs are droppable; when even the critical frames cannot fit,
	 * the channel is closed with a reason instead of pretending the message was
	 * delivered. Shedding agent_end or agent_settled would wedge the Task.
	 */
	private enqueue(record: { frame: string; critical: boolean }, front: boolean): void {
		const queued: QueuedFrame = { ...record, bytes: Buffer.byteLength(record.frame, "utf8") };
		if (queued.bytes > this.maxQueuedBytes) {
			if (queued.critical) this.close("A critical control frame exceeded the outbound queue limit.");
			return;
		}

		if (front) this.outbound.unshift(queued);
		else this.outbound.push(queued);
		this.outboundBytes += queued.bytes;

		// Shed superseded incremental updates oldest-first, never the handshake,
		// a response or a lifecycle event.
		for (let index = 0; this.outboundBytes > this.maxQueuedBytes && index < this.outbound.length; ) {
			const candidate = this.outbound[index]!;
			if (candidate.critical) {
				index += 1;
				continue;
			}
			this.outbound.splice(index, 1);
			this.outboundBytes -= candidate.bytes;
		}

		if (this.outboundBytes > this.maxQueuedBytes) {
			// Every remaining frame is critical and the peer is not reading. Failing
			// loudly is safer than dropping a response the parent is waiting for.
			this.close("The control channel outbound queue filled with critical frames.");
		}
	}

	private flush(): void {
		const socket = this.socket;
		if (!socket || !this.isConnected || this.disposed || this.waitingForDrain) return;
		while (this.outbound.length > 0) {
			const queued = this.outbound.shift()!;
			this.outboundBytes -= queued.bytes;
			if (!socket.write(queued.frame)) {
				this.waitingForDrain = true;
				socket.once("drain", () => {
					this.waitingForDrain = false;
					this.flush();
				});
				return;
			}
		}
	}

	private sendReady(): void {
		const ctx = this.context;
		this.send({
			type: "ready",
			sessionFile: safeString(() => ctx?.sessionManager.getSessionFile()),
			sessionId: safeString(() => ctx?.sessionManager.getSessionId()),
			cwd: ctx?.cwd,
			mode: ctx?.mode,
			model: modelName(ctx),
		});
	}

	private sendLog(level: "info" | "warn" | "error", message: string): void {
		this.send({ type: "log", level, message });
	}

	private respond(command: PtyCommand, data?: Record<string, unknown>): void {
		this.send({ type: "response", id: command.id, success: true, ...(data ? { data } : {}) });
	}

	private reject(command: PtyCommand, error: string): void {
		this.send({ type: "response", id: command.id, success: false, error });
	}

	private handleCommand(command: PtyCommand): void {
		const ctx = this.context;
		if (command.type === "ping") {
			this.respond(command, { now: Date.now() });
			return;
		}
		if (command.type === "shutdown") {
			this.respond(command, {});
			if (ctx) {
				setImmediate(() => {
					try {
						ctx.shutdown();
					} catch {
						this.close("shutdown failed");
					}
				});
			} else {
				this.close("shutdown");
			}
			return;
		}
		if (!ctx) {
			this.reject(command, "The child session has not started yet.");
			return;
		}

		try {
			switch (command.type) {
				case "prompt":
					this.prompt(command, ctx);
					return;
				case "steer":
					this.deliver(command, ctx, "steer", command.message, command.images);
					return;
				case "follow_up":
					this.deliver(command, ctx, "followUp", command.message, command.images);
					return;
				case "abort":
					ctx.abort();
					this.respond(command, {});
					return;
				case "get_session_stats":
					this.respond(command, sessionStats(ctx));
					return;
				case "get_last_assistant_text":
					this.respond(command, { text: this.lastAssistantText ?? lastAssistantText(ctx.sessionManager.getEntries()) });
					return;
				case "get_state":
					// The Parent's settle gate asks before emitting a Delivery: a nested
					// follow-up may already be streaming or queued even when the ledger
					// has no live Task yet.
					this.respond(command, { isStreaming: !ctx.isIdle(), hasPendingMessages: ctx.hasPendingMessages?.() === true });
					return;
				case "nested_attach":
					void this.nested(command, { action: "attach", taskId: command.taskId });
					return;
				case "nested_detach":
					void this.nested(command, { action: "detach" });
					return;
				case "nested_stop":
					void this.nested(command, { action: "stop", taskId: command.taskId });
					return;
				case "nested_resume":
					void this.nested(command, { action: "resume", taskId: command.taskId, message: command.message });
					return;
				case "embedded_list":
					void this.nested(command, { action: "embedded-list", visible: command.visible });
					return;
			}
		} catch (error) {
			this.reject(command, error instanceof Error ? error.message : String(error));
		}
	}

	/** Route a nested request to this child's own pi-attach UI and answer the Parent. */
	private async nested(
		command: Extract<PtyCommand, { type: "nested_attach" | "nested_detach" | "nested_stop" | "nested_resume" | "embedded_list" }>,
		request: { action: "attach" | "detach" | "stop" | "resume" | "embedded-list"; taskId?: string; message?: string; visible?: boolean },
	): Promise<void> {
		try {
			const result = await requestNestedControl(this.api, request);
			const response = controlResponse(result);
			if (response.success) this.respond(command, response.data);
			else this.reject(command, response.error ?? "Nested control failed.");
		} catch (error) {
			this.reject(command, error instanceof Error ? error.message : String(error));
		}
	}

	private prompt(command: Extract<PtyCommand, { type: "prompt" }>, ctx: ExtensionContext): void {
		const streaming = !ctx.isIdle();
		if (streaming && !command.streamingBehavior) {
			this.reject(command, "The child is already running; streamingBehavior is required.");
			return;
		}
		this.api.sendUserMessage(commandContent(command.message, command.images), {
			...(streaming ? { deliverAs: command.streamingBehavior! } : {}),
			expandPromptTemplates: true,
		});
		this.respond(command, { disposition: streaming ? "queued" : "started" });
	}

	private deliver(
		command: Extract<PtyCommand, { type: "steer" | "follow_up" }>,
		ctx: ExtensionContext,
		deliverAs: "steer" | "followUp",
		message: string,
		images?: ControlImage[],
	): void {
		const idle = ctx.isIdle();
		this.api.sendUserMessage(commandContent(message, images), { deliverAs, expandPromptTemplates: true });
		this.respond(command, { disposition: idle ? "started" : "queued" });
	}

	private captureAssistantText(event: unknown): void {
		const message = (event as { message?: unknown } | null)?.message;
		if (typeof message !== "object" || message === null) return;
		const record = message as Record<string, unknown>;
		if (record.role !== "assistant") return;
		const text = messageText(record);
		if (text.trim()) this.lastAssistantText = text;
	}
}

/** Map a Pi event to the smaller record the parent actually reads. */
export function toWireEvent(type: string, event: unknown): PtySessionEvent | undefined {
	const record = typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
	switch (type) {
		case "agent_start":
			return { type: "agent_start" };
		case "agent_end":
			// `messages` repeats everything the run produced, including images.
			// The parent only needs the transition; message records carry the text.
			return { type: "agent_end", willRetry: record.willRetry === true };
		case "agent_settled":
			return { type: "agent_settled", aborted: record.aborted === true };
		case "message_start":
			return { type: "message_start", message: { role: messageRole(record.message) } };
		case "message_update":
			return {
				type: "message_update",
				// Never forward `partial`: it is the cumulative assistant message and
				// repeats every prior delta (and image) on every update.
				assistantMessageEvent: compactAssistantEvent(record.assistantMessageEvent),
				usage: record.usage,
			};
		case "message_end":
			return { type: "message_end", message: compactMessage(record.message) };
		case "tool_execution_start":
			return {
				type: "tool_execution_start",
				toolCallId: stringField(record.toolCallId),
				toolName: stringField(record.toolName),
				args: compactJson(record.args),
			};
		case "tool_execution_update": {
			const budget = { chars: MAX_FORWARDED_CONTENT_CHARS };
			return {
				type: "tool_execution_update",
				toolCallId: stringField(record.toolCallId),
				toolName: stringField(record.toolName),
				args: compactJson(record.args, 0, budget),
				partialResult: compactJson(record.partialResult, 0, budget),
			};
		}
		case "tool_execution_end":
			return {
				type: "tool_execution_end",
				toolCallId: stringField(record.toolCallId),
				toolName: stringField(record.toolName),
				result: compactJson(record.result),
				isError: record.isError === true,
				durationMs: typeof record.durationMs === "number" ? record.durationMs : undefined,
			};
		case "queue_update":
			// Queued text is already visible in the parent's own editor; only the
			// existence of a queue matters, and it may contain images.
			return { type: "queue_update" };
		case "session_info_changed":
			return { type: "session_info_changed", name: limitText(stringField(record.name) ?? "") };
		case "ui_prompt_start":
			return {
				type: "ui_prompt_start",
				kind: stringField(record.kind),
				title: limitText(stringField(record.title) ?? ""),
			};
		case "ui_prompt_end":
			return { type: "ui_prompt_end" };
		default:
			return undefined;
	}
}

function messageRole(message: unknown): string | undefined {
	if (typeof message !== "object" || message === null) return undefined;
	return stringField((message as Record<string, unknown>).role);
}

/**
 * The parent reads assistant text, usage and the stop reason from `message_end`.
 * Thinking signatures, tool calls and images are not used there and can be very
 * large, so they do not cross the control channel.
 */
function compactMessage(value: unknown): unknown {
	if (typeof value !== "object" || value === null) return value;
	const record = value as Record<string, unknown>;
	const role = stringField(record.role);
	if (role !== "assistant") return { role };

	const message: Record<string, unknown> = { role };
	if (typeof record.stopReason === "string") message.stopReason = record.stopReason;
	if (typeof record.errorMessage === "string") message.errorMessage = limitText(record.errorMessage);
	if (record.usage !== undefined) message.usage = record.usage;
	if (Array.isArray(record.content)) message.content = compactContent(record.content);
	return message;
}

/**
 * Shrink a message's content blocks without changing their positions: the
 * launcher correlates a final text block with its streamed deltas by content
 * index, so dropping a thinking or image block would shift every later block.
 */
function compactContent(content: unknown[]): unknown[] {
	let remaining = MAX_FORWARDED_CONTENT_CHARS;
	return content.map((block) => {
		if (typeof block !== "object" || block === null) return block;
		const record = block as Record<string, unknown>;
		if (record.type === "text" && typeof record.text === "string") {
			const text = takeText(record.text, remaining);
			remaining -= text.length;
			return { type: "text", text };
		}
		if (record.type === "image") {
			// Keep the slot and the type so indices stay stable, but no base64.
			return { type: "image", mimeType: stringField(record.mimeType) ?? "image", omitted: true };
		}
		if (record.type === "thinking") return { type: "thinking" };
		if (record.type === "toolCall") {
			return { type: "toolCall", id: stringField(record.id), name: stringField(record.name) };
		}
		return block;
	});
}

/** Only the fields the launcher reads, with no cumulative `partial` snapshot. */
function compactAssistantEvent(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const record = value as Record<string, unknown>;
	const type = stringField(record.type);
	if (!type) return undefined;
	const event: Record<string, unknown> = { type };
	if (typeof record.contentIndex === "number") event.contentIndex = record.contentIndex;
	if (typeof record.delta === "string") event.delta = limitText(record.delta);
	// `text_end` carries the authoritative block, but the parent already has the
	// streamed deltas and `message_end`; a small capped copy is still useful.
	if (typeof record.content === "string") event.content = limitText(record.content);
	if (typeof record.reason === "string") event.reason = record.reason;
	if (typeof record.error === "string") event.error = limitText(record.error);
	return event;
}

/**
 * Bound images and long strings in tool arguments, results and details. Images
 * that fit the per-record budget are kept, because a tool card may render them;
 * anything larger becomes a short text marker.
 */
function compactJson(value: unknown, depth = 0, budget: { chars: number } = { chars: MAX_FORWARDED_CONTENT_CHARS }): unknown {
	if (typeof value === "string") {
		const text = takeText(value, budget.chars);
		budget.chars -= text.length;
		return text;
	}
	if (typeof value !== "object" || value === null) return value;
	if (depth >= 8) return "[nested value omitted]";
	if (Array.isArray(value)) return value.map((entry) => compactJson(entry, depth + 1, budget));

	const record = value as Record<string, unknown>;
	if (record.type === "image" && typeof record.data === "string") {
		const data = record.data;
		const mimeType = stringField(record.mimeType) ?? "image";
		if (data.length <= MAX_FORWARDED_IMAGE_CHARS && data.length <= budget.chars) {
			budget.chars -= data.length;
			return record;
		}
		return { type: "text", text: `[image omitted: ${mimeType}, ${formatSize(data.length)}]` };
	}

	const result: Record<string, unknown> = {};
	for (const [key, entry] of Object.entries(record)) result[key] = compactJson(entry, depth + 1, budget);
	return result;
}

function takeText(text: string, remaining: number): string {
	const limit = Math.max(0, Math.min(MAX_FORWARDED_TEXT_CHARS, remaining));
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}\n… [truncated ${text.length - limit} characters]`;
}

function limitText(text: string): string {
	return takeText(text, MAX_FORWARDED_TEXT_CHARS);
}

function formatSize(chars: number): string {
	const bytes = Math.ceil(chars * 0.75);
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * The same shape RPC's `get_session_stats` returns, computed from the public
 * session entries so the launcher can use one usage model for both transports.
 */
export function sessionStats(ctx: ExtensionContext): Record<string, unknown> {
	const entries = ctx.sessionManager.getEntries();
	const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	let cost = 0;
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	let totalMessages = 0;

	const add = (usage: unknown): void => {
		const record = typeof usage === "object" && usage !== null ? (usage as Record<string, unknown>) : undefined;
		if (!record) return;
		tokens.input += numberField(record.input);
		tokens.output += numberField(record.output);
		tokens.cacheRead += numberField(record.cacheRead);
		tokens.cacheWrite += numberField(record.cacheWrite);
		tokens.total += numberField(record.totalTokens);
		const costRecord = typeof record.cost === "object" && record.cost !== null ? (record.cost as Record<string, unknown>) : undefined;
		if (costRecord) cost += numberField(costRecord.total);
		else cost += numberField(record.cost);
	};

	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as unknown as Record<string, unknown>;
		if (record.type === "message") {
			totalMessages += 1;
			const message = typeof record.message === "object" && record.message !== null ? (record.message as Record<string, unknown>) : undefined;
			if (!message) continue;
			const role = message.role;
			if (role === "user") userMessages += 1;
			if (role === "toolResult") toolResults += 1;
			if (role === "assistant") {
				assistantMessages += 1;
				add(message.usage);
				if (Array.isArray(message.content)) {
					for (const block of message.content) {
						if (typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "toolCall") toolCalls += 1;
					}
				}
			}
		} else if (record.type === "usage" || record.type === "compaction" || record.type === "branch_summary") {
			if (typeof record.usage !== "undefined") add(record.usage);
		}
	}

	const context = safeContextUsage(ctx);
	const data: Record<string, unknown> = {
		sessionFile: safeString(() => ctx.sessionManager.getSessionFile()),
		sessionId: safeString(() => ctx.sessionManager.getSessionId()),
		userMessages,
		assistantMessages,
		toolCalls,
		toolResults,
		totalMessages,
		tokens,
		cost,
	};
	if (context) data.contextUsage = context;
	return data;
}

/** Last assistant message with text, matching RPC's `get_last_assistant_text`. */
export function lastAssistantText(entries: readonly unknown[]): string | null {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (typeof entry !== "object" || entry === null) continue;
		const record = entry as Record<string, unknown>;
		if (record.type !== "message") continue;
		const message = typeof record.message === "object" && record.message !== null ? (record.message as Record<string, unknown>) : undefined;
		if (!message || message.role !== "assistant") continue;
		const text = messageText(message);
		if (text.trim()) return text;
	}
	return null;
}

function messageText(message: Record<string, unknown>): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "text") {
			const text = (block as Record<string, unknown>).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("");
}

function modelName(ctx: ExtensionContext | undefined): string | undefined {
	const model = ctx?.model as { provider?: unknown; id?: unknown } | undefined;
	if (!model) return undefined;
	const provider = typeof model.provider === "string" ? model.provider : undefined;
	const id = typeof model.id === "string" ? model.id : undefined;
	if (provider && id) return `${provider}/${id}`;
	return id ?? provider;
}

function safeContextUsage(ctx: ExtensionContext): Record<string, unknown> | undefined {
	try {
		const usage = ctx.getContextUsage();
		if (!usage) return undefined;
		return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
	} catch {
		return undefined;
	}
}

function safeString(read: () => string | undefined): string | undefined {
	try {
		return read() ?? undefined;
	} catch {
		return undefined;
	}
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberField(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
