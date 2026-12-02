import assert from "node:assert/strict";
import { test } from "node:test";
import {
	PTY_PROTOCOL_VERSION,
	commandContent,
	createControlDecoder,
	encodeControlMessage,
	isChildToParentMessage,
	isPtyCommand,
	type ChildToParentMessage,
	type PtyCommand,
} from "../src/pty-protocol.ts";

function collector() {
	const messages: Array<ChildToParentMessage | PtyCommand> = [];
	const errors: string[] = [];
	const decoder = createControlDecoder((message) => messages.push(message), { onError: (error) => errors.push(error.message) });
	return { messages, errors, decoder };
}

test("a record is one JSON object and one LF", () => {
	const frame = encodeControlMessage({ type: "abort", id: "cmd-1" });
	assert.equal(frame, '{"type":"abort","id":"cmd-1"}\n');
});

test("the decoder accepts chunks split in the middle of a UTF-8 sequence", () => {
	const { messages, errors, decoder } = collector();
	const bytes = Buffer.from(
		`${JSON.stringify({ type: "log", level: "warn", message: "héllo — 世界" })}\n${JSON.stringify({ type: "goodbye" })}\n`,
		"utf8",
	);
	for (const byte of bytes) decoder.push(Buffer.from([byte]));

	assert.deepEqual(errors, []);
	assert.equal(messages.length, 2);
	assert.equal(messages[0]?.type, "log");
	assert.equal((messages[0] as { message: string }).message, "héllo — 世界");
	assert.equal(messages[1]?.type, "goodbye");
});

test("CRLF is accepted and blank lines are ignored", () => {
	const { messages, decoder } = collector();
	decoder.push('\n\r\n{"type":"abort","id":"a"}\r\n\n');
	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.type, "abort");
});

test("Unicode line and paragraph separators inside JSON do not split a record", () => {
	const { messages, decoder } = collector();
	decoder.push(`${JSON.stringify({ type: "log", level: "info", message: "a\u2028b\u2029c" })}\n`);
	assert.equal(messages.length, 1);
	assert.equal((messages[0] as { message: string }).message, "a\u2028b\u2029c");
});

test("a malformed record is reported and the next record still parses", () => {
	const { messages, errors, decoder } = collector();
	decoder.push('{"type":\n{"type":"abort","id":"ok"}\n');
	assert.equal(errors.length, 1);
	assert.match(errors[0]!, /Malformed/);
	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.type, "abort");
});

test("an unknown record type is reported, not delivered", () => {
	const { messages, errors, decoder } = collector();
	decoder.push('{"type":"command","id":"x"}\n');
	assert.equal(messages.length, 0);
	assert.match(errors[0]!, /Unknown control record/);
});

test("an oversized frame is dropped instead of growing without bound", () => {
	const messages: Array<ChildToParentMessage | PtyCommand> = [];
	const errors: string[] = [];
	const decoder = createControlDecoder((message) => messages.push(message), {
		onError: (error) => errors.push(error.message),
		maxBytes: 64,
	});
	decoder.push(`{"type":"log","level":"info","message":"${"x".repeat(100)}"}`);
	decoder.push('\n{"type":"abort","id":"after"}\n');
	assert.equal(messages.length, 1, "the oversized partial frame was discarded");
	assert.equal(messages[0]?.type, "abort");
	assert.equal(errors.length, 1);
	assert.match(errors[0]!, /exceeded 64 bytes/);
});

test("an oversized complete record is rejected before it is parsed", () => {
	const messages: Array<ChildToParentMessage | PtyCommand> = [];
	const errors: string[] = [];
	const decoder = createControlDecoder((message) => messages.push(message), {
		onError: (error) => errors.push(error.message),
		maxBytes: 64,
	});
	const oversized = JSON.stringify({ type: "abort", id: "too-big", padding: "x".repeat(200) });
	assert.ok(Buffer.byteLength(oversized, "utf8") > 64);
	decoder.push(`${oversized}\n{"type":"abort","id":"after"}\n`);

	assert.deepEqual(
		messages.map((message) => ("id" in message ? message.id : undefined)),
		["after"],
		"the oversized record never reached JSON.parse or the handler",
	);
	assert.equal(errors.length, 1);
	assert.match(errors[0]!, /exceeded 64 bytes/);
});

test("a record at the byte limit is accepted, and the limit counts UTF-8 bytes", () => {
	const line = JSON.stringify({ type: "abort", id: "é" });
	const limit = Buffer.byteLength(line, "utf8");
	const messages: Array<ChildToParentMessage | PtyCommand> = [];
	const errors: string[] = [];
	const decoder = createControlDecoder((message) => messages.push(message), {
		onError: (error) => errors.push(error.message),
		maxBytes: limit,
	});
	decoder.push(`${line}\n`);

	assert.deepEqual(errors, []);
	assert.equal(messages.length, 1);
	assert.equal(messages[0]?.type, "abort");
	assert.equal((messages[0] as { id?: string }).id, "é");
});

test("commands require an id; child records are recognised separately", () => {
	assert.equal(isPtyCommand({ type: "abort", id: "a" }), true);
	assert.equal(isPtyCommand({ type: "abort" }), false);
	assert.equal(isPtyCommand({ type: "hello", id: "a" }), false);
	assert.equal(isPtyCommand({ type: "nested_attach", id: "a", taskId: "sa-kid" }), true);
	assert.equal(isPtyCommand({ type: "nested_stop", id: "a", taskId: "sa-kid" }), true);
	assert.equal(isPtyCommand({ type: "nested_resume", id: "a", taskId: "sa-kid", message: "again" }), true);
	assert.equal(isPtyCommand({ type: "embedded_list", id: "a", visible: false }), true);
	assert.equal(isPtyCommand({ type: "get_state", id: "a" }), true, "the settle gate can ask the child for live run status");
	assert.equal(isChildToParentMessage({ type: "hello", version: PTY_PROTOCOL_VERSION, token: "t", pid: 1 }), true);
	assert.equal(isChildToParentMessage({ type: "prompt", id: "a", message: "x" }), false);
});

test("prompt content becomes text plus images only when images are supplied", () => {
	assert.equal(commandContent("hello"), "hello");
	const image = { type: "image" as const, data: "abc", mimeType: "image/png" };
	assert.deepEqual(commandContent("hello", [image]), [
		{ type: "text", text: "hello" },
		image,
	]);
});
