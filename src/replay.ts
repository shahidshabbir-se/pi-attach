import type { Task, TaskState, TranscriptItem, Usage } from "./tasks.ts";
import { isThinkingLevel } from "./agents.ts";
import { taskTitle } from "./tasks.ts";

export interface ReplaySource {
	/** Entries from the Parent's active branch. */
	entries: readonly unknown[];
	/** Returns the child transcript file's contents, or undefined when it is gone. */
	readTranscriptFile(file: string): string | undefined;
}

interface HandleRecord {
	handle: string;
	agent: string;
	/** The custom name the Parent gave the Task, when it recorded one. */
	name?: string;
	title: string;
	createdAt: number;
	sessionFile?: string;
	model?: string;
	reasoning?: Task["reasoning"];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/**
 * Reconstruct the Tasks a Parent recorded, so finished rows survive a resume.
 * Terminal details come from extension entries; the Handle and agent name come
 * from the `task` tool result that started the Task.
 */
export function replayTasks(source: ReplaySource): Task[] {
	const handles = new Map<string, HandleRecord>();
	const snapshots = new Map<string, Task>();

	for (const entry of source.entries) {
		if (!isRecord(entry)) continue;

		if (entry.type === "message" && isRecord(entry.message)) {
			const message = entry.message;
			if (message.role !== "toolResult" || message.toolName !== "task") continue;
			const details = isRecord(message.details) ? message.details : {};
			const handle = typeof details.handle === "string" ? details.handle : undefined;
			if (!handle) continue;

			const agent = typeof details.agent === "string" ? details.agent : "subagent";
			const title = typeof details.title === "string" ? details.title : taskTitle(agent);
			const prompt = typeof details.prompt === "string" ? details.prompt : title;
			const name = typeof details.name === "string" ? details.name : undefined;
			const model = typeof details.model === "string" ? details.model : undefined;
			const reasoning = isThinkingLevel(details.reasoning) ? details.reasoning : undefined;
			handles.set(handle, {
				handle,
				agent,
				name,
				title,
				createdAt: typeof message.timestamp === "number" ? message.timestamp : 0,
				sessionFile: typeof details.sessionFile === "string" ? details.sessionFile : undefined,
				model,
				reasoning,
			});
			if (!snapshots.has(handle)) {
				snapshots.set(handle, {
					id: handle,
					agent,
					name: name ?? title,
					title,
					prompt,
					state: "running",
					createdAt: typeof message.timestamp === "number" ? message.timestamp : 0,
					transcript: [],
					...(model ? { model } : {}),
					...(reasoning ? { reasoning } : {}),
				});
			}
			continue;
		}

		if (entry.type === "custom" && entry.customType === "subagents-task" && isRecord(entry.data)) {
			const task = asSnapshot(entry.data);
			if (task) snapshots.set(task.id, task);
		}
	}

	const tasks: Task[] = [];
	for (const snapshot of snapshots.values()) {
		const known = handles.get(snapshot.id);
		if (known?.sessionFile && !snapshot.sessionFile) snapshot.sessionFile = known.sessionFile;
		if (!snapshot.model && known?.model) snapshot.model = known.model;
		if (!snapshot.reasoning && known?.reasoning) snapshot.reasoning = known.reasoning;
		if (!snapshot.prompt) snapshot.prompt = known?.title ?? snapshot.title;
		// Entries written before names were persisted have no name of their own,
		// so recover it from the `task` tool result that started the Task.
		if (!snapshot.name) snapshot.name = known?.name ?? known?.title ?? snapshot.title;

		if (snapshot.state === "running" || snapshot.state === "queued") {
			// The Parent shut down while this Task was live: nothing is running now.
			snapshot.state = "stopped";
			snapshot.error ??= "The Parent session ended while this Task was running.";
		}

		const contents = snapshot.sessionFile ? source.readTranscriptFile(snapshot.sessionFile) : undefined;
		if (contents === undefined) {
			snapshot.transcriptMissing = Boolean(snapshot.sessionFile);
		} else {
			snapshot.transcript = parseTranscript(contents);
		}
		tasks.push(snapshot);
	}

	return tasks.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

function asSnapshot(data: Record<string, unknown>): Task | undefined {
	const id = typeof data.id === "string" ? data.id : undefined;
	const agent = typeof data.agent === "string" ? data.agent : undefined;
	if (!id || !agent) return undefined;

	const state = data.state;
	const terminal: TaskState =
		state === "done" || state === "failed" || state === "stopped" ? state : state === "running" || state === "queued" ? state : "stopped";

	const title = typeof data.title === "string" ? data.title : agent;
	const task: Task = {
		id,
		agent,
		// An older entry has no name; leave it empty so replay can fall back to
		// the name recorded on the originating `task` tool result.
		name: typeof data.name === "string" ? data.name : "",
		title,
		prompt: typeof data.prompt === "string" ? data.prompt : "",
		state: terminal,
		createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
		transcript: [],
	};
	if (typeof data.startedAt === "number") task.startedAt = data.startedAt;
	if (typeof data.endedAt === "number") task.endedAt = data.endedAt;
	if (typeof data.answer === "string") task.answer = data.answer;
	if (typeof data.error === "string") task.error = data.error;
	if (typeof data.partial === "string") task.partial = data.partial;
	if (typeof data.sessionFile === "string") task.sessionFile = data.sessionFile;
	if (isRecord(data.usage)) task.usage = data.usage as Usage;
	if (typeof data.model === "string") task.model = data.model;
	if (typeof data.requestedModel === "string") task.requestedModel = data.requestedModel;
	if (isThinkingLevel(data.reasoning)) task.reasoning = data.reasoning;
	return task;
}

/** Turn a child session JSONL file into transcript rows for the Attach view. */
export function parseTranscript(contents: string): TranscriptItem[] {
	const items: TranscriptItem[] = [];

	for (const line of contents.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;

		const message = entry.message;
		if (message.role === "user") {
			const text = textOf(message.content);
			if (text) items.push({ kind: "prompt", text });
			continue;
		}
		if (message.role === "toolResult") {
			const id = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
			const item = items.find((entry) => entry.kind === "tool" && entry.toolCallId === id);
			if (item) {
				item.status = message.isError === true ? "error" : "ok";
				item.toolResult = { content: Array.isArray(message.content) ? message.content : [], details: message.details, isError: message.isError === true };
			}
			continue;
		}
		if (message.role === "assistant") {
			const blocks = Array.isArray(message.content) ? message.content : [];
			for (const block of blocks) {
				if (!isRecord(block)) continue;
				if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
					items.push({ kind: "assistant", text: block.text });
				} else if (block.type === "toolCall" && typeof block.name === "string") {
					items.push({ kind: "tool", text: `${block.name} ${summarizeArgs(block.arguments)}`.trim(), status: "running", toolName: block.name, toolArgs: block.arguments, toolCallId: typeof block.id === "string" ? block.id : undefined });
				}
			}
		}
	}

	return items;
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(isRecord)
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n");
}

function summarizeArgs(args: unknown): string {
	if (!isRecord(args)) return "";
	const first = Object.values(args).find((value) => typeof value === "string" && value.trim());
	return typeof first === "string" ? first.split("\n")[0].slice(0, 80) : "";
}
