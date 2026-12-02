/**
 * Live focus check against a real terminal and a local provider.
 *
 * Skipped unless PI_SUBAGENTS_LIVE=1, because it starts Pi twice (Parent and
 * Subagent) and spends a model call. Run:
 *
 *   PI_SUBAGENTS_LIVE=1 node --test test/live-focus.test.ts
 *
 * Optional environment:
 *   PI_ATTACH_LIVE_MODEL              model id (default: the local cliproxyapi role)
 *   PI_ATTACH_LIVE_PROVIDER_EXTENSION provider extension path
 *   PI_ATTACH_LIVE_PI                 Pi executable (default: pi)
 *
 * The Parent delegates one long-running child. The probe then checks, in a
 * real emulated screen rather than raw terminal diffs:
 *
 * - the child prompt is reachable after Enter;
 * - Enter leaves the list focused, and x on that viewed child is typing (it
 *   blurs the list and reaches the child) instead of stopping it;
 * - Down on the child's empty editor selects main, Up on main blurs the list,
 *   and list selection moves between main and the Task.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const live = process.env.PI_SUBAGENTS_LIVE === "1";
const extension = new URL("../index.ts", import.meta.url).pathname;
const model = process.env.PI_ATTACH_LIVE_MODEL ?? "cliproxyapi/opendesign/deepseek-v4.1-flash-eco";
const piCommand = process.env.PI_ATTACH_LIVE_PI ?? "pi";

function providerExtension(): string | undefined {
	const configured = process.env.PI_ATTACH_LIVE_PROVIDER_EXTENSION;
	if (configured) return configured;
	const installed = join(
		homedir(),
		".pi/agent/npm/node_modules/@router-for-me/pi-cliproxyapi-provider/extensions/index.ts",
	);
	return existsSync(installed) ? installed : undefined;
}

function childEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		// This test may itself run inside a pi-attach child. The Parent it starts
		// must be a real Parent, not a nested child with a poisoned depth.
		if (key.startsWith("PI_SUBAGENT_") || key.startsWith("PI_ATTACH_") || key === "PI_CODING_AGENT") continue;
		if (key === "PI_SESSION_FILE" || key === "PI_SESSION_ID" || key === "PI_PROVIDER" || key === "PI_MODEL") continue;
		if (key === "PI_REASONING_LEVEL") continue;
		env[key] = value;
	}
	env.TERM = "xterm-256color";
	return env;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("live PTY: child prompt, non-destructive x, and main/list focus", { skip: !live, timeout: 180_000 }, async () => {
	// Imported only when the probe runs: node-pty and @xterm/headless are
	// optional dependencies, so a normal test run must not need them.
	const headlessModule: any = await import("@xterm/headless");
	const Terminal = headlessModule.Terminal ?? headlessModule.default?.Terminal;
	const ptyModule: any = await import("node-pty");
	const pty = typeof ptyModule.spawn === "function" ? ptyModule : ptyModule.default;
	assert.ok(Terminal && pty, "PTY live probe needs node-pty and @xterm/headless");

	const directory = mkdtempSync(join(tmpdir(), "pi-attach-live-focus-"));
	const parentSession = join(directory, "parent.jsonl");
	writeFileSync(
		parentSession,
		`${JSON.stringify({ type: "session", version: 3, id: "live-focus-parent", timestamp: new Date().toISOString(), cwd: directory })}\n`,
	);

	const terminal = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
	let raw = "";
	const screen = () => {
		const buffer = terminal.buffer.active;
		const lines: string[] = [];
		for (let row = 0; row < buffer.length; row++) {
			const line = buffer.getLine(row);
			if (line) lines.push(line.translateToString(true));
		}
		return lines.join("\n");
	};

	const args = [
		"--tui-mode",
		"fullscreen",
		"--no-extensions",
		"--no-mcp",
		"--no-context-files",
		"--no-approve",
		"-e",
		extension,
		"--session",
		parentSession,
		"--model",
		model,
	];
	const provider = providerExtension();
	if (provider) args.push("-e", provider);

	const child = pty.spawn(piCommand, args, {
		name: "xterm-256color",
		cols: 120,
		rows: 40,
		cwd: directory,
		env: childEnvironment(),
	});
	child.onData((data) => {
		raw += data;
		terminal.write(data);
	});

	const send = async (data: string, settleMs = 250) => {
		child.write(data);
		await sleep(settleMs);
	};

	const waitFor = async (label: string, predicate: () => boolean, timeoutMs = 60_000) => {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			if (predicate()) return;
			await sleep(100);
		}
		assert.fail(`${label}\n\n${screen().slice(-4000)}`);
	};

	try {
		await waitFor("the Parent TUI did not start", () => screen().includes("commands") || screen().includes("/ commands"), 20_000);

		await send(
			'Call the task tool exactly once. Use agent "explore", name "Live focus probe", and prompt exactly: "Use the bash tool to run the command: sleep 180. Then reply with exactly CHILD_PROMPT_OK." Do not do anything else.',
		);
		await send("\r", 500);

		// Wait until the child is live and the Parent's first turn has finished, so
		// the list, not the Parent editor, receives the navigation keys.
		await waitFor(
			"the live Subagent row did not appear",
			() => screen().includes("Live focus probe") && screen().includes("running"),
		);
		// The list appears before the Parent finishes its delegating turn. Wait
		// for that turn to end before sending keys; the child stays running.
		await sleep(10_000);

		// Down on the Parent's empty editor enters the list on main; a second Down
		// selects the child. Enter opens it.
		await send("\x1b[B");
		await waitFor("Down did not focus the list on main", () => screen().includes("❯ ● main") && screen().includes("↑↓ select"));
		await send("\x1b[B");
		await waitFor(
			"the second Down did not select the child",
			() => screen().includes("❯ ● explore") && screen().includes("x stop"),
		);
		await send("\r", 1_000);

		await waitFor(
			"the child prompt was not reachable",
			() => screen().includes("sleep 180") && screen().includes("explore: Live focus probe"),
			60_000,
		);
		// Claude keeps the list focused when the child opens.
		await waitFor("Enter did not keep the list focused", () => screen().includes("esc focus child"));

		// x on the row already on screen is typing. It must blur the list into the
		// child and leave the running child alive, not stop it.
		await send("x", 1_500);
		await waitFor("x did not reach the child editor", () => screen().includes("esc stop agent"), 20_000);
		assert.doesNotMatch(screen(), /Live focus probe[^\n]*\bstopped\b/, "x stopped the viewed child");
		assert.match(screen(), /Live focus probe[^\n]*\brunning\b/, "the viewed child is no longer running");

		// Clear the x the child received, then Down on its empty editor selects
		// main. Up on main is the new way back to the child's input.
		await send("\x15", 500); // ctrl+u clears Pi's editor
		await send("\x1b[B", 500);
		await waitFor("Down on the child editor did not select main", () => screen().includes("❯ ◯ main") && screen().includes("↑↓ select"));
		await send("\x1b[A", 500);
		await waitFor("Up on main did not return focus to the child", () => screen().includes("esc stop agent") && !screen().includes("↑↓ select"));

		// Back into the list, then move the selection from main to the child.
		await send("\x1b[B", 500);
		await waitFor("Down did not re-enter the list on main", () => screen().includes("❯ ◯ main"));
		await send("\x1b[B", 500);
		await waitFor("Down did not select the child", () => screen().includes("❯ ● explore") && screen().includes("x stop"));

		// Esc while the list is focused gives the keyboard back to the child and
		// must not stop it. This is the second half of the two-stage focus rule.
		await send("\x1b", 800);
		await waitFor("Esc did not blur the list", () => screen().includes("esc stop agent") && !screen().includes("↑↓ select"));
		assert.doesNotMatch(screen(), /Live focus probe[^\n]*\bstopped\b/, "Esc in the list stopped the child");
		assert.match(screen(), /Live focus probe[^\n]*\brunning\b/, "the child stopped while the list was focused");
		assert.ok(raw.length > 0, "the terminal produced no output");
	} finally {
		child.kill();
		await sleep(300);
		terminal.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});
