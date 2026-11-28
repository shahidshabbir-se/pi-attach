import assert from "node:assert/strict";
import { test } from "node:test";

import { isKeyRelease } from "../src/keys.ts";

test("Kitty key releases are not treated as presses", () => {
	assert.equal(isKeyRelease("\x1b[1;129:3B"), true, "down release");
	assert.equal(isKeyRelease("\x1b[1;129:1B"), false, "down press");
	assert.equal(isKeyRelease("\x1b[1;129:2B"), false, "down repeat");
	assert.equal(isKeyRelease("\x1b[B"), false, "plain down");
	assert.equal(isKeyRelease("\r"), false);
});
