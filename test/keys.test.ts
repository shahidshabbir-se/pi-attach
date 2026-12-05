import assert from "node:assert/strict";
import { test } from "node:test";

import { isKeyRelease, listStopAction, listUpAction, ListSelection } from "../src/keys.ts";

test("Kitty key releases are not treated as presses", () => {
	assert.equal(isKeyRelease("\x1b[1;129:3B"), true, "down release");
	assert.equal(isKeyRelease("\x1b[1;129:1B"), false, "down press");
	assert.equal(isKeyRelease("\x1b[1;129:2B"), false, "down repeat");
	assert.equal(isKeyRelease("\x1b[B"), false, "plain down");
	assert.equal(isKeyRelease("\r"), false);
});

test("Up on main leaves the list, while lower rows move the selection", () => {
	assert.equal(listUpAction(0), "blur", "main is the way back to the editor");
	assert.equal(listUpAction(1), "move");
	assert.equal(listUpAction(3), "move");
});

test("x in the list stops the selected live child even when it is on screen", () => {
	assert.equal(listStopAction("sa-viewed", "sa-viewed", true), "stop", "the viewed live child can be stopped from the list");
	assert.equal(listStopAction("sa-viewed", "sa-viewed", false), "forward", "a finished viewer still receives typing");
	assert.equal(listStopAction("sa-other", "sa-viewed", true), "stop", "another live row is an explicit stop");
	assert.equal(listStopAction("sa-other", "sa-viewed", false), "ignore", "a finished other row has nothing to stop");
	assert.equal(listStopAction(undefined, "sa-viewed", true), "ignore", "x on main is not a stop");
});

test("x in the list can stop an attached nested Task", () => {
	const nested = "nested:sa-holder:sa-kid";
	assert.equal(listStopAction(nested, nested, true), "stop", "the selected nested Task can be stopped while viewed");
	assert.equal(listStopAction("sa-holder", nested, true), "stop", "its holder is a different live row");
	assert.equal(listStopAction(nested, "sa-holder", true), "stop", "a nested row while the holder is on screen is a different row");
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
