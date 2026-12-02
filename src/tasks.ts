import type { AgentDefinition, LaunchLimits, ThinkingLevel } from "./agents.ts";
import { isThinkingLevel } from "./agents.ts";
import type { ModelResolution } from "./config.ts";
import { inheritEnvironment, type TaskEnvironment } from "./environment.ts";
import { capForModel } from "./limits.ts";
import { formatActivity } from "./render.ts";

export type TaskState = "queued" | "running" | "done" | "failed" | "stopped";
export type TerminalState = Extract<TaskState, "done" | "failed" | "stopped">;

export interface Usage {
	turns?: number;
	inputTokens?: number;
	outputTokens?: number;
	costUsd?: number;
	contextPercent?: number;
	model?: string;
}

export interface TranscriptItem {
	kind: "prompt" | "steering" | "assistant" | "tool" | "note";
	text: string;
	status?: "running" | "ok" | "error";
	/** Set while a tool call is in flight so its later end event can update the same row. */
	toolCallId?: string;
	/** Correlates live text deltas with their final content block. */
	blockId?: string;
	toolName?: string;
	toolArgs?: unknown;
	toolResult?: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown; isError: boolean; durationMs?: number };
	toolPartial?: boolean;
}

export interface Task {
	/** The Handle the Parent receives; stable for the life of the Task. */
	id: string;
	agent: string;
	/** Short human name for the Task, e.g. "Inspect ADR Files". */
	name: string;
	title: string;
	prompt: string;
	state: TaskState;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	/** One-line description of what the Subagent is doing now. */
	activity?: string;
	transcript: TranscriptItem[];
	answer?: string;
	error?: string;
	partial?: string;
	sessionFile?: string;
	usage?: Usage;
	/** True after a stop was requested, so late child events are ignored. */
	/** Set while a resumed child is starting, so the launcher continues that session. */
	resumeFrom?: string;
	/** The model this Task runs on, for display. */
	model?: string;
	/** Model role or exact provider/model-id the Parent asked for, kept until the Task is launched. */
	requestedModel?: string;
	/** Per-Task reasoning level, which overrides the agent's effort on every launch and resume. */
	reasoning?: ThinkingLevel;
	/** Run this Task in its own git worktree, overriding the agent's own choice. */
	isolate?: boolean;
	/** The bounds this Task launched with, so the registry can enforce the turn cap. */
	limits?: LaunchLimits;
	/** Where the Task ran. */
	environmentKind?: "inherit" | "worktree";
	/** The branch the worktree checked out, for display and resume. */
	worktreeBranch?: string;
	/** Lines the environment reports at release: branch, changes, how to merge. */
	environmentNote?: string[];
	stopRequested?: boolean;
	/** Set by replay when the recorded transcript file is gone. */
	transcriptMissing?: boolean;
}

export type ChildEvent =
	| { kind: "started"; sessionFile?: string }
	| { kind: "transcript"; item: TranscriptItem }
	| { kind: "assistantDelta"; blockId: string; delta: string }
	| { kind: "assistantFinal"; blockId: string; text: string }
	| { kind: "toolUpdate"; toolCallId: string; result: NonNullable<TranscriptItem["toolResult"]>; partial: boolean }
	| { kind: "toolEnd"; toolCallId: string; status: "ok" | "error"; result?: TranscriptItem["toolResult"] }
	| { kind: "activity"; text: string }
	| { kind: "usage"; usage: Usage }
	| { kind: "settled"; answer: string; usage?: Usage }
	| { kind: "failed"; error: string; partial?: string };

export interface LaunchRequest {
	task: Readonly<Task>;
	agent: AgentDefinition;
	/** Continue this child session instead of starting a new one. */
	resumeSessionFile?: string;
	/** Resolved model for the child; undefined inherits the Parent's. */
	model?: string;
	/** Support files for the child (prompt, ledger, filtered MCP directory). */
	sessionDir: string;
	/** Where the child's Pi session file must be written so `/resume` can find it. */
	sessionFileDir?: string;
	/** The Parent's Pi session file, for the child header's `parentSession` link. */
	parentSessionFile?: string;
	/**
	 * Called as soon as the launcher has prepared the child's session file,
	 * before the child is spawned. The Parent can publish ownership immediately,
	 * so a sibling cannot switch onto a file that is about to have a writer.
	 */
	onSessionPrepared?(file: string): void;
	/** The Parent's own directory, where user-level config is resolved from. */
	parentCwd: string;
	/** Where the child runs, and what happens to that place afterwards. */
	environment: TaskEnvironment;
	/** Bounds from the agent file and config, already validated. */
	limits: LaunchLimits;
	emit(event: ChildEvent): void;
}

export interface LaunchHandle {
	/** Send an instruction to the active child run, steering or queueing it. */
	steer?(message: string, mode?: "steer" | "queue"): Promise<void>;
	/**
	 * Called after the child process has exited, when nothing can write to the
	 * Task environment any more. A launcher that exposes this lets the registry
	 * reclaim a worktree without pulling the cwd out from under a dying child.
	 */
	onExit?(listener: () => void): () => void;
	/**
	 * True while the launcher deliberately keeps the child alive after it
	 * settled, for example because a terminal handoff is attached. The child
	 * has simply not exited yet, so the release fallback waits instead of
	 * treating a live process as a lost exit.
	 */
	held?(): boolean;
	/** Stop the child. The launcher may escalate, but must not emit further events afterwards. */
	stop(): void;
}

export interface ChildLauncher {
	launch(request: LaunchRequest): LaunchHandle;
}

export interface Delivery {
	taskId: string;
	agent: string;
	name: string;
	title: string;
	state: TerminalState;
	/** Model-facing text: the answer, or diagnostics plus partial output. */
	content: string;
	/** Shown in the UI only; never part of `content`. */
	usage?: Usage;
	/** Wall-clock duration, for the Parent transcript's one-line notice. */
	elapsedMs?: number;
}

export interface TaskRegistryOptions {
	concurrency: number;
	resolveAgent(name: string): AgentDefinition | undefined;
	launcher: ChildLauncher;
	/** How a message to a running Subagent is delivered. */
	messageMode?: "steer" | "queue";
	/** Model resolution, so a Task records and runs on its intended model and reasoning. */
	resolveModel?(agent: AgentDefinition, requested?: string, reasoning?: ThinkingLevel): ModelResolution;
	/** Stop a Task that spends more than this many tokens. */
	maxTokensPerTask?: number;
	/** Validate and merge an agent's limits. An error fails the Task before launch. */
	resolveLimits?(agent: AgentDefinition): { limits: LaunchLimits } | { error: string };
	/** Create the place this Task runs in. Throwing fails the Task before launch. */
	createEnvironment?(task: Readonly<Task>, agent: AgentDefinition): TaskEnvironment;
	/** Directory the Subagent's support files are written to. */
	sessionDir: string;
	/**
	 * Directory the Subagent's Pi session file is written to. Pi's `/resume`
	 * lists `*.jsonl` files flat in a session directory, so this must be the
	 * Parent's session directory, not the support directory above.
	 */
	sessionFileDir?: string;
	/** The Parent's Pi session file; the child header links to it. */
	parentSessionFile?: string;
	/**
	 * Whether a recorded session is real enough to resume. Header-only files are
	 * pre-created before a child writes anything, so a failed launch must not
	 * leave them looking like a saved transcript.
	 */
	canResume?(file: string): boolean;
	/**
	 * Why a recorded session cannot be resumed for this Task (for example it
	 * belongs to a sibling). Checked before queueing, so an unusable ownership
	 * mismatch gives feedback instead of failing every resume at launch.
	 */
	resumeProblem?(file: string, taskId: string): string | undefined;
	/** Called when a launcher prepares a child's session file, before spawning. */
	onSessionPrepared?(taskId: string, file: string): void;
	/** The Parent's directory, used when no environment factory is given. */
	cwd: string;
	now?: () => number;
	/** Called whenever a Task's state or transcript changes, so the UI can repaint. */
	onUpdate?: (task?: Task) => void;
	onDelivery?: (delivery: Delivery) => void;
	/** Called when a Task reaches a terminal state, so the outcome can be persisted. */
	onTerminal?: (task: Readonly<Task>) => void;
	newId?: () => string;
}

export interface StartResult {
	ok: boolean;
	task?: Readonly<Task>;
	error?: string;
}

/**
 * Upper bound on waiting for a launcher's exit signal. If it never arrives,
 * the Task still finishes, but its environment is retained rather than
 * reclaimed on a guess. PTY children are SIGTERM/SIGKILL-ed well before this.
 */
const ENVIRONMENT_RELEASE_FALLBACK_MS = 30_000;

/** A short, human-readable title from the delegated prompt. */
export function taskTitle(prompt: string): string {
	const firstLine = prompt.split("\n").find((line) => line.trim().length > 0)?.trim() ?? "";
	const collapsed = firstLine.replace(/\s+/g, " ");
	const trimmed = collapsed.replace(/[.:;,\s]+$/, "");
	if (trimmed.length <= 48) return trimmed || "Untitled task";
	return `${trimmed.slice(0, 47).trimEnd()}…`;
}

/** The model-facing text of a finished, failed, or stopped Task. */
export function deliveryText(task: Task): string {
	const header = `Subagent "${task.agent}" ${outcomeWord(task.state)}. Handle: ${task.id}`;
	const lines = [header, `Task: ${task.title}`];

	if (task.state === "failed") {
		lines.push(`Error: ${task.error ?? "unknown failure"}`);
		const partial = task.partial?.trim();
		if (partial) lines.push("", "Partial output:", partial);
	} else {
		const answer = (task.answer ?? task.partial ?? "").trim();
		lines.push("", answer || "(no output)");
	}

	const environment = task.environmentNote ?? [];
	if (environment.length > 0) lines.push("", ...environment);

	return capForModel(lines.join("\n")).text;
}

function outcomeWord(state: TaskState): string {
	if (state === "done") return "finished";
	if (state === "failed") return "failed";
	if (state === "stopped") return "was stopped";
	if (state === "queued") return "is queued";
	return "is running";
}

/**
 * Owns every Task's lifecycle: admission, concurrency, events, cancellation,
 * Delivery, and retention. Everything the UI shows is derived from here.
 */
export class TaskRegistry {
	private readonly tasks = new Map<string, Task>();
	private readonly handles = new Map<string, LaunchHandle>();
	private readonly environments = new Map<string, TaskEnvironment>();
	private readonly options: TaskRegistryOptions;
	private readonly now: () => number;

	constructor(options: TaskRegistryOptions) {
		this.options = options;
		this.now = options.now ?? (() => Date.now());
	}

	/** Admit a Task. Starts it when a slot is free, otherwise queues it. */
	start(agentName: string, prompt: string, name?: string, requestedModel?: string, isolate?: boolean, reasoning?: ThinkingLevel): StartResult {
		const agent = this.options.resolveAgent(agentName);
		if (!agent) {
			return { ok: false, error: `Unknown agent "${agentName}". Check the configured agent definitions.` };
		}
		if (!prompt.trim()) return { ok: false, error: "The prompt is empty." };
		if (requestedModel !== undefined && !requestedModel.trim()) {
			return { ok: false, error: "The model request is empty. Use a declared role or an exact provider/model-id." };
		}
		if (reasoning !== undefined && !isThinkingLevel(reasoning)) {
			return { ok: false, error: `Unknown reasoning level "${reasoning}".` };
		}

		const id = (this.options.newId ?? defaultId)();
		const task: Task = {
			id,
			agent: agent.name,
			name: normaliseName(name) ?? taskTitle(prompt),
			title: taskTitle(prompt),
			prompt,
			state: "queued",
			createdAt: this.now(),
			isolate,
			reasoning,
			requestedModel: requestedModel?.trim(),
			transcript: [{ kind: "prompt", text: prompt }],
		};
		this.tasks.set(id, task);
		this.pump();
		return { ok: true, task: snapshot(task) };
	}

	async steer(id: string, message: string): Promise<void> {
		if (!message.trim()) throw new Error("Message is empty.");
		const task = this.tasks.get(id);
		const handle = this.handles.get(id);
		if (!task || task.state !== "running" || !handle?.steer) throw new Error("This Subagent is not running or cannot receive messages.");
		await handle.steer(message, this.options.messageMode ?? "steer");
		task.transcript.push({ kind: "steering", text: message });
		this.options.onUpdate?.(task);
	}

	/**
	 * Continue a finished Task in its own child session. Pi restores that
	 * session's context, so the Subagent keeps everything it learned.
	 */
	resume(id: string, message: string): StartResult {
		const task = this.tasks.get(id);
		if (!task) return { ok: false, error: "That Task is gone." };
		if (task.state === "running" || task.state === "queued") return { ok: false, error: "That Subagent is already running." };
		if (!task.sessionFile) return { ok: false, error: "That Subagent has no saved transcript to resume." };
		if (this.options.canResume && !this.options.canResume(task.sessionFile)) {
			return { ok: false, error: "That Subagent has no saved transcript to resume." };
		}
		const problem = this.options.resumeProblem?.(task.sessionFile, task.id);
		if (problem) return { ok: false, error: problem };
		if (!message.trim()) return { ok: false, error: "The message is empty." };

		task.transcript.push({ kind: "steering", text: message });
		task.state = "queued";
		task.prompt = message;
		task.answer = undefined;
		task.error = undefined;
		task.partial = undefined;
		task.endedAt = undefined;
		task.resumeFrom = task.sessionFile;
		this.pump();
		return { ok: true, task: snapshot(task) };
	}

	stop(id: string, reason?: string): boolean {
		const task = this.tasks.get(id);
		if (!task) return false;
		if (task.state === "done" || task.state === "failed" || task.state === "stopped") return false;

		task.stopRequested = true;
		const output = this.partialOutput(task);
		task.partial = reason ? `${output}${output ? "\n\n" : ""}[${reason}]` : output;
		const handle = this.handles.get(id);
		this.handles.delete(id);

		// Subscribe to the launcher's exit signal before stopping it. A stop can
		// make the exit observable synchronously, and an exit that arrives before
		// `settle` subscribes would otherwise leave the environment unreleased.
		if (handle?.onExit && this.environments.has(id)) {
			this.settle(task, "stopped", handle);
			handle.stop();
		} else {
			handle?.stop();
			this.settle(task, "stopped", handle);
		}
		this.pump();
		return true;
	}

	/**
	 * Forget old finished Tasks, keeping the newest for /agents. Running and
	 * queued Tasks are unaffected.
	 */
	pruneFinished(keep = 20): boolean {
		const finished = this.all()
			.filter((task) => task.state !== "running" && task.state !== "queued")
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
		let removed = false;
		for (const task of finished.slice(keep)) {
			this.tasks.delete(task.id);
			removed = true;
		}
		return removed;
	}

	shutdown(): void {
		for (const [id, task] of this.tasks) {
			if (task.state === "running") {
				task.stopRequested = true;
				const handle = this.handles.get(id);
				this.handles.delete(id);
				handle?.stop();
			}
			if (task.state === "queued") task.state = "stopped";
		}
		this.handles.clear();
	}

	all(): Task[] {
		return Array.from(this.tasks.values());
	}

	/** Rebuild from recorded history without delivering anything. */
	adopt(tasks: Task[]): void {
		this.tasks.clear();
		this.handles.clear();
		for (const task of tasks) this.tasks.set(task.id, task);
		this.options.onUpdate?.();
	}

	get(id: string): Task | undefined {
		return this.tasks.get(id);
	}

	active(): Task[] {
		return this.all().filter((task) => task.state === "running" || task.state === "queued");
	}

	/**
	 * Rows for the Agent List: the Parent, then the Tasks that are still live.
	 * Finished Tasks leave the list, as they do in Claude; /agents reaches them.
	 */
	rows(): Array<{ kind: "main" } | { kind: "task"; task: Task }> {
		return [{ kind: "main" }, ...this.active().map((task) => ({ kind: "task" as const, task }))];
	}

	private pump(): void {
		for (const task of this.tasks.values()) {
			if (task.state !== "queued") continue;
			if (this.runningCount() >= this.options.concurrency) return;
			this.launch(task);
		}
	}

	private runningCount(): number {
		let count = 0;
		for (const task of this.tasks.values()) if (task.state === "running") count++;
		return count;
	}

	private launch(task: Task): void {
		const agent = this.options.resolveAgent(task.agent);
		if (!agent) {
			task.error = `Unknown agent "${task.agent}".`;
			this.settle(task, "failed");
			return;
		}

		const resolved = this.options.resolveLimits?.(agent) ?? { limits: {} };
		if ("error" in resolved) {
			task.error = resolved.error;
			this.settle(task, "failed");
			return;
		}

		// A per-Task reasoning level persists on the Task, so a resume applies the
		// same effort even when config or the agent file says something else.
		const requestedModel = task.requestedModel ?? (task.resumeFrom ? task.model : undefined);
		const resolution = this.options.resolveModel?.(agent, requestedModel, task.reasoning) ?? { source: "inherit" };
		if (resolution.error) {
			task.error = resolution.error;
			this.settle(task, "failed");
			return;
		}

		let environment: TaskEnvironment;
		try {
			environment = this.options.createEnvironment?.(snapshot(task), agent) ?? inheritEnvironment(this.options.cwd);
		} catch (error) {
			task.error = error instanceof Error ? error.message : String(error);
			this.settle(task, "failed");
			return;
		}

		const limits = task.reasoning ? { ...resolved.limits, effort: task.reasoning } : resolved.limits;
		task.limits = limits;
		task.environmentKind = environment.kind;
		task.worktreeBranch = environment.branch;
		this.environments.set(task.id, environment);

		task.state = "running";
		task.startedAt = this.now();
		task.model = resolution.model;
		this.options.onUpdate?.(task);

		try {
			const handle = this.options.launcher.launch({
				task: snapshot(task),
				agent,
				sessionDir: this.options.sessionDir,
				parentCwd: this.options.cwd,
				environment,
				limits,
				resumeSessionFile: task.resumeFrom,
				model: task.model,
				sessionFileDir: this.options.sessionFileDir,
				parentSessionFile: this.options.parentSessionFile,
				onSessionPrepared: (file) => this.options.onSessionPrepared?.(task.id, file),
				emit: (event) => this.apply(task, event),
			});
			if (task.state === "running") this.handles.set(task.id, handle);
		} catch (error) {
			task.error = error instanceof Error ? error.message : String(error);
			this.settle(task, "failed");
		}
	}

	private apply(task: Task, event: ChildEvent): void {
		if (task.stopRequested) return;
		if (task.state !== "running") return;

		switch (event.kind) {
			case "started":
				if (event.sessionFile) task.sessionFile = event.sessionFile;
				break;
			case "transcript":
				task.transcript.push(event.item);
				if (event.item.kind === "tool" && event.item.status === "running") {
					task.activity = formatActivity(event.item.toolName ?? "tool", event.item.toolArgs);
				}
				if (event.item.kind === "assistant") task.activity = "writing";
				break;
			case "assistantDelta": {
				let item = task.transcript.find((entry) => entry.blockId === event.blockId);
				if (!item) {
					item = { kind: "assistant", text: "", blockId: event.blockId };
					task.transcript.push(item);
				}
				item.text += event.delta;
				task.activity = "writing";
				break;
			}
			case "assistantFinal": {
				let item = task.transcript.find((entry) => entry.blockId === event.blockId);
				if (!item && event.text.trim()) {
					item = { kind: "assistant", text: "", blockId: event.blockId };
					task.transcript.push(item);
				}
				if (item) item.text = event.text;
				break;
			}
			case "toolUpdate": {
				const item = task.transcript.find((entry) => entry.toolCallId === event.toolCallId);
				if (item) { item.toolResult = event.result; item.toolPartial = event.partial; }
				break;
			}
			case "toolEnd": {
				const item = task.transcript.find((entry) => entry.toolCallId === event.toolCallId);
				if (item) {
					item.status = event.status;
					item.toolResult = event.result ?? item.toolResult;
					item.toolPartial = false;
				}
				break;
			}
			case "activity":
				task.activity = event.text;
				break;
			case "usage": {
				task.usage = mergeUsage(task.usage, event.usage);
				if (task.model) task.usage = { ...task.usage, model: task.model };
				const budget = this.options.maxTokensPerTask;
				const tokens = (task.usage?.inputTokens ?? 0) + (task.usage?.outputTokens ?? 0);
				if (budget !== undefined && tokens > budget) {
					this.stop(task.id, `token budget of ${budget.toLocaleString()} exceeded (${tokens.toLocaleString()} spent)`);
					return;
				}
				const turnCap = task.limits?.maxTurns;
				if (turnCap !== undefined && (task.usage?.turns ?? 0) >= turnCap) {
					this.stop(task.id, `turn limit of ${turnCap} reached`);
					return;
				}
				break;
			}
			case "settled":
				task.answer = event.answer;
				task.usage = mergeUsage(task.usage, event.usage);
				this.settle(task, "done");
				return;
			case "failed":
				task.error = event.error;
				task.partial = event.partial ?? this.partialOutput(task);
				this.settle(task, "failed");
				return;
		}
		this.options.onUpdate?.(task);
	}

	private partialOutput(task: Task): string {
		return task.transcript
			.filter((item) => item.kind === "assistant")
			.map((item) => item.text)
			.join("\n\n")
			.trim();
	}

	private settle(task: Task, state: TerminalState, handle = this.handles.get(task.id)): void {
		task.state = state;
		task.endedAt = this.now();
		task.activity = undefined;
		this.handles.delete(task.id);

		// The environment is reclaimed, or deliberately retained, before the
		// Delivery is built, so its location and diffstat are part of what the
		// Parent reads.
		const environment = this.environments.get(task.id);
		this.environments.delete(task.id);

		const finish = (releaseEnvironment: boolean) => {
			if (environment) {
				if (!releaseEnvironment) {
					// The child never confirmed it exited. Removing a worktree out from
					// under a live process is worse than leaving it behind, so retain it
					// and say where it is. The worktree marker still lets a later Pi
					// startup reap it once this Parent is gone.
					task.environmentNote = retainedEnvironmentNote(environment);
				} else {
					try {
						task.environmentNote = environment.release(state).note;
					} catch (error) {
						task.environmentNote = [`Could not reclaim the environment: ${error instanceof Error ? error.message : String(error)}`];
					}
				}
			}
			this.options.onUpdate?.(task);
			this.pruneFinished();
			this.options.onTerminal?.(snapshot(task));
			this.options.onDelivery?.({
				taskId: task.id,
				agent: task.agent,
				name: task.name,
				title: task.title,
				state,
				content: deliveryText(task),
				usage: task.usage,
				elapsedMs: task.startedAt && task.endedAt ? task.endedAt - task.startedAt : undefined,
			});
			this.pump();
		};

		// A PTY child keeps its cwd until the process is really gone. Releasing
		// a worktree when the agent settles would remove it while the child may
		// still be flushing its last writes. RPC launchers do not expose
		// `onExit`, so their behavior is unchanged.
		if (environment && handle?.onExit) {
			let finished = false;
			let unsubscribe: (() => void) | undefined;
			let timer: NodeJS.Timeout | undefined;
			const finishOnce = (releaseEnvironment: boolean) => {
				if (finished) return;
				finished = true;
				if (timer) clearTimeout(timer);
				timer = undefined;
				unsubscribe?.();
				unsubscribe = undefined;
				finish(releaseEnvironment);
			};
			unsubscribe = handle.onExit(() => finishOnce(true));
			if (finished) {
				unsubscribe?.();
				return;
			}
			// A launcher that never reports its exit must not strand the Task, but
			// a timeout is not proof that the child is gone. Finish the Task and
			// retain its environment; never reclaim it on a guess.
			const armFallback = () => {
				timer = setTimeout(() => {
					timer = undefined;
					if (finished) return;
					// A held child is alive on purpose (an attached handoff owns the
					// screen), so its exit is not late, it is simply not expected yet.
					if (handle.held?.()) {
						armFallback();
						return;
					}
					finishOnce(false);
				}, ENVIRONMENT_RELEASE_FALLBACK_MS);
				timer.unref?.();
			};
			armFallback();
			this.options.onUpdate?.(task);
			return;
		}

		finish(true);
	}
}

/**
 * The Delivery note for an environment kept because its child never confirmed
 * exit. Releasing it could delete a worktree a live child is still writing to,
 * so retention is the safe outcome and the Parent is told where the work is.
 */
function retainedEnvironmentNote(environment: TaskEnvironment): string[] {
	if (environment.kind !== "worktree") return [];
	const branch = environment.branch;
	const where = branch ? `worktree ${branch} (${environment.cwd})` : environment.cwd;
	return [
		`Ran in ${where}.`,
		"Kept because the child process did not confirm it had exited; it may still be running.",
		...(branch ? [`Merge with: git merge ${branch}`] : []),
	];
}

function snapshot(task: Task): Readonly<Task> {
	return { ...task, transcript: task.transcript.map((item) => ({ ...item })) };
}

/** A provided Task name: trimmed, single-line, without trailing punctuation. */
export function normaliseName(name: string | undefined): string | undefined {
	if (!name) return undefined;
	const collapsed = name.replace(/\s+/g, " ").trim().replace(/[.:;,]+$/, "");
	if (!collapsed) return undefined;
	return collapsed.length <= 48 ? collapsed : `${collapsed.slice(0, 47).trimEnd()}…`;
}

/**
 * Usage arrives from two places: cumulative session stats and per-response
 * stream updates. Merging by maximum means the numbers only ever grow, instead
 * of dropping when a smaller per-response figure lands after a session total.
 */
export function mergeUsage(base: Usage | undefined, next: Usage | undefined): Usage | undefined {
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

function defaultId(): string {
	return `sa-${Math.random().toString(36).slice(2, 8)}`;
}
