import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";

/**
 * Test fixture, loaded only by the nested-resume E2E's disposable agent dir.
 *
 * It asks the holder child to resume its own *live* nested Task, using the same
 * `pi-attach:nested-control` request the PTY bridge emits, and writes the
 * owner's answer to `NESTED_GUARD_REPORT`. That drives the production guard
 * (`serveNestedControl` → the child's host → `resumeFinishedNestedTask`) inside
 * the real holder process, against a real running nested child, which the test
 * cannot reach through the Parent's UI: the Parent deliberately opens a live
 * nested row instead of offering a resume.
 *
 * Nothing happens outside depth 1 (the holder), and nothing is written unless
 * the E2E sets the report path.
 */
export default function (pi: ExtensionAPI) {
	const report = process.env.NESTED_GUARD_REPORT;
	const ledger = process.env.PI_ATTACH_LEDGER;
	if (!report || !ledger || process.env.PI_SUBAGENT_DEPTH !== "1") return;

	let asked = false;
	const timer = setInterval(() => {
		if (asked) return;
		let tasks: Array<{ id?: string; name?: string; state?: string }> = [];
		try {
			tasks = JSON.parse(fs.readFileSync(ledger, "utf-8")).tasks ?? [];
		} catch {
			return;
		}
		const live = tasks.find((task) => task.name === "Nested stream probe" && task.state === "running");
		if (!live?.id) return;
		asked = true;
		const id = `guard-${process.pid}`;
		const unsubscribe = pi.events.on(`pi-attach:nested-control-reply:${id}`, (value) => {
			unsubscribe();
			fs.writeFileSync(
				report,
				JSON.stringify(
					{ taskId: live.id, message: process.env.NESTED_GUARD_MESSAGE, reply: value, at: Date.now() },
					null,
					2,
				),
			);
		});
		pi.events.emit("pi-attach:nested-control", {
			id,
			action: "resume",
			taskId: live.id,
			message: process.env.NESTED_GUARD_MESSAGE ?? "GUARD_REFUSAL_MUST_NOT_RUN",
		});
	}, 1000);
	timer.unref?.();
}
