import { StringDecoder } from "node:string_decoder";

/**
 * The control channel that sits beside a PTY child.
 *
 * A real interactive `pi` owns its terminal, so it cannot also speak RPC on
 * stdin/stdout. The child therefore loads a small extension (`pty-control.ts`)
 * that connects back to the parent over a local socket. This module is the one
 * definition of what travels over that socket; both sides import it, so the
 * launcher and the extension can never drift apart.
 *
 * Framing is strict JSONL, like Pi's RPC protocol: only LF ends a record, and a
 * single CR before it is stripped. JSON strings may legally contain U+2028 and
 * U+2029, so those must not be treated as record boundaries.
 */

export const PTY_PROTOCOL_VERSION = 1;

/** Socket path (POSIX) or named-pipe path (Windows) the child connects to. */
export const CONTROL_SOCKET_ENV = "PI_ATTACH_CONTROL";
/** Shared secret in the child's environment; the hello must repeat it. */
export const CONTROL_TOKEN_ENV = "PI_ATTACH_CONTROL_TOKEN";

/** A tool result can be large; this is a safety valve, not a normal limit. */
export const MAX_CONTROL_MESSAGE_BYTES = 16 * 1024 * 1024;

export interface ControlImage {
	type: "image";
	data: string;
	mimeType: string;
}

export type ControlContent = string | Array<{ type: "text"; text: string } | ControlImage>;

/** First record on every connection. Rejected unless version and token match. */
export interface ControlHello {
	type: "hello";
	version: number;
	token: string;
	pid: number;
	cwd?: string;
}

/** Sent once the child's Pi session exists, so the parent knows it can prompt. */
export interface ControlReady {
	type: "ready";
	sessionFile?: string;
	sessionId?: string;
	cwd?: string;
	mode?: string;
	model?: string;
}

export interface PromptCommand {
	type: "prompt";
	id: string;
	message: string;
	images?: ControlImage[];
	/**
	 * Required while the child is streaming, matching Pi's RPC prompt command.
	 * A fresh Task prompts an idle child, so this is normally absent.
	 */
	streamingBehavior?: "steer" | "followUp";
}

export interface SteerCommand {
	type: "steer";
	id: string;
	message: string;
	images?: ControlImage[];
}

export interface FollowUpCommand {
	type: "follow_up";
	id: string;
	message: string;
	images?: ControlImage[];
}

export interface AbortCommand {
	type: "abort";
	id: string;
}

export interface GetSessionStatsCommand {
	type: "get_session_stats";
	id: string;
}

export interface GetLastAssistantTextCommand {
	type: "get_last_assistant_text";
	id: string;
}

/**
 * A child's live run state. The Parent's settlement logic needs the same two
 * facts Pi's RPC `get_state` exposes: whether a run is streaming and whether a
 * delivery is queued behind it. Without this, a launcher can only guess from
 * timers and would truncate a late nested delivery.
 */
export interface GetStateCommand {
	type: "get_state";
	id: string;
}

export interface ShutdownCommand {
	type: "shutdown";
	id: string;
}

export interface PingCommand {
	type: "ping";
	id: string;
}

/**
 * Nested control is routed through the child that owns the nested Task. The
 * Parent never has the nested PTY, so it asks the child's own pi-attach UI to
 * open, close or stop one of the child's Tasks. These commands are only valid
 * on a live PTY child; the child replies after its UI has acted.
 */
export interface NestedAttachCommand {
	type: "nested_attach";
	id: string;
	taskId: string;
}

export interface NestedDetachCommand {
	type: "nested_detach";
	id: string;
}

export interface NestedStopCommand {
	type: "nested_stop";
	id: string;
	taskId: string;
}

/**
 * Continue a finished nested Task in its own session. Only the child that owns
 * the nested registry and session file may launch it, so the Parent sends the
 * fresh instruction here and reports the child's answer. A live nested Task is
 * refused by the child rather than given a second writer.
 */
export interface NestedResumeCommand {
	type: "nested_resume";
	id: string;
	taskId: string;
	message: string;
}

/**
 * A composed child must not draw its own Agent List under its Parent's list.
 * The Parent hides it only while the composite view owns the child's screen;
 * the full-screen handoff and the child's own direct use keep it visible.
 */
export interface EmbeddedListCommand {
	type: "embedded_list";
	id: string;
	visible: boolean;
}

export type PtyCommand =
	| PromptCommand
	| SteerCommand
	| FollowUpCommand
	| AbortCommand
	| GetSessionStatsCommand
	| GetLastAssistantTextCommand
	| GetStateCommand
	| ShutdownCommand
	| PingCommand
	| NestedAttachCommand
	| NestedDetachCommand
	| NestedStopCommand
	| NestedResumeCommand
	| EmbeddedListCommand;

/** A command before the transport assigns its request id. */
export type PtyCommandInput = PtyCommand extends infer Command
	? Command extends PtyCommand
		? Omit<Command, "id">
		: never
	: never;

export type PtyCommandType = PtyCommand["type"];

export interface ControlResponse {
	type: "response";
	id: string;
	success: boolean;
	data?: Record<string, unknown>;
	error?: string;
}

export interface ControlLog {
	type: "log";
	level: "info" | "warn" | "error";
	message: string;
}

export interface ControlGoodbye {
	type: "goodbye";
	reason?: string;
}

/**
 * The subset of Pi's session events a parent needs to build a transcript,
 * usage counters and a Delivery. Payloads stay opaque here: Pi owns them, and
 * the launcher reads only the fields it understands.
 */
export type PtySessionEvent =
	| { type: "agent_start" }
	// `agent_end.messages` is deliberately not carried: it can repeat the whole
	// run (including base64 images) and the parent only needs to know the run
	// ended, which `agent_settled` and the message records already establish.
	| { type: "agent_end"; willRetry?: boolean }
	| { type: "agent_settled"; aborted: boolean }
	| { type: "message_start"; message?: unknown }
	| { type: "message_update"; assistantMessageEvent?: unknown; usage?: unknown }
	| { type: "message_end"; message?: unknown }
	| { type: "tool_execution_start"; toolCallId?: string; toolName?: string; args?: unknown }
	| { type: "tool_execution_update"; toolCallId?: string; toolName?: string; args?: unknown; partialResult?: unknown }
	| { type: "tool_execution_end"; toolCallId?: string; toolName?: string; result?: unknown; isError?: boolean; durationMs?: number }
	| { type: "queue_update"; steering?: unknown; followUp?: unknown }
	| { type: "session_info_changed"; name?: string }
	// A child TUI dialog (a guardrail prompt, a picker) is waiting for a human.
	// The parent cannot answer it remotely, but it must show why the child is
	// blocked and that attaching is the way to continue.
	| { type: "ui_prompt_start"; kind?: string; title?: string }
	| { type: "ui_prompt_end" };

export interface ControlEvent {
	type: "event";
	event: PtySessionEvent;
}

export type ChildToParentMessage =
	| ControlHello
	| ControlReady
	| ControlResponse
	| ControlLog
	| ControlEvent
	| ControlGoodbye;

export type ParentToChildMessage = PtyCommand;

const COMMAND_TYPES = new Set<PtyCommandType>([
	"prompt",
	"steer",
	"follow_up",
	"abort",
	"get_session_stats",
	"get_last_assistant_text",
	"get_state",
	"shutdown",
	"ping",
	"nested_attach",
	"nested_detach",
	"nested_stop",
	"nested_resume",
	"embedded_list",
]);

const CHILD_MESSAGE_TYPES = new Set<string>(["hello", "ready", "response", "log", "event", "goodbye"]);

export function isPtyCommand(value: unknown): value is PtyCommand {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.type === "string" && COMMAND_TYPES.has(record.type as PtyCommandType) && typeof record.id === "string";
}

export function isChildToParentMessage(value: unknown): value is ChildToParentMessage {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return typeof record.type === "string" && CHILD_MESSAGE_TYPES.has(record.type);
}

/** One JSON object plus LF. The only bytes a control socket ever carries. */
export function encodeControlMessage(message: ParentToChildMessage | ChildToParentMessage): string {
	return `${JSON.stringify(message)}\n`;
}

export interface ControlDecoderOptions {
	/** Called for a malformed or oversized frame. Decoding continues afterwards. */
	onError?(error: Error): void;
	maxBytes?: number;
}

export interface ControlDecoder {
	/** Feed a socket chunk, or a string in tests. */
	push(chunk: string | Uint8Array): void;
	/** Discard a partial frame, for example when a connection is replaced. */
	reset(): void;
}

/**
 * Incremental JSONL decoder. It accepts arbitrarily split UTF-8 sequences,
 * strips CRLF, skips blank lines and never splits on Unicode separators.
 */
export function createControlDecoder(
	onMessage: (message: ChildToParentMessage | ParentToChildMessage) => void,
	options: ControlDecoderOptions = {},
): ControlDecoder {
	const maxBytes = options.maxBytes ?? MAX_CONTROL_MESSAGE_BYTES;
	const utf8 = new StringDecoder("utf8");
	let buffer = "";

	const fail = (message: string): void => {
		options.onError?.(new Error(message));
	};

	const parse = (line: string): void => {
		// Check the complete record before parsing it. Otherwise a single line
		// larger than the cap could be handed to JSON.parse first and only be
		// rejected afterwards, which is exactly the allocation the cap exists to
		// avoid.
		const bytes = Buffer.byteLength(line, "utf8");
		if (bytes > maxBytes) {
			fail(`Control record exceeded ${maxBytes} bytes`);
			return;
		}
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch (error) {
			fail(`Malformed control record: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		if (!isChildToParentMessage(value) && !isPtyCommand(value)) {
			fail(`Unknown control record type: ${JSON.stringify((value as { type?: unknown } | null)?.type ?? null)}`);
			return;
		}
		onMessage(value);
	};

	return {
		push(chunk: string | Uint8Array): void {
			buffer += typeof chunk === "string" ? chunk : utf8.write(chunk);
			for (;;) {
				const index = buffer.indexOf("\n");
				if (index === -1) break;
				let line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line.trim()) parse(line);
			}
			if (Buffer.byteLength(buffer, "utf8") > maxBytes) {
				fail(`Control record exceeded ${maxBytes} bytes`);
				buffer = "";
			}
		},
		reset(): void {
			buffer = "";
			utf8.end();
		},
	};
}

/** Build the content Pi's `sendUserMessage()` expects. */
export function commandContent(message: string, images?: ControlImage[]): ControlContent {
	if (!images || images.length === 0) return message;
	return [{ type: "text", text: message }, ...images];
}
