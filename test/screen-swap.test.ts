import assert from "node:assert/strict";
import { test } from "node:test";
import { createScreenSwap } from "../src/screen-swap.ts";

const component = () => ({ render: () => ["original"], invalidate() {} });
const container = (children: any[] = []) => ({ ...component(), children });
function fixture() {
  const chat = container();
  const doc = container([container(), container(), chat]);
  const selector = component();
  const editor = component();
  const pending = container();
  const status = container();
  const footer = container();
  footer.render = () => ["parent footer"];
  const tui: any = { children: [doc, pending, status, container(), container([editor]), container([selector]), footer], requestRender() {}, getFocusedComponent: () => editor };
  return {tui, doc, chat, pending, status, footer, selector};
}

test("switches the chat without replacing the editor, and restores the original", () => {
  const f = fixture(); const child = component(); const swap = createScreenSwap(f.tui, f.selector, child)!;
  const editor = f.tui.children[4]; const pendingRender = f.pending.render;
  assert.equal(swap.editorFocused(), true);
  assert.equal(swap.activate(), true);
  assert.equal(f.doc.children[2], child);
  assert.deepEqual(f.pending.render(), []);
  assert.equal(f.tui.children[4], editor);
  swap.restore();
  assert.equal(f.doc.children[2], f.chat);
  assert.equal(f.pending.render, pendingRender);
});

test("refuses unexpected layouts without mutation", () => {
  const f = fixture(); f.tui.children.pop();
  assert.equal(createScreenSwap(f.tui, f.selector, component()), undefined);
  assert.equal(f.doc.children[2], f.chat);
});

test("does not overwrite a competing extension during restore", () => {
  const f = fixture(); const child = component(); const other = component();
  const swap = createScreenSwap(f.tui, f.selector, child)!;
  assert.equal(swap.activate(), true); f.doc.children[2] = other; swap.restore();
  assert.equal(f.doc.children[2], other);
});
