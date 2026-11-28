/**
 * Model-facing text limits. These match Pi's built-in tool output limits
 * (50KB / 2000 lines) so a Delivery is no larger than a normal tool result.
 */
export const MAX_DELIVERY_BYTES = 50 * 1024;
export const MAX_DELIVERY_LINES = 2000;

export interface Truncation {
	text: string;
	truncated: boolean;
	shownLines: number;
	totalLines: number;
}

/** Keep the head of long text, the part a subagent's answer usually leads with. */
export function capForModel(text: string, maxBytes = MAX_DELIVERY_BYTES, maxLines = MAX_DELIVERY_LINES): Truncation {
	const lines = text.split("\n");
	const kept: string[] = [];
	let bytes = 0;
	let truncated = false;

	for (const line of lines) {
		if (kept.length >= maxLines) {
			truncated = true;
			break;
		}
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (bytes + lineBytes > maxBytes) {
			truncated = true;
			break;
		}
		kept.push(line);
		bytes += lineBytes;
	}

	if (!truncated) {
		return { text, truncated: false, shownLines: lines.length, totalLines: lines.length };
	}

	const notice = `[Output truncated: ${kept.length} of ${lines.length} lines shown. Full transcript is available in the Agent List.]`;
	return {
		text: `${kept.join("\n")}\n\n${notice}`,
		truncated: true,
		shownLines: kept.length,
		totalLines: lines.length,
	};
}
