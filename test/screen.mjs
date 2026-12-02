#!/usr/bin/env node
// Render a captured PTY byte stream to plain screen lines with @xterm/headless,
// so the nested-resume E2E can read the real final screen instead of grepping
// ANSI bytes. The dependency is optional in package.json, so a missing renderer
// is reported clearly instead of failing inside the test.
import { createRequire } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, "..", "package.json"));
const { Terminal } = require("@xterm/headless");

const [, , colsArg, rowsArg, rawPath, ...flags] = process.argv;
const cols = Number(colsArg) || 120;
const rows = Number(rowsArg) || 40;
const raw = fs.readFileSync(rawPath, "utf8");
const withBackgrounds = flags.includes("--backgrounds");

const terminal = new Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
await new Promise((resolve) => terminal.write(raw, resolve));

const lines = [];
const backgrounds = [];
for (let index = 0; index < rows; index += 1) {
	const line = terminal.buffer.active.getLine(index);
	lines.push((line ? line.translateToString(true) : "").replace(/\s+$/, ""));
	if (withBackgrounds) {
		let painted = false;
		for (let column = 0; column < cols; column += 1) {
			const cell = line?.getCell(column);
			if (cell && !cell.isBgDefault()) {
				painted = true;
				break;
			}
		}
		backgrounds.push(painted);
	}
}

process.stdout.write(JSON.stringify(withBackgrounds ? { lines, backgrounds } : { lines }, null, 0));
