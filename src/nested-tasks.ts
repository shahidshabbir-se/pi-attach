/**
 * Agent List keys for nested rows.
 *
 * Direct Tasks are selected by their Task id. A nested Task is not in this
 * process's registry, so its key names both the child that owns it and the
 * nested Task. Keeping the owner in the key is what lets Enter and `x` route
 * to the right child instead of stopping the wrong Task.
 */

export interface NestedTarget {
	holderId: string;
	taskId: string;
}

const PREFIX = "nested:";

export function nestedTargetKey(holderId: string, taskId: string): string {
	return `${PREFIX}${holderId}:${taskId}`;
}

export function parseNestedTargetKey(key: string): NestedTarget | undefined {
	if (!key.startsWith(PREFIX)) return undefined;
	const rest = key.slice(PREFIX.length);
	const separator = rest.indexOf(":");
	if (separator <= 0 || separator === rest.length - 1) return undefined;
	return { holderId: rest.slice(0, separator), taskId: rest.slice(separator + 1) };
}
