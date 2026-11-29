import type { Component } from "@earendil-works/pi-tui";
import type { Glyphs } from "./config.ts";
import { attachedHeader, stateGlyph, type RenderEnv } from "./render.ts";
import type { Task } from "./tasks.ts";

export interface AttachedTranscriptOptions {
	/** The Task currently being viewed, if any. */
	getTask(): Task | undefined;
	getExpanded(): boolean;
	/**
	 * Changes only when the viewed Task's body changes (a transcript event, a
	 * state change, or the viewed Task itself). Clock ticks, spinner frames, and
	 * Agent List navigation deliberately leave it alone.
	 */
	getRevision(): number;
	env(): RenderEnv;
	buildBody(task: Task, expanded: boolean): Component;
	spin?(): number;
	glyphs?: Glyphs;
	frames?: string[];
	now?(): number;
}

/**
 * The Subagent view: a live header and activity line around a body that is
 * rebuilt only when it changes. Rendering the full transcript on every clock
 * tick or arrow key made navigating a long child session cost tens of
 * milliseconds per frame.
 */
export function createAttachedTranscript(options: AttachedTranscriptOptions): Component {
	let body: Component | undefined;
	let builtKey = "";

	return {
		render(width: number): readonly string[] {
			const task = options.getTask();
			if (!task) return [];

			const expanded = options.getExpanded();
			const key = `${task.id}\u0000${options.getRevision()}\u0000${expanded ? 1 : 0}`;
			if (!body || key !== builtKey) {
				body = options.buildBody(task, expanded);
				builtKey = key;
			}

			const env = options.env();
			const spin = options.spin?.();
			const header = attachedHeader(task, {
				width,
				env,
				now: options.now?.(),
				spin,
				glyphs: options.glyphs,
				frames: options.frames,
			});
			const lines: string[] = [header[0]];
			if (task.environmentKind === "worktree" && task.worktreeBranch) {
				lines.push(env.fit(env.style.fg("dim", `worktree ${task.worktreeBranch}`), width));
			}
			lines.push(header[1]);
			lines.push(...body.render(width));

			if (task.state === "running" && !task.transcriptMissing) {
				lines.push("");
				const spinner = stateGlyph("running", { spin, glyphs: options.glyphs, frames: options.frames });
				lines.push(env.fit(`${env.style.fg("accent", spinner)} ${env.style.fg("dim", task.activity ?? "working")}`, width));
			}
			return lines;
		},
		invalidate() {
			body = undefined;
			builtKey = "";
		},
	};
}
