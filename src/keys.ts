/**
 * Kitty-protocol terminals report a release event for every key press, e.g.
 * `\x1b[1;129:3B` for a released Down arrow. Acting on both would run an action
 * twice: the Agent List would skip a row on every key.
 */
export function isKeyRelease(data: string): boolean {
	return /^\x1b\[[0-9;]*:3[\x1b]?[A-Za-z~]$/.test(data);
}
