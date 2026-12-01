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
  const editorContainer = container([editor]);
  let focused: any = editor;
  const pending = container();
  const status = container();
  const footer = container();
  footer.render = () => ["parent footer"];
  const tui: any = { children: [doc, pending, status, container(), editorContainer, container([selector]), footer], requestRender() {}, getFocusedComponent: () => focused };
  return {tui, doc, chat, pending, status, footer, selector, editor, editorContainer, focus(component: any) { focused = component; }};
}

test("a selector mounted in the editor slot is not editor focus", () => {
  const f = fixture();
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.editorFocused(), true, "the normal editor owns the keyboard");

  // Pi mounts /resume, /model and extension dialogs inside the editor slot and
  // focuses the dialog. The Agent List must not intercept their keys.
  const nativePicker = { ...component(), capturesViewportInput: true };
  f.editorContainer.children[0] = nativePicker;
  f.focus(nativePicker);
  assert.equal(swap.editorFocused(), false, "a native picker in the editor slot owns the keyboard");
  assert.equal(swap.foreignFocus(), true, "the native picker is foreign focus, so no Agent List key may run");

  // The composited child is not in the editor slot, but the Parent is driving it.
  const child = component();
  f.focus(child);
  assert.equal(swap.foreignFocus(child), false, "the owned child view is not foreign focus");
  assert.equal(swap.foreignFocus(), true, "the picker is foreign focus while it owns the screen");

  // An editor's own autocomplete captures viewport keys too.
  f.editorContainer.children[0] = f.editor;
  (f.editor as any).capturesViewportInput = true;
  f.focus(f.editor);
  assert.equal(swap.editorFocused(), false, "editor autocomplete owns Up and Down");
  (f.editor as any).capturesViewportInput = false;
  assert.equal(swap.editorFocused(), true, "the editor owns the keyboard again once autocomplete closes");
  assert.equal(swap.foreignFocus(), false, "the ordinary editor is not foreign focus");
  f.focus(null);
  assert.equal(swap.foreignFocus(), false, "no focus does not block the Agent List");
});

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

test("a different component can reuse the chat slot and is restored the same way", () => {
  const f = fixture(); const transcript = component(); const composite = component();
  const swap = createScreenSwap(f.tui, f.selector, transcript)!;
  assert.equal(swap.activateWith(composite), true);
  assert.equal(f.doc.children[2], composite);
  assert.equal(swap.activateWith(composite), true, "re-showing the current component is idempotent");
  swap.restore();
  assert.equal(f.doc.children[2], f.chat);
  assert.equal(swap.activate(), true, "the transcript can be shown again after a composite closes");
  assert.equal(f.doc.children[2], transcript);
  swap.restore();
});

test("a full child can hide the Parent header without leaking it back", () => {
  const f = fixture(); const composite = component();
  const header = f.doc.children[0] as any; const loaded = f.doc.children[1] as any;
  const headerRender = header.render; const loadedRender = loaded.render;
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.activateWith(composite, { hideDocumentChrome: true }), true);
  assert.deepEqual(header.render(), []);
  assert.deepEqual(loaded.render(), []);
  swap.restore();
  assert.equal(header.render, headerRender);
  assert.equal(loaded.render, loadedRender);
  assert.equal(swap.activateWith(composite), true, "the normal transcript swap keeps the header");
  assert.deepEqual(header.render(), ["original"]);
  swap.restore();
});

test("a fullscreen child claims the reserved transcript row and restores it exactly", () => {
  const f = fixture(); const composite = component();
  const transcriptEntries: any = { component: { ...component(), children: [f.doc] }, basis: 0, grow: 1, shrink: 1, minSize: 1 };
  f.tui.mode = "fullscreen";
  f.tui.layoutRoot = { entries: [transcriptEntries, { component: component(), minSize: 1 }] };
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.activateWith(composite, { hideDocumentChrome: true }), true, "hiding the document claims its viewport");
  assert.equal(transcriptEntries.minSize, 0);
  assert.equal(f.doc.children[2], composite);
  swap.restore();
  assert.equal(transcriptEntries.minSize, 1);
  assert.equal(f.doc.children[2], f.chat);
  assert.equal(swap.activate(), true, "the normal transcript swap does not claim the viewport");
  assert.equal(transcriptEntries.minSize, 1);
  swap.restore();
});

test("a fullscreen claim can be refused without touching the Parent", () => {
  const f = fixture();
  f.tui.mode = "fullscreen";
  f.tui.layoutRoot = { entries: [{ component: component(), minSize: 1 }, { component: component(), minSize: 1 }] };
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.activateWith(component(), { hideDocumentChrome: true }), false, "an unrecognised transcript entry is not assumed");
  assert.equal(f.doc.children[2], f.chat);
  assert.deepEqual(f.pending.render(), ["original"]);
});

test("an explicit takeViewport=false leaves the transcript row alone", () => {
  const f = fixture(); const entry: any = { component: { ...component(), children: [f.doc] }, minSize: 1 };
  f.tui.mode = "fullscreen";
  f.tui.layoutRoot = { entries: [entry, { component: component(), minSize: 1 }] };
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.activateWith(component(), { hideDocumentChrome: true, takeViewport: false }), true);
  assert.equal(entry.minSize, 1);
  swap.restore();
});


test("claiming the viewport drops Pi's leading above-editor spacer and restores it", () => {
  const f = fixture(); const above = f.tui.children[3] as any;
  const original = () => ["", "  main", "❯ Explore"];
  above.render = original;
  const swap = createScreenSwap(f.tui, f.selector, component())!;
  assert.equal(swap.activateWith(component(), { hideDocumentChrome: true }), true);
  assert.deepEqual(above.render(), ["  main", "❯ Explore"], "the top gap row is not drawn");
  assert.equal(swap.activateWith(component(), { hideDocumentChrome: true, takeViewport: false }), true);
  assert.deepEqual(above.render(), ["", "  main", "❯ Explore"], "opting out keeps the spacer");
  swap.restore();
  assert.equal(above.render, original);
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
