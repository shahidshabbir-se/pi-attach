import type { Component, TUI } from "@earendil-works/pi-tui";

type Container = Component & { children: Component[] };
type MutableTui = TUI & { children: Component[] };

function container(value: unknown): value is Container {
	return typeof value === "object" && value !== null && Array.isArray((value as Container).children) && typeof (value as Component).render === "function";
}

/**
 * Pi has no public transcript-switching API. This adapter is deliberately
 * isolated: validate the installed host layout before touching it, and restore
 * only the exact components and render functions we replaced.
 */
export function createScreenSwap(tui: TUI, selector: Component, transcript: Component) {
	const root = (tui as MutableTui).children;
	if (!Array.isArray(root) || root.length !== 7) return undefined;
	const [document, pending, status, above, editor, below, footer] = root;
	if (![document, pending, status, above, editor, below, footer].every(container)) return undefined;
	if (!(below as Container).children.includes(selector)) return undefined;
	const doc = document as Container;
	if (doc.children.length !== 3 || !container(doc.children[2])) return undefined;
	const original = doc.children[2]!;
	const pendingComponent = pending as Container;
	const statusComponent = status as Container;
	const footerComponent = footer as Container;
	// The footer stays: it is Pi's own chrome and its render slot is re-assigned
	// by the host, so patching it here would be unreliable.
	const pendingRender = pendingComponent.render;
	const statusRender = statusComponent.render;
	const empty = () => [];
	let active = false;
	return {
		editorFocused(): boolean {
			const focused = (tui as unknown as { getFocusedComponent(): Component }).getFocusedComponent();
			return (editor as Container).children.includes(focused);
		},
		activate(): boolean {
			if (active) return doc.children[2] === transcript;
			if (
				doc.children[2] !== original ||
				pendingComponent.render !== pendingRender ||
				statusComponent.render !== statusRender
			) {
				return false;
			}
			doc.children[2] = transcript;
			pendingComponent.render = empty;
			statusComponent.render = empty;
			active = true;
			tui.requestRender(true);
			return true;
		},
		restore(): void {
			if (!active) return;
			if (doc.children[2] === transcript) doc.children[2] = original;
			if (pendingComponent.render === empty) pendingComponent.render = pendingRender;
			if (statusComponent.render === empty) statusComponent.render = statusRender;
			active = false;
			tui.requestRender(true);
		},
	};
}
