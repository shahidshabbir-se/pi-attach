import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ControlResponse } from "./pty-protocol.ts";

/**
 * In-process routing from the child's control extension to the child's own
 * pi-attach instance.
 *
 * A composed child already has a Parent that draws the whole Agent List. The
 * child does not get a second socket for nested control: both extensions live
 * in the same Pi process, so they meet on Pi's extension event bus. The socket
 * remains the only cross-process channel, and this module never decides
 * anything itself; it forwards a validated request to the child's UI.
 */

export const NESTED_CONTROL_REQUEST = "pi-attach:nested-control";
const NESTED_CONTROL_REPLY = "pi-attach:nested-control-reply:";

export type NestedControlAction = "attach" | "detach" | "stop" | "resume" | "embedded-list";

export interface NestedControlRequest {
	id: string;
	action: NestedControlAction;
	/** The nested Task to open, stop or resume. */
	taskId?: string;
	/** For `resume`: the fresh instruction for the nested Task. */
	message?: string;
	/** For `embedded-list`: whether the child's own Agent List should be drawn. */
	visible?: boolean;
}

export interface NestedControlResult {
	ok: boolean;
	error?: string;
	/** For `resume`: the Task and session the owner continued. */
	data?: Record<string, unknown>;
}

export interface NestedControlHost {
	/** Open a live nested Task inside this child, without taking its Parent's list focus. */
	attach(taskId: string): Promise<NestedControlResult>;
	/** Close the nested view this child opened, leaving the nested Task running. */
	detach(): Promise<NestedControlResult>;
	/** Stop one of this child's own Tasks. */
	stop(taskId: string): Promise<NestedControlResult>;
	/** Continue one of this child's own finished Tasks in its existing session. */
	resume(taskId: string, message: string): Promise<NestedControlResult>;
	/** Draw or hide this child's own Agent List while a Parent composes it. */
	setEmbeddedListVisible(visible: boolean): void;
}

let requestSequence = 0;

function eventBus(api: ExtensionAPI): ExtensionAPI["events"] | undefined {
	return api.events as ExtensionAPI["events"] | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function parseNestedControlRequest(value: unknown): NestedControlRequest | undefined {
	if (!isRecord(value) || typeof value.id !== "string" || typeof value.action !== "string") return undefined;
	if (!["attach", "detach", "stop", "resume", "embedded-list"].includes(value.action)) return undefined;
	if (value.taskId !== undefined && typeof value.taskId !== "string") return undefined;
	if (value.message !== undefined && typeof value.message !== "string") return undefined;
	if (value.visible !== undefined && typeof value.visible !== "boolean") return undefined;
	return {
		id: value.id,
		action: value.action as NestedControlAction,
		...(typeof value.taskId === "string" ? { taskId: value.taskId } : {}),
		...(typeof value.message === "string" ? { message: value.message } : {}),
		...(typeof value.visible === "boolean" ? { visible: value.visible } : {}),
	};
}

/** Child side: answer a parent command that arrived over the PTY control socket. */
export function serveNestedControl(api: ExtensionAPI, host: NestedControlHost): () => void {
	const events = eventBus(api);
	if (!events) return () => {};
	return events.on(NESTED_CONTROL_REQUEST, (value) => {
		const request = parseNestedControlRequest(value);
		if (!request) return;
		void (async () => {
			let result: NestedControlResult;
			try {
				if (request.action === "attach") {
					result = request.taskId ? await host.attach(request.taskId) : { ok: false, error: "No nested Task was named." };
				} else if (request.action === "detach") {
					result = await host.detach();
				} else if (request.action === "stop") {
					result = request.taskId ? await host.stop(request.taskId) : { ok: false, error: "No nested Task was named." };
				} else if (request.action === "resume") {
					result = request.taskId
						? await host.resume(request.taskId, request.message ?? "")
						: { ok: false, error: "No nested Task was named." };
				} else {
					host.setEmbeddedListVisible(request.visible === true);
					result = { ok: true };
				}
			} catch (error) {
				result = { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
			api.events.emit(`${NESTED_CONTROL_REPLY}${request.id}`, result);
		})();
	});
}

/** Control-extension side: issue one request and wait for the child's UI to answer. */
export function requestNestedControl(
	api: ExtensionAPI,
	request: { action: NestedControlAction; taskId?: string; message?: string; visible?: boolean },
	options: { timeoutMs?: number } = {},
): Promise<NestedControlResult> {
	const events = eventBus(api);
	if (!events) return Promise.resolve({ ok: false, error: "Nested control is not available in this Subagent." });
	const id = `nested-${process.pid}-${++requestSequence}`;
	return new Promise<NestedControlResult>((resolve) => {
		const channel = `${NESTED_CONTROL_REPLY}${id}`;
		let settled = false;
		let unsubscribe = () => {};
		const finish = (result: NestedControlResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			unsubscribe();
			resolve(result);
		};
		unsubscribe = events.on(channel, (value) => {
			if (!isRecord(value) || typeof value.ok !== "boolean") return;
			finish({
				ok: value.ok,
				...(typeof value.error === "string" ? { error: value.error } : {}),
				...(isRecord(value.data) ? { data: value.data } : {}),
			});
		});
		const timer = setTimeout(
			() => finish({ ok: false, error: "The nested Agent List is not available in this Subagent." }),
			Math.max(100, options.timeoutMs ?? 5000),
		);
		timer.unref?.();
		try {
			events.emit(NESTED_CONTROL_REQUEST, { id, ...request } satisfies NestedControlRequest);
		} catch (error) {
			finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
		}
	});
}

/** Convert a nested-control result into the PTY protocol's command response. */
export function controlResponse(result: NestedControlResult): Pick<ControlResponse, "success" | "error" | "data"> {
	return result.ok
		? { success: true, ...(result.data ? { data: result.data } : {}) }
		: { success: false, error: result.error ?? "Nested control failed." };
}
