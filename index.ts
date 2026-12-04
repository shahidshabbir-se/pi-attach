import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CustomEditor, SessionManager, UserMessageComponent, getMarkdownTheme, ToolExecutionComponent, createBashToolDefinition, createReadToolDefinition, createEditToolDefinition, createWriteToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Box, Container, Key, Markdown, MouseRegion, Spacer, Text, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type KeyId } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { BUILTIN_AGENTS, THINKING_LEVELS, discoverAgents, isThinkingLevel, resolveLimits, type AgentDefinition, type ThinkingLevel } from "./src/agents.ts";
import { createAgentMentionProvider, expandBareAgentMention } from "./src/agent-mentions.ts";
import { TASK_PROMPT_SNIPPET, TASK_WAIT_GUIDANCE, taskDescription, taskPromptGuidelines } from "./src/task-guidance.ts";
import { loadConfig, resolveModel } from "./src/config.ts";
import { validateModelChoice } from "./src/model-choice.ts";
import { inheritEnvironment, type TaskEnvironment } from "./src/environment.ts";
import { isGitRepo, reapWorktrees, worktreeEnvironment } from "./src/worktree.ts";
import { isLiveLedgerTask, ledgerPath, ledgerView, LedgerCache, writeLedger, type LedgerTask } from "./src/ledger.ts";
import { isKeyRelease, ListSelection, listStopAction, listUpAction } from "./src/keys.ts";
import { createRpcLauncher, type DialogRequest, type DialogResponse } from "./src/rpc-child.ts";
import { PtyAttachView, type PtySessionLike } from "./src/pty-attach.ts";
import { AttachSwitch, focusedChildEscapeAction, isCompositeEscape, shouldCloseInlineView } from "./src/attach-switch.ts";
import { PtyCompositeView, compositeChildRows, compositeReservedRows, type CompositeExitReason } from "./src/pty-composite.ts";
import { TerminalHandoff } from "./src/pty-handoff.ts";
import { createPtyRuntime, type PtyRuntime } from "./src/pty-runtime.ts";
import { serveNestedControl, type NestedControlHost } from "./src/nested-control.ts";
import { resumeFinishedNestedTask } from "./src/nested-resume.ts";
import { nestedTargetKey } from "./src/nested-tasks.ts";
import { replayTasks } from "./src/replay.ts";
import { isSessionInitialized, ownershipIssueMessage, sessionOwnershipIssue } from "./src/session-tree.ts";
import { removeSessionGuardManifest, evaluateParentSessionSwitch, sessionGuardManifestPath, writeSessionGuardManifest } from "./src/session-guard.ts";
import { createScreenSwap } from "./src/screen-swap.ts";
import { createAttachedTranscript } from "./src/transcript-view.ts";
import { agentLabel, agentListHint, agentListLayout, agentListLines, pickerLine, deliveryHeadline, launchLine, usageLine, type AgentRow, type RenderEnv } from "./src/render.ts";
import { TaskRegistry, taskTitle, type Delivery, type Task, type TaskState } from "./src/tasks.ts";

const WIDGET_KEY = "subagents";
const RESULT_MESSAGE = "subagent";
const TASK_ENTRY = "subagents-task";
/** A render slot that draws nothing, used where a card would only repeat its call line. */
const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

interface TaskDetails {
	handle: string;
	agent: string;
	name?: string;
	title: string;
	prompt: string;
	state: string;
	sessionFile?: string;
	model?: string;
	reasoning?: ThinkingLevel;
}

interface ThemeLike {
	fg(color: never, text: string): string;
	bold(text: string): string;
	bg(color: never, text: string): string;
}

const extensionDir = (() => {
	try {
		return path.dirname(fileURLToPath(import.meta.url));
	} catch {
		return process.cwd();
	}
})();

function baseRenderEnv(theme: unknown): RenderEnv {
	const t = theme as ThemeLike;
	return {
		style: {
			fg: (token, text) => t.fg(token as never, text),
			bold: (text) => t.bold(text),
			bg: (token, text) => t.bg(token as never, text),
		},
		fit: (text, width) => truncateToWidth(text, width),
		wrap: (text, width) => wrapTextWithAnsi(text, width),
		markdown: (text, width) => new Markdown(text, 0, 0, getMarkdownTheme()).render(width),
		measure: visibleWidth,
	};
}

export default function (pi: ExtensionAPI) {
	const config = loadConfig(extensionDir);
	// A child still loads this extension for its guardrails, but grows no Task
	// list of its own unless nesting is configured below the depth it is at.
	const depth = (() => {
		const parsed = Number.parseInt(process.env.PI_SUBAGENT_DEPTH ?? "", 10);
		if (Number.isFinite(parsed)) return Math.max(0, parsed);
		return process.env.PI_SUBAGENT_CHILD === "1" ? 1 : 0;
	})();
	if (depth >= config.nesting.maxDepth) return;
	/** Pi insets transcript content by the outputPad setting; the child view must do the same. */
	const outputPad = () => (pi.getSettings().outputPad === 0 ? 0 : 1);
	const renderEnv = (theme: unknown): RenderEnv => baseRenderEnv(theme);

	let registry: TaskRegistry | undefined;
	let lastContext: ExtensionContext | undefined;
	let unsubscribeInput: (() => void) | undefined;
	let navMode = false;
	let pickerOpen = false;
	let activeTaskId: string | undefined;
	let parentDraft = "";
	let restoreEditor: (() => void) | undefined;
	const childDrafts = new Map<string, string>();
	let screenSwap: ReturnType<typeof createScreenSwap>;
	const selection = new ListSelection();
	let widgetInstalled = false;
	let widgetRepaint: (() => void) | undefined;
	let clock: ReturnType<typeof setInterval> | undefined;
	let attachRepaint: (() => void) | undefined;
	/** PTY transport, when available; absent means every Task uses RPC. */
	let ptyRuntime: PtyRuntime | undefined;
	/** One dependency probe per Parent session, successful or not. */
	let ptyProbeDone = false;
	/** The view currently owning the terminal, while a handoff is attached. */
	let handoffView: PtyAttachView | undefined;
	/** The inline child view, when the Parent keeps its own chrome around the child. */
	let compositeView: PtyCompositeView | undefined;
	/** The Task whose child is composited or reopened in an inline view. */
	let compositeTaskId: string | undefined;
	/** The nested Task the composited child was asked to open, if any. */
	let compositeNestedId: string | undefined;
	/** A nested Task to open as soon as the requested child composite exists. */
	let pendingNestedRoute: { holderId: string; taskId: string } | undefined;
	/** Child mode: true while the Parent's composite view is drawing this child. */
	let embeddedListHidden = false;
	let unsubscribeNestedControl: (() => void) | undefined;
	/** Serializes nested view changes per owner, so a teardown cannot race a reopen. */
	const nestedControlQueues = new Map<string, Promise<unknown>>();
	/** Close the inline view from Parent navigation (the main row, for example). */
	let compositeClose: ((reason?: CompositeExitReason) => void) | undefined;
	/** Generation of the Attach operation whose view is still opening. */
	let attachGeneration = 0;
	/** A switch requested before that Attach had installed its close callback. */
	let pendingInlineClose: number | undefined;
	/**
	 * One handoff at a time. Reserving it takes a hold on the child, so a Task
	 * that settles while the user is inside its TUI is delivered when they
	 * come back instead of having the child killed under them.
	 */
	const terminalHandoff = new TerminalHandoff({
		sessionFor: (taskId) => ptyRuntime?.terminalFor(taskId),
		hold: (taskId) => ptyRuntime?.hold(taskId) ?? (() => {}),
		release: (taskId) => ptyRuntime?.release(taskId),
		isRunning: (taskId) => {
			const state = registry?.get(taskId)?.state;
			return state === "running" || state === "queued";
		},
	});
	/** Child mode: where this process publishes its own Task list for its Parent. */
	const childLedgerFile = process.env.PI_ATTACH_LEDGER;
	const childTaskId = process.env.PI_ATTACH_TASK_ID ?? "";
	let ledgerWrittenAt = 0;
	let ledgerTimer: ReturnType<typeof setTimeout> | undefined;
	let sessionDir = "";
	/** Parent mode: the ownership manifest this process's children read. */
	let sessionGuardFile: string | undefined;
	let sessionGuardSignature = "";
	/** Parent mode: session files prepared but not yet reported by the child. */
	const preparedSessionFiles = new Map<string, string>();
	/** Parent mode: cached reads of each child's published Task list. */
	const ledgers = new LedgerCache();
	/** Bumped on every repaint so the Agent List knows its cached render is stale. */
	let version = 0;
	/** The composite view identity last written to this child's ledger. */
	let publishedViewId: string | undefined;
	/** Bumped only when the viewed Task's body changes, never by navigation or clocks. */
	let transcriptRevision = 0;
	let spin = 0;
	let spinner: ReturnType<typeof setInterval> | undefined;
	let lastHint = "";

	/**
	 * Publish the sessions this process owns. A child's guard reads the manifest
	 * before every switch, which catches live siblings whose `/new` session has
	 * no ownership marker in its header. Written only when the set changes.
	 */
	const refreshSessionGuard = () => {
		if (!registry || !sessionGuardFile) return;
		let parentSessionFile: string | undefined;
		try {
			parentSessionFile = lastContext?.sessionManager.getSessionFile();
		} catch {
			parentSessionFile = undefined;
		}
		const sessions = registry
			.all()
			.map((task) => ({ file: task.sessionFile ?? preparedSessionFiles.get(task.id), taskId: task.id }))
			.filter((session): session is { file: string; taskId: string } => Boolean(session.file))
			.sort((left, right) => left.taskId.localeCompare(right.taskId));
		const signature = JSON.stringify({ parentSessionFile, sessions });
		if (signature === sessionGuardSignature) return;
		sessionGuardSignature = signature;
		try {
			writeSessionGuardManifest(sessionGuardFile, { pid: process.pid, parentSessionFile, sessions });
		} catch {
			// A guard manifest is a safety net, not a reason to fail a Task. The
			// child's header checks still catch marked siblings and the Parent.
		}
	};

	/**
	 * A child republishes its own Task list after every change, so a Parent can
	 * show nested rows without asking it anything over RPC.
	 */
	const publishLedger = (force = false) => {
		if (!childLedgerFile) return;
		const now = Date.now();
		if (!force && now - ledgerWrittenAt < 250) {
			// A trailing write, or the last state change could be throttled away
			// and the Parent would wait on a ledger that never says "done".
			ledgerTimer ??= setTimeout(() => {
				ledgerTimer = undefined;
				publishLedger(true);
			}, 250 - (now - ledgerWrittenAt));
			return;
		}
		ledgerWrittenAt = now;
		writeLedger(childLedgerFile, {
			taskId: childTaskId,
			depth,
			updatedAt: now,
			...(compositeTaskId ? { viewing: compositeTaskId } : {}),
			tasks: (registry?.all() ?? []).map((task) => ({
				id: task.id,
				agent: task.agent,
				name: task.name,
				state: task.state,
				startedAt: task.startedAt,
				endedAt: task.endedAt,
				tokens: (task.usage?.inputTokens ?? 0) + (task.usage?.outputTokens ?? 0),
				branch: task.worktreeBranch,
			})),
		});
	};

	const repaint = () => {
		version++;
		// A view identity is a state transition, not a timer tick. Write it at
		// once so the Parent cannot read a ledger that still describes the
		// previous Task while the child already shows a nested one.
		if (compositeTaskId !== publishedViewId) {
			publishedViewId = compositeTaskId;
			publishLedger(true);
		} else {
			publishLedger();
		}
		// A child can open or close a nested Task on its own. Follow what its
		// ledger says it is viewing instead of trusting a Parent-side guess; the
		// same sync keeps Esc aimed at the screen's Task, not its owner.
		syncViewedNested();
		widgetRepaint?.();
		attachRepaint?.();
		compositeView?.requestRepaint();
		if (activeTaskId && lastContext) {
			const task = registry?.get(activeTaskId);
			if (task) {
				const hint = childHint(lastContext, task);
				const key = hint.join("\n");
				if (key !== lastHint) {
					lastHint = key;
					lastContext.ui.setWidget("subagents-view", hint, { placement: "aboveEditor" });
				}
			}
		}
	};

	/** Spin only while something runs, so an idle Pi is not redrawn 8 times a second. */
	const setAnimation = (active: boolean) => {
		const frames = config.animation.frames;
		if (active && frames.length > 1 && !spinner) {
			spinner = setInterval(() => {
				spin += 1;
				version += 1;
				widgetRepaint?.();
				attachRepaint?.();
			}, config.animation.intervalMs);
		} else if (!active && spinner) {
			clearInterval(spinner);
			spinner = undefined;
		}
	};

	const snippet = (text: string, width: number) => truncateToWidth(text, Math.max(1, width));
	const dim = (theme: unknown, text: string) => (theme as ThemeLike).fg("dim" as never, text);

	/**
	 * Pi hands every event its own context object, so comparing a captured
	 * context by identity stops matching after the first turn. A notice belongs
	 * to the UI this process currently has; a shut-down session leaves none.
	 */
	const notify = (message: string, type: "info" | "warning" | "error" = "info") => {
		const current = lastContext;
		if (!current) return;
		try {
			current.ui.notify(message, type);
		} catch {
			// A closing TUI can tear the UI out from under a notice.
		}
	};

	/** Short label for an agent's model: the configured role when there is one. */
	const modelLabel = (name: string): string | undefined => {
		const agent = discoverAgents().find((entry) => entry.name.toLowerCase() === name.toLowerCase());
		const mapped = config.agentModels[agent?.name ?? name] ?? config.agentModels["*"];
		return mapped ?? agent?.model;
	};

	/**
	 * The models this Pi can run. The Parent's current model is included even if
	 * a stale registry snapshot has not listed it yet, so inheritance remains
	 * valid; an explicit model still has to be in the catalogue.
	 */
	const availableModels = (ctx: ExtensionContext) => {
		try {
			const models = [...(ctx.modelRegistry?.getAvailable?.() ?? [])];
			const current = ctx.model;
			if (current && !models.some((model) => model.provider === current.provider && model.id === current.id)) models.push(current);
			return models;
		} catch {
			return ctx.model ? [ctx.model] : [];
		}
	};

	/** Resolve, then validate against this Pi's models and the model's reasoning levels. */
	const checkModel = (
		ctx: ExtensionContext,
		resolution: ReturnType<typeof resolveModel>,
		reasoning: ThinkingLevel | undefined,
	) => {
		const checked = validateModelChoice(resolution, { models: availableModels(ctx), inherited: ctx.model, reasoning });
		// An inherited model is concrete for this launch when reasoning was
		// requested: pass it explicitly so the child and the resume use exactly
		// the model whose levels were validated, not a later Parent model that
		// Pi would clamp elsewhere.
		if (!checked.error && !checked.model && reasoning && ctx.model) {
			return { ...checked, model: `${ctx.model.provider}/${ctx.model.id}` };
		}
		return checked;
	};

	const resolveAgent = (name: string) => {
		const wanted = name.toLowerCase();
		return (
			discoverAgents().find((agent) => agent.name.toLowerCase() === wanted) ??
			BUILTIN_AGENTS.find((agent) => agent.name.toLowerCase() === wanted)
		);
	};

	// --------------------------------------------------------------- delivery

	const deliver = (delivery: Delivery) => {
		pi.sendMessage(
			{
				customType: RESULT_MESSAGE,
				content: delivery.content,
				display: true,
				details: {
					handle: delivery.taskId,
					agent: delivery.agent,
					name: delivery.name,
					title: delivery.title,
					state: delivery.state,
					usage: delivery.usage,
					elapsedMs: delivery.elapsedMs,
				},
			},
			// Let the current tool batch finish, but don't wait for the whole
			// parent run: it may keep making calls while waiting for this result.
			{ deliverAs: "steer", triggerTurn: true },
		);
	};

	/** Terminal Tasks are recorded so a resumed Parent can show them again. */
	const persist = (task: Readonly<Task>) => {
		pi.appendEntry(TASK_ENTRY, {
			id: task.id,
			agent: task.agent,
			name: task.name,
			title: task.title,
			prompt: task.prompt,
			state: task.state,
			createdAt: task.createdAt,
			startedAt: task.startedAt,
			endedAt: task.endedAt,
			answer: task.answer,
			error: task.error,
			partial: task.partial,
			sessionFile: task.sessionFile,
			usage: task.usage,
			model: task.model,
			requestedModel: task.requestedModel,
			reasoning: task.reasoning,
		});
	};

	// ---------------------------------------------------------------- dialogs

	let dialogQueue: Promise<unknown> = Promise.resolve();
	/** A forwarded child dialog owns the keyboard until it is answered. */
	let dialogDepth = 0;

	const forwardDialog = (request: DialogRequest, agentName: string): Promise<DialogResponse> => {
		const ctx = lastContext;
		if (!ctx) return Promise.resolve({ cancelled: true });

		const title = `Subagent ${agentName}: ${request.title ?? request.method}`;
		const run = async (): Promise<DialogResponse> => {
			switch (request.method) {
				case "select": {
					const value = await ctx.ui.select(title, request.options ?? []);
					return value === undefined ? { cancelled: true } : { value };
				}
				case "confirm":
					return { confirmed: await ctx.ui.confirm(title, request.message ?? "") };
				case "input": {
					const value = await ctx.ui.input(title, request.placeholder);
					return value === undefined ? { cancelled: true } : { value };
				}
				case "editor": {
					const value = await ctx.ui.editor(title, request.prefill);
					return value === undefined ? { cancelled: true } : { value };
				}
			}
		};

		// One dialog at a time, or two children asking at once would interleave.
		const guarded = async (): Promise<DialogResponse> => {
			dialogDepth += 1;
			try {
				return await run();
			} finally {
				dialogDepth -= 1;
			}
		};
		const next = dialogQueue.then(guarded, guarded);
		dialogQueue = next.catch(() => undefined);
		return next;
	};

	// --------------------------------------------------------------- registry

	/**
	 * PTY is the default transport, but only the interactive TUI can hand over a
	 * terminal. The optional native dependencies are probed once per Parent
	 * session; when they or the TUI are unavailable the Task still runs over
	 * RPC, with its transcript reconstructed from the event stream.
	 */
	const createLauncher = (ctx: ExtensionContext) => {
		if (config.transport === "pty" && ctx.mode === "tui") {
			if (!ptyRuntime && !ptyProbeDone) {
				ptyProbeDone = true;
				const created = createPtyRuntime({
					parentModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
					projectTrust: projectTrustOf(ctx),
					cols: process.stdout.columns ?? 120,
					rows: process.stdout.rows ?? 40,
				});
				if ("error" in created) {
					ctx.ui.notify(`${created.error} Using RPC instead.`, "warning");
				} else {
					ptyRuntime = created.runtime;
				}
			}
			if (ptyRuntime) return ptyRuntime.launcher;
		}
		return createRpcLauncher({
			parentModel: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
			onDialog: forwardDialog,
		});
	};

	/**
	 * The Parent has already resolved project trust for this working tree. A PTY
	 * child cannot show that prompt on a visible terminal, so pass the decision
	 * down instead of letting startup block on an invisible dialog.
	 */
	const projectTrustOf = (ctx: ExtensionContext): boolean | undefined => {
		try {
			return ctx.isProjectTrusted();
		} catch {
			return undefined;
		}
	};

	const ensureRegistry = (ctx: ExtensionContext): TaskRegistry => {
		lastContext = ctx;
		if (registry) return registry;

		// Pi's session directory for this Parent, including when it is ephemeral.
		const sessionFileDir = ctx.sessionManager.getSessionDir() || SessionManager.create(ctx.cwd).getSessionDir();
		const supportDir = path.join(sessionFileDir, "subagents");
		sessionGuardFile = sessionGuardManifestPath(supportDir);
		sessionGuardSignature = "";
		registry = new TaskRegistry({
			concurrency: config.concurrency,
			messageMode: config.messageMode,
			maxTokensPerTask: config.maxTokensPerTask,
			resolveModel: (agent, requested, reasoning) => {
				const current = lastContext ?? ctx;
				return checkModel(current, resolveModel(agent.name, agent.model, config, requested), reasoning);
			},
			resolveLimits: (agent) => resolveLimits(agent, config.agentLimits[agent.name] ?? config.agentLimits["*"], ctx.cwd),
			createEnvironment: (task, agent) => environmentFor(ctx, task, agent),
			resolveAgent,
			// Support files stay in a nested folder; session files go directly into
			// the Parent's session directory, where Pi's /resume lists them.
			sessionDir: (sessionDir = supportDir),
			sessionFileDir,
			parentSessionFile: ctx.sessionManager.getSessionFile(),
			canResume: (file) => isSessionInitialized(file),
			onSessionPrepared: (taskId, file) => {
				preparedSessionFiles.set(taskId, file);
				refreshSessionGuard();
			},
			resumeProblem: (file, taskId) => {
				const issue = sessionOwnershipIssue({
					source: file,
					sessionDir: sessionFileDir,
					parentSessionFile: ctx.sessionManager.getSessionFile(),
					taskId,
				});
				return issue ? ownershipIssueMessage(issue) : undefined;
			},
			cwd: ctx.cwd,
			launcher: createLauncher(ctx),
			onUpdate: (changed) => {
				// The child's reported file is now authoritative; the prepared
				// placeholder is no longer needed for the live manifest.
				if (changed?.sessionFile) preparedSessionFiles.delete(changed.id);
				// A repaint is cheap; rebuilding the attached transcript is not. Only
				// invalidate it for the Task being viewed (or an adopt, which has none).
				if (!changed || changed.id === activeTaskId) transcriptRevision++;
				// The inline view only represents a live Task. Once it settles, the
				// child no longer owns a Task; holding its screen open would strand
				// the Parent's delivery and leave the view looking frozen.
				if (shouldCloseInlineView(compositeTaskId, changed)) {
					compositeClose?.("exit");
				}
				selection.index(selectionKeys());
				refreshSessionGuard();
				repaint();
				setAnimation((registry?.active() ?? []).some((task) => task.state === "running"));
			},
			onDelivery: deliver,
			onTerminal: (task) => {
				preparedSessionFiles.delete(task.id);
				persist(task);
				// While a handoff is attached the runtime defers the stop until the
				// view returns, so the child is never killed under the user.
				ptyRuntime?.release(task.id);
			},
			newId: () => `sa-${randomSuffix()}`,
		});
		refreshSessionGuard();
		return registry;
	};

	/**
	 * Sessions a live, held, or reopened child still writes. The Parent shares
	 * its session directory with them, so its own `/resume` can select one.
	 * A running or queued Task covers RPC children; an alive terminal covers a
	 * PTY child held across settlement; an alive viewer covers a finished Task
	 * reopened in a real Pi TUI. Prepared files close the pre-spawn window.
	 */
	const busyChildSessionFiles = (): string[] => {
		const files = new Set<string>();
		const add = (file: string | undefined) => {
			if (file) files.add(file);
		};
		for (const task of registry?.all() ?? []) {
			if (task.state === "running" || task.state === "queued") add(task.sessionFile);
			if (ptyRuntime?.terminalFor(task.id)?.alive) add(task.sessionFile);
			if (ptyRuntime?.reopenedFor(task.id)?.alive) add(task.sessionFile);
		}
		for (const file of preparedSessionFiles.values()) add(file);
		return [...files];
	};

	/** Worktrees are opt-in per agent or per Task, and always subject to the kill switch. */
	const environmentFor = (ctx: ExtensionContext, task: Readonly<Task>, agent: AgentDefinition): TaskEnvironment => {
		const wanted = task.isolate ?? agent.worktree;
		if (!wanted || !config.worktree.enabled) return inheritEnvironment(ctx.cwd);
		if (!isGitRepo(ctx.cwd)) {
			// An agent's own preference may fall back; an explicit request may not.
			if (task.isolate === true) throw new Error(`Worktree isolation was requested, but ${ctx.cwd} is not a git repository.`);
			return inheritEnvironment(ctx.cwd, ["Ran in the parent directory: not a git repository."]);
		}
		return worktreeEnvironment({
			cwd: ctx.cwd,
			taskId: task.id,
			title: task.name || task.title,
			sessionFile: task.sessionFile,
			cleanup: config.worktree.cleanup,
			root: config.worktree.dir,
		});
	};

	const visibleRows = () => {
		const rows = registry?.rows() ?? [];
		const viewedId = activeTaskId ?? compositeTaskId;
		const viewed = viewedId ? registry?.get(viewedId) : undefined;
		return viewed && !rows.some((row) => row.kind === "task" && row.task.id === viewed.id)
			? [...rows, { kind: "task" as const, task: viewed }]
			: rows;
	};

	/** A child's Tasks, read from the ledger it publishes. */
	const nestedFor = (task: Task): LedgerTask[] => {
		if (!sessionDir) return [];
		const ledger = ledgers.get(ledgerPath(sessionDir, task.id));
		const kids = ledger?.tasks ?? [];
		const live = kids.filter((kid) => kid.state === "running" || kid.state === "queued");
		// A finished nested Task is offered only while its owner is alive: the
		// owner holds the registry and session file, so it is the only thing that
		// can resume one. Once it has finished, there is no route to that session.
		const holderLive = task.state === "running" || task.state === "queued";
		const finished = holderLive
			? kids.filter((kid) => kid.state !== "running" && kid.state !== "queued")
			: [];
		const shown = [...live, ...finished].slice(0, 4);
		// A child can open any of its Tasks from its own /agents picker. Keep the
		// viewed one addressable even when it is not in the first four rows.
		const viewed = holderLive ? ledgerView(ledger) : { known: true, id: undefined };
		if (viewed.id && !shown.some((kid) => kid.id === viewed.id)) {
			const viewedTask = kids.find((kid) => kid.id === viewed.id);
			if (viewedTask) shown.splice(Math.max(0, shown.length - 1), 1, viewedTask);
		}
		return shown;
	};

	/** Nested rows are drawn from a child's ledger; their transcript lives in that child. */
	const nestedRow = (kid: LedgerTask): Task => ({
		id: kid.id,
		agent: kid.agent,
		name: kid.name,
		title: kid.name,
		prompt: "",
		state: kid.state,
		createdAt: kid.startedAt ?? Date.now(),
		startedAt: kid.startedAt,
		endedAt: kid.endedAt,
		usage: { inputTokens: kid.tokens ?? 0, outputTokens: 0 },
		worktreeBranch: kid.branch,
		transcript: [],
	});

	/**
	 * Adopt the nested Task the composed child says it is showing.
	 *
	 * The child owns that view: it can open a nested Task from its own /agents
	 * picker, which never passes through a Parent route. Its ledger is therefore
	 * the shared truth for both the active row and which Task Esc may stop. A
	 * missing ledger is not evidence that nothing is open, so the last known id
	 * is kept until the child publishes one.
	 */
	const syncViewedNested = (): { id?: string; task?: LedgerTask } | undefined => {
		const holderId = compositeTaskId;
		if (!holderId || !sessionDir) return undefined;
		const holder = registry?.get(holderId);
		if (!holder) return undefined;
		const view = ledgerView(ledgers.get(ledgerPath(sessionDir, holder.id)));
		if (!view.known) return undefined;

		const live = view.id && isLiveLedgerTask(view.task) ? view : undefined;
		const previous = compositeNestedId;
		if (live?.id) {
			compositeNestedId = live.id;
			if (navMode && previous && previous !== live.id) {
				const ids = selectionKeys();
				if (ids[selection.index(ids) - 1] === nestedTargetKey(holderId, previous)) {
					selection.view(nestedTargetKey(holderId, live.id), ids);
				}
			}
		} else if (previous) {
			compositeNestedId = undefined;
			if (navMode) selection.view(holderId, selectionKeys());
		}
		return view.id ? { id: view.id, task: view.task } : undefined;
	};

	/** One selectable Agent List row, including nested Tasks owned by a child. */
	interface ListTarget {
		key: string;
		task: Task;
		depth: number;
		/** The direct Task whose child owns this nested row. */
		holder?: Task;
	}

	const listTargets = (): ListTarget[] => {
		const targets: ListTarget[] = [];
		for (const row of visibleRows()) {
			if (row.kind !== "task") continue;
			targets.push({ key: row.task.id, task: row.task, depth: 0 });
			for (const kid of nestedFor(row.task)) {
				targets.push({
					key: nestedTargetKey(row.task.id, kid.id),
					task: nestedRow(kid),
					depth: 1,
					holder: row.task,
				});
			}
		}
		return targets;
	};
	const selectionKeys = () => listTargets().map((target) => target.key);
	const activeSelectionKey = (): string | undefined =>
		compositeNestedId && compositeTaskId
			? nestedTargetKey(compositeTaskId, compositeNestedId)
			: activeTaskId ?? compositeTaskId;

	const clampSelection = (): number => selection.index(selectionKeys());
	const selectViewed = () => selection.view(activeSelectionKey(), selectionKeys());
	const moveSelection = (direction: number) => {
		const ids = selectionKeys();
		selection.select(selection.index(ids) + direction, ids);
	};

	const selectedTarget = (): ListTarget | undefined => listTargets()[clampSelection() - 1];
	const selectedTask = (): Task | undefined => selectedTarget()?.task;

	/**
	 * A selected finished nested row that its owner can still resume.
	 *
	 * The owner must be alive: it owns the nested registry and session file, and
	 * once it has finished there is no route to that session from the root. The
	 * root never adopts the Task, so a missing owner is a refusal, not a launch.
	 */
	const nestedResumeTarget = (target: ListTarget | undefined): { holder: Task; task: Task } | undefined => {
		const holder = target?.holder;
		const task = target?.task;
		if (!holder || !task) return undefined;
		if (task.state === "running" || task.state === "queued") return undefined;
		if (holder.state !== "running" && holder.state !== "queued") return undefined;
		return { holder, task };
	};

	// ------------------------------------------------------------------ view

	const syncWidget = (ctx: ExtensionContext) => {
		lastContext = ctx;
		const hasTasks = (registry?.active().length ?? 0) > 0;
		// The widget stays mounted even with no rows: it owns the TUI handle the
		// transcript swap needs, and /agents can attach with nothing running.
		if (!hasTasks) ctx.ui.setStatus("subagents", undefined);
		setAnimation((registry?.active() ?? []).some((task) => task.state === "running"));
		if (hasTasks && !clock) clock = setInterval(() => { if (registry?.active().length) repaint(); }, 1000);
		if (!hasTasks && clock) { clearInterval(clock); clock = undefined; }

		if (!widgetInstalled) {
			ctx.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					const toolDefinitions: Record<string, ReturnType<typeof createBashToolDefinition> | ReturnType<typeof createReadToolDefinition> | ReturnType<typeof createEditToolDefinition> | ReturnType<typeof createWriteToolDefinition> | ReturnType<typeof createFindToolDefinition> | ReturnType<typeof createGrepToolDefinition> | ReturnType<typeof createLsToolDefinition>> = {
						bash: createBashToolDefinition(ctx.cwd), read: createReadToolDefinition(ctx.cwd), edit: createEditToolDefinition(ctx.cwd), write: createWriteToolDefinition(ctx.cwd), find: createFindToolDefinition(ctx.cwd), grep: createGrepToolDefinition(ctx.cwd), ls: createLsToolDefinition(ctx.cwd),
					};
					let cachedWidth = -1;
					let cachedVersion = -1;
					let cachedSelection = -1;
					let cachedFocused = false;
					let cachedHover: string | null = null;
					let cachedLines: readonly string[] = [];
					let hoverRow: string | null = null;
					let hitMap: Array<string | null> = [];
					widgetRepaint = () => tui.requestRender();

					const selector: Component = {
						render(width: number): readonly string[] {
							if (!screenSwap) {
								const line = (text: string): Component => ({
									render: (w: number) => [truncateToWidth(text, w)],
									invalidate() {},
								});

								const buildBody = (task: Task, expanded: boolean): Container => {
									const container = new Container();
									if (task.transcriptMissing) {
										container.addChild(line(theme.fg("warning", "Transcript file is missing; nothing to show.")));
										return container;
									}
									if (task.state === "queued") container.addChild(line(theme.fg("dim", "Queued; it starts when a slot frees up.")));
									if (task.transcript.length === 0 && task.state !== "queued") {
										container.addChild(line(theme.fg("dim", "Waiting for output…")));
									}

									for (const item of task.transcript) {
										if (item.kind === "prompt" || item.kind === "steering") {
											container.addChild(line(theme.fg("dim", item.kind === "prompt" ? "From main" : "From you")));
											// Pi's own component, so the block matches the Parent exactly.
											container.addChild(new UserMessageComponent(item.text, getMarkdownTheme(), outputPad()));
											continue;
										}
										if (item.kind === "assistant") {
											container.addChild(new Markdown(item.text, outputPad(), 0, getMarkdownTheme()));
											container.addChild(new Spacer(1));
											continue;
										}
										if (item.kind === "tool" && item.toolName) {
											const tool = new ToolExecutionComponent(
												item.toolName,
												item.toolCallId ?? "",
												item.toolArgs ?? {},
												{ outputPad: outputPad() },
												toolDefinitions[item.toolName],
												tui,
												ctx.cwd,
											);
											tool.markExecutionStarted();
											tool.setArgsComplete();
											if (item.toolResult) tool.updateResult(item.toolResult, item.toolPartial);
											tool.setExpanded(expanded);
											container.addChild(tool);
											continue;
										}
										container.addChild(line(theme.fg("warning", item.text)));
									}

									if (task.state === "failed" && task.error) {
										container.addChild(line(theme.fg("error", `Error: ${task.error}`)));
									}
									const usage = usageLine(task.usage);
									if (usage && task.state !== "running") {
										container.addChild(new Spacer(1));
										container.addChild(line(theme.fg("dim", usage)));
									}
									return container;
								};

								const transcript = createAttachedTranscript({
									getTask: () => (activeTaskId ? registry?.get(activeTaskId) : undefined),
									getExpanded: () => ctx.ui.getToolsExpanded(),
									getRevision: () => transcriptRevision,
									env: () => renderEnv(theme),
									buildBody,
									spin: () => spin,
									glyphs: config.glyphs,
									frames: config.animation.frames,
								});
								screenSwap = createScreenSwap(tui, selector, transcript);
							}
							if (embeddedListHidden) {
								cachedWidth = -1;
								cachedLines = [];
								hitMap = [];
								return cachedLines;
							}
							const focused = navMode;
							const current = clampSelection();
							if (
								width === cachedWidth &&
								version === cachedVersion &&
								current === cachedSelection &&
								focused === cachedFocused &&
								hoverRow === cachedHover
							) {
								return cachedLines;
							}
							cachedWidth = width;
							cachedVersion = version;
							cachedSelection = current;
							cachedFocused = focused;
							cachedHover = hoverRow;

							const rows: AgentRow[] = [];
							const mainRow = visibleRows().find((row) => row.kind === "main");
							if (mainRow && mainRow.kind === "main") {
								rows.push({ kind: "main", selected: focused && current === 0, active: !activeTaskId && !compositeTaskId, hovered: hoverRow === "main" });
							}
							listTargets().forEach((target, index) => {
								const selected = focused && current === index + 1;
								const nested = target.depth > 0;
								const active = nested
									? compositeTaskId === target.holder?.id && compositeNestedId === target.task.id
									: (activeTaskId === target.task.id || compositeTaskId === target.task.id) && !compositeNestedId;
								rows.push({
									kind: "task",
									task: target.task,
									selected,
									active,
									hovered: hoverRow === target.key,
									hitId: target.key,
									depth: target.depth,
									descendants: nested ? undefined : nestedFor(target.task).length,
								});
							});
							const layout = agentListLayout(rows, {
								width,
								now: Date.now(),
								maxRows: config.maxRows,
								env: renderEnv(theme),
								spin,
								glyphs: config.glyphs,
								frames: config.animation.frames,
							});
							const lines = [...layout.lines];
							hitMap = [...layout.hit];
							if (lines.length > 0) {
								const active = (registry?.all() ?? []).filter((task) => task.state === "running" || task.state === "queued").length;
								const viewedId = compositeTaskId ?? activeTaskId;
								const childOpen = viewedId !== undefined;
								const focusedTask = focused ? selectedTask() : viewedId ? registry?.get(viewedId) : undefined;
								const hint = agentListHint({
									focused,
									childOpen,
									childFocused: childOpen && !focused,
									liveSelection: focusedTask?.state === "running" || focusedTask?.state === "queued",
									resumeSelection: focused && nestedResumeTarget(selectedTarget()) !== undefined,
									activeCount: active,
								});
								if (hint) {
									lines.unshift(snippet(dim(theme, `  ${hint}`), width));
									hitMap.unshift(null);
								}
							}
							cachedLines = lines;
							return lines;
						},
						invalidate() {
							cachedWidth = -1;
						},
						handleMouse(event: { type: string; y: number; wheelDelta?: number }) {
							const rowId = hitMap[event.y] ?? null;

							if (event.type === "move") {
								if (rowId !== hoverRow) {
									hoverRow = rowId;
									repaint();
								}
								return { handled: true };
							}

							if (event.type === "click") {
								const ctx = lastContext;
								if (!ctx) return { handled: true };
								if (rowId === "main") returnToMain(ctx);
								else if (rowId) {
									const target = listTargets().find((entry) => entry.key === rowId);
									if (target) {
										navMode = true;
										selection.view(target.key, selectionKeys());
										openSelected(ctx, target);
									}
								}
								return { handled: true };
							}

							if (event.type === "wheel") {
								const direction = (event.wheelDelta ?? 0) < 0 ? -1 : 1;
								if (!navMode) selectViewed();
								moveSelection(direction);
								navMode = true;
								repaint();
								return { handled: true };
							}

							return undefined;
						},
					};
					return selector;
				},
				{ placement: "belowEditor" },
			);
			widgetInstalled = true;
		}
		repaint();
	};

	const focusList = (ctx: ExtensionContext) => {
		lastContext = ctx;
		// A composed child's list is hidden below its Parent's list. Focusing it
		// would let an invisible widget consume keys meant for the child's view.
		if (embeddedListHidden) return;
		if (!registry || (registry.active().length === 0 && !activeTaskId && !compositeTaskId)) {
			ctx.ui.notify("No subagents running. Use /agents to open a finished one.", "info");
			return;
		}
		navMode = true;
		selectViewed();
		repaint();
	};

	/** Pi's footer reports the Parent's model and context, so it is hidden while a child is shown. */
	const tintEditor = (ctx: ExtensionContext) => {
		if (restoreEditor) return;
		const previous = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor = previous?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			(editor as unknown as { borderColor: (text: string) => string }).borderColor = (text) =>
				(theme as unknown as ThemeLike).fg("borderAccent" as never, text);
			return editor;
		});
		restoreEditor = () => {
			ctx.ui.setEditorComponent(previous);
			restoreEditor = undefined;
		};
	};

	const childHint = (ctx: ExtensionContext, task: Task): string[] => {
		const running = task.state === "running" || task.state === "queued";
		const label = running ? `@${agentLabel(task.agent)}` : `${agentLabel(task.agent)} finished`;
		const suffix = running ? "↓ manage · esc stop" : "↓ manage · esc main";
		return [ctx.ui.theme.fg("dim", `${label} · ${suffix}`)];
	};

	/** Ask a composed child to hide or draw its own Agent List. */
	const setChildAgentListVisible = async (holderId: string, visible: boolean): Promise<void> => {
		if (!ptyRuntime) return;
		try {
			await ptyRuntime.control(holderId, { type: "embedded_list", visible });
		} catch {
			// The child may have settled while the Parent was leaving its view.
		}
	};

	/** Run nested view changes in order for one owner. */
	const queueNestedControl = <T>(holderId: string, operation: () => Promise<T>): Promise<T> => {
		const previous = nestedControlQueues.get(holderId) ?? Promise.resolve();
		const next = previous.catch(() => undefined).then(operation);
		const tracked = next.finally(() => {
			if (nestedControlQueues.get(holderId) === tracked) nestedControlQueues.delete(holderId);
		});
		nestedControlQueues.set(holderId, tracked);
		return next;
	};

	/**
	 * Route the Parent's selection into the child that owns a nested Task.
	 *
	 * The Parent never owns that grandchild PTY. It asks the child's own
	 * pi-attach UI to open the nested Task; the child's screen is already being
	 * mirrored here, so the grandchild then appears in this same composite.
	 */
	const routeToNestedNow = async (ctx: ExtensionContext, holderId: string, nestedId: string): Promise<void> => {
		if (!ptyRuntime) return;
		try {
			await setChildAgentListVisible(holderId, false);
			if (compositeTaskId !== holderId) return;
			await ptyRuntime.control(holderId, { type: "nested_attach", taskId: nestedId });
			if (compositeTaskId !== holderId) {
				await ptyRuntime.control(holderId, { type: "nested_detach" }).catch(() => undefined);
				return;
			}
			compositeNestedId = nestedId;
			pendingNestedRoute = undefined;
			selection.view(nestedTargetKey(holderId, nestedId), selectionKeys());
			navMode = true;
			repaint();
		} catch (error) {
			compositeNestedId = undefined;
			notify(`Could not open the nested Subagent: ${error instanceof Error ? error.message : String(error)}`, "error");
			repaint();
		}
	};

	const routeToNested = (ctx: ExtensionContext, holderId: string, nestedId: string): Promise<void> =>
		queueNestedControl(holderId, () => routeToNestedNow(ctx, holderId, nestedId));

	/** Close the nested view a composed child opened, leaving that Task running. */
	const detachNested = async (holderId: string): Promise<void> => {
		if (!ptyRuntime) return;
		await queueNestedControl(holderId, async () => {
			try {
				await ptyRuntime!.control(holderId, { type: "nested_detach" });
			} catch {
				// The nested view may already have closed because the Task settled.
			}
			if (compositeTaskId === holderId) {
				compositeNestedId = undefined;
				selection.view(holderId, selectionKeys());
				repaint();
			}
		});
	};

	/** Stop the nested Task through its owner; never stop the owner by mistake. */
	const stopNested = async (ctx: ExtensionContext, holderId: string, nestedId: string): Promise<void> => {
		if (!ptyRuntime) {
			notify("Nested Tasks can be stopped only when the PTY transport is in use.", "warning");
			return;
		}
		await queueNestedControl(holderId, async () => {
			try {
				await ptyRuntime!.control(holderId, { type: "nested_stop", taskId: nestedId });
			} catch (error) {
				notify(`Could not stop the nested Subagent: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			repaint();
		});
	};

	/**
	 * Resume a finished nested Task from the root.
	 *
	 * The root never launches it. The child that spawned it holds the nested
	 * registry, session file, model and worktree, so the fresh instruction is
	 * routed there over the control socket and the Task continues in the exact
	 * session it recorded, at its own depth. The dialog names the destination, so
	 * an instruction meant for the nested Task is not mistaken for a message to
	 * the child that owns it.
	 */
	const resumeNested = async (ctx: ExtensionContext, target: ListTarget): Promise<void> => {
		const holder = target.holder;
		if (!holder) return;
		const nestedLabel = `${agentLabel(target.task.agent)} · ${target.task.name || target.task.title}`;
		const ownerLabel = `${agentLabel(holder.agent)} · ${holder.name || holder.title}`;
		if (!ptyRuntime) {
			notify("Resuming a nested Subagent needs the PTY transport.", "warning");
			return;
		}
		if (nestedResumeTarget(target) === undefined) {
			// The row changed between the key press and here: a resumed Task is live
			// again, or its owner has settled. Either way there is no target left.
			notify(`${nestedLabel} is no longer waiting to be resumed.`, "warning");
			return;
		}
		const message = await (lastContext ?? ctx).ui.input(
			`Resume ${nestedLabel} in its own session, through ${ownerLabel}`,
			"Fresh instruction for the nested Subagent. It keeps its model, depth and working directory.",
		);
		if (message === undefined) return;
		if (!message.trim()) {
			notify(`The instruction was empty; ${nestedLabel} was not resumed.`, "warning");
			return;
		}
		await queueNestedControl(holder.id, async () => {
			// The dialog is modal, so the owner can settle while it is open. Once it
			// has, the nested Task is unreachable and must not be adopted here.
			const owner = registry?.get(holder.id);
			if (!owner || (owner.state !== "running" && owner.state !== "queued")) {
				notify(`${ownerLabel} has finished, so ${nestedLabel} cannot be resumed from here.`, "warning");
				repaint();
				return;
			}
			try {
				await ptyRuntime!.control(holder.id, { type: "nested_resume", taskId: target.task.id, message });
				notify(`Resumed ${nestedLabel} through ${ownerLabel}; its answer arrives in that Subagent's session.`);
			} catch (error) {
				notify(`Could not resume ${nestedLabel}: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
			repaint();
		});
	};

	const endNestedCompositeNow = async (holderId: string): Promise<void> => {
		if (!ptyRuntime) return;
		try {
			await ptyRuntime.control(holderId, { type: "nested_detach" });
		} catch {
			// A settled child has already closed its nested view.
		}
		await setChildAgentListVisible(holderId, true);
	};

	/** Restore the child's own Agent List when the Parent stops composing it. */
	const endNestedComposite = (holderId: string): Promise<void> =>
		queueNestedControl(holderId, () => endNestedCompositeNow(holderId));

	const beginNestedCompositeNow = async (ctx: ExtensionContext, holderId: string): Promise<void> => {
		if (!ptyRuntime) return;
		const requested = pendingNestedRoute?.holderId === holderId ? pendingNestedRoute.taskId : undefined;
		pendingNestedRoute = undefined;
		await setChildAgentListVisible(holderId, false);
		if (compositeTaskId !== holderId) return;
		if (requested) {
			await routeToNestedNow(ctx, holderId, requested);
			return;
		}
		// Attaching the owner directly must not inherit a nested view left from
		// an earlier visit.
		try {
			await ptyRuntime.control(holderId, { type: "nested_detach" });
		} catch {
			// No nested view was open.
		}
		compositeNestedId = undefined;
		repaint();
	};

	const beginNestedComposite = (ctx: ExtensionContext, holderId: string): Promise<void> =>
		queueNestedControl(holderId, () => beginNestedCompositeNow(ctx, holderId));

	/**
	 * Present one PTY session inside the Parent TUI.
	 *
	 * The inline composite view is preferred: it takes the whole area the
	 * Parent uses for its conversation and editor, keeps the Agent List below,
	 * and forwards keys to the child. When the session's mirror cannot expose
	 * cells, or the host layout cannot be swapped, the same session falls back
	 * to the full-screen handoff; neither path creates a second child or takes
	 * ownership of the Task away from the runtime.
	 */
	const showChildSession = async (
		ctx: ExtensionContext,
		session: PtySessionLike,
		task: Task,
		options: { live?: boolean } = {},
	): Promise<{ reason: string; failure?: string }> => {
		let failure: string | undefined;
		let reason = "error";
		let swapped = false;
		let compositeOpened = false;
		const generation = attachGeneration;
		compositeTaskId = task.id;
		compositeNestedId = undefined;
		selection.view(task.id, selectionKeys());
		repaint();
		try {
			reason = await ctx.ui.custom<string>((tui, _theme, _keybindings, done) => {
				let finished = false;
				const finish = (value: string) => {
					if (finished) return;
					finished = true;
					done(value);
				};
				// The composite claims the whole chat area and hides the Parent's
				// document chrome; the screen-swap adapter also releases fullscreen
				// Pi's reserved transcript row when that chrome is hidden.
				if (PtyCompositeView.supported(session) && screenSwap?.activateWith(EMPTY_COMPONENT, { hideDocumentChrome: true })) {
					swapped = true;
					try {
						const view = new PtyCompositeView({
							session,
							tui,
							rows: (width) =>
								compositeChildRows(
									Math.max(0, Math.floor(Number(tui.terminal?.rows) || 30)),
									compositeReservedRows(tui, width),
								),
							onNavigate: (direction) => {
								// Up/Down in the child view hand the arrows to the Agent List:
								// the selection moves, Enter opens the chosen Task, and Esc
								// returns the arrows to the child. Switching is never implicit.
								moveSelection(direction);
								navMode = true;
								repaint();
							},
							// Only shadow the child's arrows while the list really owns them.
							// A child picker, editor or autocomplete owns Up/Down when the
							// list is blurred; stealing them there made the Parent list move
							// behind /agents, /resume and every other child menu.
							navigationActive: () => navMode,
							onExit: (exit: CompositeExitReason) => finish(exit),
							onError: (error) => {
								failure = error instanceof Error ? error.message : String(error);
							},
						});
						compositeView = view;
						compositeClose = (exit = "key") => finish(exit);
						compositeOpened = true;
						if (pendingInlineClose === generation) {
							compositeClose("switch");
						} else {
							// Claude keeps its agent list focused after entering a child.
							// Esc therefore blurs the list first; only a second Esc, with the
							// child focused, is the destructive stop.
							navMode = true;
							repaint();
							if (options.live) void beginNestedComposite(ctx, task.id);
						}
						return view;
					} catch (error) {
						// A session that advertised frames but could not build the view
						// still has a safe path: take the terminal instead. Undo the
						// transcript swap first, or the handoff would draw into a blank
						// document. If that path fails, its own onError reports the real
						// problem; do not label a successful handoff as a failed composite.
						screenSwap?.restore();
						swapped = false;
						void error;
					}
				}
				const view = new PtyAttachView({
					session,
					tui,
					stdin: process.stdin,
					stdout: process.stdout,
					onDetach: (detached) => {
						// The view is disposed in `finally`; clearing the handoff here
						// would make that cleanup miss it and leak its subscriptions.
						finish(detached);
					},
					onError: (error) => {
						failure = error instanceof Error ? error.message : String(error);
					},
				});
				handoffView = view;
				void view.attach().catch((error: unknown) => {
					failure = error instanceof Error ? error.message : String(error);
					view.dispose();
					finish("error");
				});
				return view;
			});
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		} finally {
			compositeView?.dispose();
			compositeView = undefined;
			compositeClose = undefined;
			if (swapped) screenSwap?.restore();
			handoffView?.dispose();
			handoffView = undefined;
			if (compositeOpened && options.live) void endNestedComposite(task.id);
			if (pendingNestedRoute?.holderId === task.id) pendingNestedRoute = undefined;
			compositeTaskId = undefined;
			compositeNestedId = undefined;
			navMode = false;
			repaint();
		}
		return { reason, failure };
	};

	/**
	 * Show a live Task. The child keeps running and the runtime keeps ownership;
	 * Ctrl-] returns to the Parent without stopping anything, while Esc follows
	 * Claude's stop semantics (guarded by the child's own dialogs).
	 *
	 * `busy` means another view owns the terminal; the caller must not fall back
	 * to the transcript view, or two views would fight over one TTY.
	 */
	const attachLiveTerminal = async (ctx: ExtensionContext, task: Task): Promise<"attached" | "busy" | "unavailable"> => {
		const reserved = terminalHandoff.reserve(task.id);
		if (reserved !== "reserved") return reserved;
		const session = ptyRuntime!.terminalFor(task.id);
		if (!session) {
			terminalHandoff.finish(task.id);
			return "unavailable";
		}

		let outcome: { reason: string; failure?: string } = { reason: "error" };
		try {
			outcome = await showChildSession(ctx, session, task, { live: true });
		} finally {
			// Releases the hold, and the mirror too if the Task finished (or its
			// child exited) while the view owned the screen.
			terminalHandoff.finish(task.id);
			repaint();
		}

		// A session shutdown can end the handoff; do not paint into a closed TUI.
		if (lastContext !== ctx) return "attached";
		const live = registry?.get(task.id);
		const running = live?.state === "running" || live?.state === "queued";
		if (outcome.failure) ctx.ui.notify(`PTY view failed: ${outcome.failure}`, "error");
		else if (outcome.reason === "switch") {
			// Selecting another Task closes this view and opens the next one; that
			// is not a detach the user needs to be told about.
		} else if (outcome.reason === "exit" || !running) {
			ctx.ui.notify(`${agentLabel(task.agent)} ${live?.state === "stopped" ? "stopped" : "finished"}.`, "info");
		} else ctx.ui.notify(`Detached from ${agentLabel(task.agent)}; it keeps running.`, "info");
		return "attached";
	};

	/**
	 * Reopen a finished Task's session in a real Pi TUI. No Task is created and
	 * no event is replayed: this is a fresh interactive `pi --session <file>`.
	 * The viewer is closed before the Parent resumes, so a later `Enter` can
	 * resume the Task through the normal launcher with one writer at a time.
	 */
	const attachFinishedTerminal = async (ctx: ExtensionContext, task: Task): Promise<"attached" | "busy" | "unavailable"> => {
		if (!task.sessionFile) return "unavailable";
		const reserved = terminalHandoff.reserveFinished(task.id);
		if (reserved !== "reserved") return reserved;

		let viewer: { session: PtySessionLike; close(): Promise<void> } | undefined;
		let opened = false;
		let failure: string | undefined;
		let reason = "error";
		try {
			const result = await ptyRuntime!.reopen(task.id, task.sessionFile, { cwd: ctx.cwd, guardDir: sessionDir });
			if ("error" in result) {
				failure = result.error;
				if (lastContext === ctx) ctx.ui.notify(`Could not reopen the real Pi TUI: ${failure}`, "warning");
				return "unavailable";
			}
			viewer = result.reopened;
			opened = true;
			const outcome = await showChildSession(ctx, viewer.session, task);
			reason = outcome.reason;
			failure = outcome.failure;
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error);
		} finally {
			// Wait for the viewer process to exit before the Parent can take input
			// again. Resuming while it is still alive would open the same session
			// file twice, and the two Pi processes would append to one transcript.
			if (viewer) await viewer.close();
			terminalHandoff.finish(task.id);
			repaint();
		}

		if (!opened) {
			if (failure && lastContext === ctx) ctx.ui.notify(`Could not reopen the real Pi TUI: ${failure}`, "warning");
			return "unavailable";
		}
		// A session shutdown can end the handoff; do not paint into a closed TUI.
		if (lastContext !== ctx) return "attached";
		if (failure) ctx.ui.notify(`Real Pi TUI failed: ${failure}`, "error");
		else if (reason === "exit") ctx.ui.notify(`${agentLabel(task.agent)} closed.`, "info");
		else if (reason !== "switch") ctx.ui.notify(`Closed the real Pi TUI for ${agentLabel(task.agent)}.`, "info");
		return "attached";
	};

	const attachTerminal = async (ctx: ExtensionContext, task: Task): Promise<"attached" | "busy" | "unavailable"> => {
		if (!config.handoff || !ptyRuntime || ctx.mode !== "tui") return "unavailable";
		// The transcript view is parent-side; switching it is not a handoff.
		if (activeTaskId) return "unavailable";
		if (!process.stdin.isTTY || !process.stdout.isTTY) return "unavailable";
		if (terminalHandoff.busy) return "busy";
		const live = task.state === "running" || task.state === "queued";
		return live ? attachLiveTerminal(ctx, task) : attachFinishedTerminal(ctx, task);
	};

	/** Switch between inline children without taking the terminal away from the Parent. */
	const attachSwitch = new AttachSwitch({
		inlineTaskId: () => compositeTaskId,
		closeInline: () => {
			if (compositeClose) compositeClose("switch");
			else pendingInlineClose = attachGeneration;
		},
	});

	const attachOne = async (ctx: ExtensionContext, task: Task) => {
		// Enter on the row already shown by the reconstructed view is not a switch.
		if (activeTaskId === task.id && !compositeTaskId) return;
		const generation = ++attachGeneration;
		// A close requested between Attach operations belongs to the previous
		// generation; the view about to open must not inherit it.
		if (pendingInlineClose !== undefined && pendingInlineClose !== generation) pendingInlineClose = undefined;
		// The Agent List may have focus when the user chose another Task. The
		// next view must receive keys as soon as it opens.
		navMode = false;
		try {
			const handoff = await attachTerminal(ctx, task);
			// A busy terminal is handled: falling through would open a second view.
			if (handoff !== "unavailable") return;
			if (task.transcriptMissing) { ctx.ui.notify("The transcript file is missing.", "warning"); return; }
			if (!screenSwap?.activate()) { ctx.ui.notify("Subagent view unavailable: unsupported Pi TUI layout.", "warning"); return; }
			if (activeTaskId) childDrafts.set(activeTaskId, ctx.ui.getEditorText());
			else parentDraft = ctx.ui.getEditorText();
			activeTaskId = task.id;
			selection.view(task.id, selectionKeys());
			transcriptRevision++;
			ctx.ui.setEditorText(childDrafts.get(task.id) ?? "");
			// The reconstructed view has no child input, so the Agent List owns
			// the arrows when it opens, matching the inline PTY child.
			navMode = true;
			ctx.ui.setWidget("subagents-view", childHint(ctx, task), { placement: "aboveEditor" });
			tintEditor(ctx);
			repaint();
		} finally {
			if (attachGeneration === generation) pendingInlineClose = undefined;
		}
	};

	const attach = (ctx: ExtensionContext, task: Task, options: { nestedId?: string } = {}): Promise<void> => {
		pendingNestedRoute = options.nestedId ? { holderId: task.id, taskId: options.nestedId } : undefined;
		return attachSwitch.request(task.id, () => attachOne(ctx, task));
	};

	/**
	 * Attach a nested Task through the child that owns it. When that child is not
	 * already on screen, open it first and let `beginNestedComposite` route the
	 * nested row as the view settles.
	 */
	const attachNested = (ctx: ExtensionContext, target: ListTarget): void => {
		const holder = target.holder;
		if (!holder) {
			void attach(ctx, target.task);
			return;
		}
		if (!ptyRuntime) {
			ctx.ui.notify("Nested Tasks can be opened only when the PTY transport is in use.", "warning");
			return;
		}
		navMode = true;
		selection.view(target.key, selectionKeys());
		repaint();
		if (compositeTaskId === holder.id) {
			if (compositeView) void routeToNested(ctx, holder.id, target.task.id);
			else pendingNestedRoute = { holderId: holder.id, taskId: target.task.id };
			return;
		}
		void attach(ctx, holder, { nestedId: target.task.id });
	};

	/**
	 * Enter on a selected row. A nested row routes into its owner; selecting the
	 * owner again while a nested view is open returns to the owner instead of
	 * closing and reopening the same composite.
	 */
	const openSelected = (ctx: ExtensionContext, target: ListTarget | undefined): void => {
		if (!target) return;
		if (target.holder) {
			// A live nested row opens through the child that owns it. A finished one
			// can only be resumed by that child; the root never launches it itself.
			if (target.task.state === "running" || target.task.state === "queued") attachNested(ctx, target);
			else void resumeNested(ctx, target);
			return;
		}
		if (compositeTaskId === target.task.id && compositeNestedId) {
			navMode = true;
			void detachNested(target.task.id);
			return;
		}
		void attach(ctx, target.task);
	};

	const returnToMain = (ctx: ExtensionContext) => {
		// The Agent List's main row stays visible beside an inline child; clicking
		// it is the mouse equivalent of Ctrl-].
		if (compositeClose) compositeClose();
		else pendingInlineClose = attachGeneration;
		compositeClose = undefined;
		if (activeTaskId) childDrafts.set(activeTaskId, ctx.ui.getEditorText());
		screenSwap?.restore();
		activeTaskId = undefined;
		ctx.ui.setEditorText(parentDraft);
		parentDraft = "";
		ctx.ui.setWidget("subagents-view", undefined);
		restoreEditor?.();
		navMode = false;
		repaint();
	};

	/** Wait for an asynchronous UI transition without blocking the event loop. */
	const waitForUi = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return true;
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return predicate();
	};

	/**
	 * Child side: answer nested requests from the Parent that is composing this
	 * child. The Parent owns the outer screen; this child owns the nested PTY,
	 * so the request lands here and opens the same composite view it would open
	 * when used directly.
	 */
	const installNestedControl = () => {
		unsubscribeNestedControl?.();
		unsubscribeNestedControl = undefined;
		if (!childTaskId) return;
		const host: NestedControlHost = {
			async attach(taskId) {
				const ctx = lastContext;
				const task = registry?.get(taskId);
				if (!ctx) return { ok: false, error: "This Subagent is not ready to show a nested Task." };
				if (!task) return { ok: false, error: "That nested Task is no longer available." };
				if (task.state !== "running" && task.state !== "queued") return { ok: false, error: "That nested Task has finished." };
				if (compositeTaskId === taskId) {
					navMode = false;
					repaint();
					return { ok: true };
				}
				if (activeTaskId) returnToMain(ctx);
				void attach(ctx, task);
				if (!(await waitForUi(() => compositeTaskId === taskId || activeTaskId === taskId, 8000))) {
					return { ok: false, error: "The nested Task did not open in this Subagent." };
				}
				// The Parent's Agent List owns Up/Down; this child's hidden list must
				// not consume them once the view is open.
				navMode = false;
				repaint();
				return { ok: true };
			},
			async detach() {
				if (compositeTaskId) {
					if (compositeClose) compositeClose("switch");
					await waitForUi(() => compositeTaskId === undefined, 5000);
				} else if (activeTaskId && lastContext) {
					returnToMain(lastContext);
				}
				navMode = false;
				repaint();
				return { ok: true };
			},
			async stop(taskId) {
				const stopped = registry?.stop(taskId) ?? false;
				return stopped ? { ok: true } : { ok: false, error: "That nested Task is not running." };
			},
			async resume(taskId, message) {
				// This child is the only authority for its own nested Task: the session
				// file, registry, model and worktree all live here, so the root hands the
				// instruction over instead of launching a second writer itself.
				const outcome = await resumeFinishedNestedTask(
					{
						task: (id) => registry?.get(id),
						processAlive: (id) => ptyRuntime?.childAlive(id) === true,
						viewerAlive: (id) => ptyRuntime?.reopenedFor(id)?.alive === true,
						resume: (id, text) => registry?.resume(id, text) ?? { ok: false, error: "The nested Task list is not ready yet." },
					},
					taskId,
					message,
				);
				return outcome.ok
					? { ok: true, ...(outcome.data ? { data: { ...outcome.data } } : {}) }
					: { ok: false, error: outcome.error ?? "Could not resume that nested Task." };
			},
			setEmbeddedListVisible(visible) {
				embeddedListHidden = !visible;
				// The Parent's list owns navigation whenever this one is hidden.
				if (embeddedListHidden) navMode = false;
				repaint();
			},
		};
		unsubscribeNestedControl = serveNestedControl(pi, host);
	};
	// ------------------------------------------------------------------ /agents

	const recentTasks = (): Task[] =>
		(registry?.all() ?? [])
			.filter((task) => task.state !== "running" && task.state !== "queued")
			.sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));

	pi.on("input", (event) => {
		if (event.source === "extension") return { action: "continue" };
		const text = expandBareAgentMention(event.text, discoverAgents());
		return text ? { action: "transform", text, images: event.images } : { action: "continue" };
	});

	pi.registerCommand("agents", {
		description: "Open a finished or running Subagent",
		handler: async (_args, ctx) => {
			lastContext = ctx;
			if (!registry) {
				ctx.ui.notify("No subagents yet. The agent delegates work with the task tool.", "info");
				return;
			}
			const live = registry.active();
			const tasks = [...live, ...recentTasks()];
			if (tasks.length === 0) {
				ctx.ui.notify("No subagents yet. The agent delegates work with the task tool.", "info");
				return;
			}
			const labels = tasks.map((task) => pickerLine(task, Date.now()));
			let choice: string | undefined;
			pickerOpen = true;
			try {
				choice = await ctx.ui.select("Subagents", labels);
			} finally {
				pickerOpen = false;
			}
			if (!choice) return;
			const task = tasks[labels.indexOf(choice)];
			if (task) void attach(ctx, task);
		},
	});

	// -------------------------------------------------------------- shortcuts

	pi.registerShortcut(config.key as KeyId, {
		description: "Focus the subagent list",
		handler: async (ctx) => focusList(ctx),
	});

	// ------------------------------------------------------------------- tool

	const taskAgents = discoverAgents();
	pi.registerTool({
		name: "task",
		label: "Task",
		renderShell: "self",
		description: taskDescription(taskAgents, (name) => modelLabel(name)),
		promptSnippet: TASK_PROMPT_SNIPPET,
		promptGuidelines: taskPromptGuidelines(taskAgents),
		parameters: Type.Object({
			agent: Type.Optional(Type.String({ description: "Name of the agent definition to run for a new Task" })),
			resume: Type.Optional(Type.String({ description: "Handle of a finished Task owned by this session to continue in its saved session. Use with prompt instead of agent or launch options." })),
			name: Type.Optional(Type.String({ description: "Short Title Case name for this Task, e.g. \"Inspect ADR files\"" })),
			model: Type.Optional(
				Type.String({
					description:
						'Declared model role (e.g. "fast") or exact provider/model-id (e.g. "provider/model") for this Task. There is no fallback: an unknown or unavailable model fails the Task. Omit to use the agent\'s configured model.',
				}),
			),
			reasoning: Type.Optional(
				Type.Union(
					THINKING_LEVELS.map((level) => Type.Literal(level)),
					{
						description:
							"Reasoning effort for this Task. Overrides the agent's effort and is validated against the model; an unsupported level fails the Task. Omit to use the agent's configured effort.",
					},
				),
			),
			isolate: Type.Optional(
				Type.Boolean({ description: "Run in its own git worktree, so this Task cannot touch the Parent's files. Off unless the agent asks for it." }),
			),
			prompt: Type.String({ description: "Complete instructions for a new Subagent, or a focused follow-up when resuming" }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const current = ensureRegistry(ctx);
			const fail = (text: string) => ({
				content: [{ type: "text" as const, text }],
				details: { handle: "", agent: params.agent ?? "", title: "", prompt: params.prompt, state: "failed" } satisfies TaskDetails,
				isError: true,
			});

			const isResume = params.resume !== undefined;
			let result: ReturnType<TaskRegistry["start"]>;
			if (params.resume !== undefined) {
				const handle = params.resume.trim();
				if (!handle) return fail("Provide the finished Task's handle in resume.");
				if (params.agent !== undefined || params.name !== undefined || params.model !== undefined || params.reasoning !== undefined || params.isolate !== undefined) {
					return fail("Use resume with prompt only; a resumed Task keeps its original agent and launch options.");
				}
				if (ptyRuntime?.reopenedFor(handle)) return fail("Close the real Pi TUI viewer before resuming this Subagent.");
				result = current.resume(handle, params.prompt);
			} else {
				if (!params.agent?.trim()) return fail("Provide agent to start a new Task, or resume to continue a finished Task.");
				const reasoning = params.reasoning;
				if (reasoning !== undefined && !isThinkingLevel(reasoning)) {
					return fail(`Unknown reasoning level "${reasoning}". Use one of ${THINKING_LEVELS.join(", ")}.`);
				}
				const agent = resolveAgent(params.agent);
				const resolution = agent
					? checkModel(ctx, resolveModel(agent.name, agent.model, config, params.model), reasoning)
					: checkModel(ctx, { source: "inherit" }, reasoning);
				if (resolution.error) return fail(resolution.error);
				result = current.start(params.agent, params.prompt, params.name, params.model, params.isolate, reasoning);
			}
			if (!result.ok || !result.task) {
				return fail(result.error ?? (isResume ? "Could not resume the task." : "Could not start the task."));
			}

			const task = result.task;
			syncWidget(ctx);
			const stateLine = task.state === "queued" ? "queued; it starts when a slot frees up" : "running in the background";
			return {
				content: [
					{
						type: "text" as const,
						text: `${isResume ? "Resumed" : "Delegated to"} ${task.agent} (handle ${task.id}). It is ${stateLine}. The result arrives as a completion notification. ${TASK_WAIT_GUIDANCE}`,
					},
				],
				details: {
					handle: task.id,
					agent: task.agent,
					name: task.name,
					title: task.title,
					prompt: task.prompt,
					state: task.state,
					sessionFile: task.sessionFile,
					model: task.model,
					reasoning: task.reasoning,
				} satisfies TaskDetails,
			};
		},

		renderCall() {
			// The row is drawn once the Task is registered, so it can carry the live
			// state's background instead of a placeholder that flickers.
			return EMPTY_COMPONENT;
		},

		renderResult(result, options, theme) {
			const details = result.details as TaskDetails | undefined;
			if (!details?.handle) {
				const error = result.content.find((item) => item.type === "text");
				return new Text(theme.fg("error", error?.type === "text" ? error.text : "Unable to start subagent"), 0, 0);
			}

			const live = registry?.get(details.handle)?.state;
			const state = (live ?? details.state ?? "running") as TaskState;
			const background = state === "failed" ? "toolErrorBg" : state === "done" ? "toolSuccessBg" : "toolPendingBg";
			const box = new Box(1, 1, (text) => theme.bg(background, text));
			const label = details.name || details.title || taskTitle(details.prompt ?? "");
			box.addChild(new Text(launchLine(details.agent || "subagent", label, renderEnv(theme), live), 0, 0));
			if (options.expanded) {
				box.addChild(new Text(theme.fg("dim", `Prompt: ${details.prompt}\nHandle: ${details.handle}`), 0, 0));
			}
			// Only a live Task has a view to attach to. Other clicks stay with Pi's
			// result region, which toggles expansion; this also keeps a stale card
			// from opening a Task that has already settled.
			return new MouseRegion(box, (event) => {
				if (event.type !== "click" || event.button !== "left") return undefined;
				const ctx = lastContext;
				const task = registry?.get(details.handle);
				if (!ctx || !task || (task.state !== "running" && task.state !== "queued")) return undefined;
				void attach(ctx, task);
				return { handled: true };
			});
		},
	});

	pi.registerMessageRenderer(RESULT_MESSAGE, (message, options, theme) => {
		const details = message.details as
			| {
					state?: "done" | "failed" | "stopped";
					agent?: string;
					name?: string;
					title?: string;
					usage?: Parameters<typeof usageLine>[0];
					elapsedMs?: number;
			  }
			| undefined;
		const headline = deliveryHeadline(details?.state ?? "done", details?.agent ?? "subagent", details?.name ?? details?.title ?? "Subagent", renderEnv(theme), {
			expanded: options.expanded,
			usage: details?.usage,
			elapsedMs: details?.elapsedMs,
			glyphs: config.glyphs,
		});
		const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
		box.addChild(new Text(headline, 0, 0));
		if (options.expanded) {
			const content =
				typeof message.content === "string"
					? message.content
					: message.content
							.filter((item) => item.type === "text")
							.map((item) => item.text ?? "")
							.join("\n");
			box.addChild(new Text(`\n${content}`, 0, 0));
		}
		return new MouseRegion(box, (event) => {
			if (event.type !== "click" || event.button !== "left" || !lastContext) return;
			const ui = lastContext.ui;
			ui.setToolsExpanded(!ui.getToolsExpanded());
			return { handled: true };
		});
	});

	// ------------------------------------------------------------- lifecycle

	const restore = (ctx: ExtensionContext) => {
		const current = ensureRegistry(ctx);
		const tasks = replayTasks({
			entries: ctx.sessionManager.getBranch(),
			readTranscriptFile: (file) => {
				try {
					return fs.readFileSync(file, "utf-8");
				} catch {
					return undefined;
				}
			},
		});
		if (tasks.length > 0) current.adopt(tasks);
		syncWidget(ctx);
	};

	const dispose = () => {
		// Resolve the custom view before disposing its component, so a session
		// shutdown does not leave the Attach promise waiting forever.
		compositeClose?.();
		compositeClose = undefined;
		pendingInlineClose = undefined;
		compositeView?.dispose();
		compositeView = undefined;
		compositeTaskId = undefined;
		compositeNestedId = undefined;
		pendingNestedRoute = undefined;
		publishedViewId = undefined;
		embeddedListHidden = false;
		nestedControlQueues.clear();
		handoffView?.dispose();
		handoffView = undefined;
		terminalHandoff.clear();
		ptyRuntime?.dispose();
		ptyRuntime = undefined;
		ptyProbeDone = false;
		if (clock) clearInterval(clock);
		clock = undefined;
		if (spinner) clearInterval(spinner);
		spinner = undefined;
		spin = 0;
		lastHint = "";
		restoreEditor?.();
		restoreEditor = undefined;
		screenSwap?.restore();
		screenSwap = undefined;
		activeTaskId = undefined;
		parentDraft = "";
		childDrafts.clear();
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		unsubscribeNestedControl?.();
		unsubscribeNestedControl = undefined;
		registry?.shutdown();
		registry = undefined;
		removeSessionGuardManifest(sessionGuardFile);
		sessionGuardFile = undefined;
		sessionGuardSignature = "";
		preparedSessionFiles.clear();
		widgetInstalled = false;
		widgetRepaint = undefined;
		attachRepaint = undefined;
		navMode = false;
		selection.select(0, []);
		lastContext = undefined;
	};

	pi.on("session_start", async (_event, ctx) => {
		dispose();
		ensureRegistry(ctx);
		restore(ctx);
		installNestedControl();

		// Stacked on Pi's own @ provider, so @ still attaches files; an agent row
		// is offered only when the token matches a declared agent.
		if (typeof ctx.ui.addAutocompleteProvider === "function") {
			ctx.ui.addAutocompleteProvider((current) => createAgentMentionProvider(current, discoverAgents));
		}

		// A Parent that was killed cannot clean up after itself.
		const reaped = reapWorktrees(ctx.cwd, { root: config.worktree.dir });
		if (reaped.length > 0) ctx.ui.notify(`Reaped ${reaped.length} stale subagent worktree${reaped.length === 1 ? "" : "s"}.`, "info");

		unsubscribeInput = ctx.ui.onTerminalInput((data) => {
			// The picker and a forwarded child guardrail own all input. In
			// particular, Esc must cancel the dialog, not stop the child behind it.
			if (pickerOpen || dialogDepth > 0) return undefined;
			// A native picker or another extension's modal owns every key, even when
			// the Agent List was focused or an inline child is still on screen.
			// Without this, /resume's arrows moved the list and Esc stopped the child
			// behind the picker.
			if (screenSwap?.foreignFocus(compositeView)) return undefined;
			// A composed child's own Agent List is not drawn, so it must never keep
			// focus and swallow keys meant for the view that is drawn.
			if (embeddedListHidden) navMode = false;
			// An inline child view normally has focus: every key except Esc and its
			// own detach key belongs to the child. Esc blurs the Agent List first; a
			// second Esc stops a live child. Only the detach key's child-side
			// handling is left in pty-composite.
			if (compositeView && !navMode) {
				// Down at the bottom of the child editor returns to the Parent list
				// and preserves its draft. Pickers and earlier editor rows keep it.
				if (!isKeyRelease(data) && matchesKey(data, Key.down) && !embeddedListHidden && compositeView.hasNavigableEditor()) {
					navMode = true;
					selection.select(0, selectionKeys());
					repaint();
					return { consume: true };
				}
				if (isCompositeEscape(data, navMode)) {
					// Resolve the child's current view before the destructive key. A
					// nested Task the child opened itself must stop, never the owner.
					const viewed = syncViewedNested();
					const task = compositeTaskId ? registry?.get(compositeTaskId) : undefined;
					const action = focusedChildEscapeAction(task?.state, compositeView.hasDismissibleOverlay(), compositeView.hasExplicitDialog());
					if (action === "forward") return undefined;
					if (action === "stop" && task) {
						// The screen shows the nested Task, so Esc stops that Task, not
						// the child that happens to own its PTY. A finished nested view
						// is closed instead: it has nothing to stop, and the owner is
						// not what the user is looking at.
						if (viewed?.id) {
							if (isLiveLedgerTask(viewed.task)) void stopNested(ctx, task.id, viewed.id);
							else void detachNested(task.id);
						} else registry?.stop(task.id);
						repaint();
						return { consume: true };
					}
					// A finished child's viewer has nothing to stop; Esc closes it.
					if (compositeClose) compositeClose("key");
					else pendingInlineClose = attachGeneration;
					return { consume: true };
				}
				return undefined;
			}
			// Kitty-protocol terminals deliver a release event for every press
			// (`\x1b[...:3B`). Acting on it moves the selection twice per key.
			if (isKeyRelease(data)) return navMode ? { consume: true } : undefined;
			if (!registry || (registry.active().length === 0 && !activeTaskId && !compositeTaskId)) return undefined;
			// Never consume keys intended for guardrail dialogs or other focused UI.
			// An inline or reconstructed child view can own the chat slot while the
			// list has focus; keep list navigation working even when Pi's editor is
			// not the focused component.
			if (screenSwap && !screenSwap.editorFocused() && !(navMode && (compositeTaskId || activeTaskId))) return undefined;

			// Esc on a focused live child stops it, matching Claude. In the list,
			// Esc only blurs, so this destructive path always follows a second Esc.
			if (!navMode && activeTaskId && matchesKey(data, Key.escape)) {
				const task = registry.get(activeTaskId);
				if (task && (task.state === "running" || task.state === "queued")) registry.stop(task.id);
				returnToMain(ctx);
				return { consume: true };
			}

			if (!navMode) {
				// Down on an empty editor reaches the list, as in Claude Code. From a
				// child editor it selects `main`; from the Parent editor it selects the
				// Task being viewed.
				if (matchesKey(data, Key.down) && !embeddedListHidden && ctx.ui.getEditorText().trim() === "") {
					navMode = true;
					if (activeTaskId) selection.select(0, selectionKeys());
					else selectViewed();
					repaint();
					return { consume: true };
				}
				if (activeTaskId && matchesKey(data, Key.enter)) {
					const message = ctx.ui.getEditorText();
					const target = activeTaskId;
					if (message.trim()) {
						const current = registry.get(target);
						if (current && ptyRuntime?.reopenedFor(target)) {
							ctx.ui.notify("Close the real Pi TUI before resuming this Subagent.", "warning");
						} else if (current && current.state !== "running" && current.state !== "queued") {
							const resumed = registry.resume(target, message);
							if (resumed.ok) {
								ctx.ui.setEditorText("");
								syncWidget(ctx);
							} else {
								ctx.ui.notify(resumed.error ?? "Could not resume that Subagent.", "error");
							}
						} else {
							ctx.ui.setEditorText("");
							void registry.steer(target, message).catch((error: unknown) => {
								if (!ctx.ui.getEditorText()) ctx.ui.setEditorText(message);
								ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
							});
						}
					}
					return { consume: true };
				}
				return undefined;
			}

			if (matchesKey(data, Key.up)) {
				// Up on `main` leaves the list and gives the keyboard back to the
				// editor. Lower rows move the selection instead.
				if (listUpAction(selection.index(selectionKeys())) === "blur") {
					navMode = false;
					repaint();
					return { consume: true };
				}
				moveSelection(-1);
				repaint();
				return { consume: true };
			}
			if (matchesKey(data, Key.down)) {
				moveSelection(1);
				repaint();
				return { consume: true };
			}
			if (matchesKey(data, Key.escape)) {
				navMode = false;
				repaint();
				return { consume: true };
			}
			if (matchesKey(data, Key.enter)) {
				const target = selectedTarget();
				if (target) {
					openSelected(ctx, target);
					return { consume: true };
				}
				returnToMain(ctx);
				return { consume: true };
			}
			if (data === "x") {
				const target = selectedTarget();
				const live = target?.task.state === "running" || target?.task.state === "queued";
				const action = listStopAction(target?.key, activeSelectionKey(), live);
				// The selected row is the child on screen: this key belongs to its
				// editor, so blur the list and let the child receive the typing.
				if (action === "forward") {
					navMode = false;
					repaint();
					return undefined;
				}
				if (action === "stop" && target) {
					if (target.holder) void stopNested(ctx, target.holder.id, target.task.id);
					else registry.stop(target.task.id);
					repaint();
					return { consume: true };
				}
				return undefined;
			}

			// Anything else returns focus to the editor and is handled normally.
			navMode = false;
			repaint();
			return undefined;
		});
	});

	pi.on("session_tree", async (_event, ctx) => {
		restore(ctx);
	});

	// The Parent's `/resume` lists its children too. Opening one while it is
	// live, held, or open in a viewer would give that history two writers; a
	// finished Task is safe to open. Pi fires this before replacing the session.
	pi.on("session_before_switch", (event, ctx) => {
		const decision = evaluateParentSessionSwitch(event.targetSessionFile, { busySessionFiles: busyChildSessionFiles() });
		if (decision.allow) return;
		if (ctx.mode === "tui") {
			try {
				ctx.ui.notify(decision.reason, "warning");
			} catch {
				// A notification must never turn a cancelled switch into a crash.
			}
		}
		return { cancel: true };
	});

	pi.on("session_shutdown", async () => {
		dispose();
	});

	pi.on("input", async (event, ctx) => {
		if (event.source !== "interactive") return;
		lastContext = ctx;
		syncWidget(ctx);
	});
}

function randomSuffix(): string {
	return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
}
