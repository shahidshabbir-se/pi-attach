/**
 * Kitty-protocol terminals report a release event for every key press, e.g.
 * `\x1b[1;129:3B` for a released Down arrow. Acting on both would run an action
 * twice: the Agent List would skip a row on every key.
 */
export function isKeyRelease(data: string): boolean {
	return /^\x1b\[[0-9;]*:3[\x1b]?[A-Za-z~]$/.test(data);
}

/** Up at the top row (main) leaves the list; any lower row moves the selection. */
export function listUpAction(position: number): "blur" | "move" {
	return position === 0 ? "blur" : "move";
}

/**
 * What `x` in a focused Agent List means for the selected row.
 *
 * A row that is already on screen belongs to the child's editor, not to the
 * list: typing `x` there must reach that editor instead of stopping the Task
 * the user is looking at. Any other live row is an explicit stop.
 */
export function listStopAction(selectedKey: string | undefined, viewedKey: string | undefined, live: boolean): "stop" | "forward" | "ignore" {
	if (!selectedKey) return "ignore";
	if (selectedKey === viewedKey) return "forward";
	return live ? "stop" : "ignore";
}

/** Selection follows a task across list changes; a removed task falls back to its nearest row. */
export class ListSelection {
	private id: string | undefined;
	private position = 0;

	index(ids: readonly string[]): number {
		if (this.id !== undefined) {
			const found = ids.indexOf(this.id);
			this.position = found >= 0 ? found + 1 : Math.min(this.position, ids.length);
			this.id = this.position ? ids[this.position - 1] : undefined;
		}
		return this.position;
	}

	select(index: number, ids: readonly string[]): void {
		this.position = Math.max(0, Math.min(index, ids.length));
		this.id = this.position ? ids[this.position - 1] : undefined;
	}

	view(id: string | undefined, ids: readonly string[]): void {
		const index = id === undefined ? -1 : ids.indexOf(id);
		this.select(index + 1, ids);
	}
}
