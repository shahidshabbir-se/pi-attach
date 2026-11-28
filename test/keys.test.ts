import assert from "node:assert/strict";
import { test } from "node:test";

import { isKeyRelease, ListSelection } from "../src/keys.ts";

test("Kitty key releases are not treated as presses", () => {
	assert.equal(isKeyRelease("\x1b[1;129:3B"), true, "down release");
	assert.equal(isKeyRelease("\x1b[1;129:1B"), false, "down press");
	assert.equal(isKeyRelease("\x1b[1;129:2B"), false, "down repeat");
	assert.equal(isKeyRelease("\x1b[B"), false, "plain down");
	assert.equal(isKeyRelease("\r"), false);
});

test("entering navigation selects the viewed row, including main", () => {
	const selection = new ListSelection();
	const ids = ["a", "b", "finished"];
	selection.select(2, ids);
	selection.view(undefined, ids);
	assert.equal(selection.index(ids), 0);
	selection.view("finished", ids);
	assert.equal(selection.index(ids), 3);
	selection.view("missing", ids);
	assert.equal(selection.index(ids), 0);
});

test("selection tracks task identity and falls back to the nearest remaining row", () => {
	const selection = new ListSelection();
	selection.select(2, ["a", "b", "c"]);
	assert.equal(selection.index(["b", "c"]), 1);
	assert.equal(selection.index(["c", "b", "d"]), 2);
	assert.equal(selection.index(["c", "d"]), 2);
	assert.equal(selection.index(["c"]), 1);
	assert.equal(selection.index([]), 0);
	assert.equal(selection.index(["new"]), 0);
});
