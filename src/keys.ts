/**
 * Kitty-protocol terminals report a release event for every key press, e.g.
 * `\x1b[1;129:3B` for a released Down arrow. Acting on both would run an action
 * twice: the Agent List would skip a row on every key.
 */
export function isKeyRelease(data: string): boolean {
	return /^\x1b\[[0-9;]*:3[\x1b]?[A-Za-z~]$/.test(data);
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
