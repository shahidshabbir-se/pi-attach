import type { Component, TUI } from "@earendil-works/pi-tui";

type Container = Component & { children: Component[] };
type MutableTui = TUI & { children: Component[] };

/** The fullscreen layout entry the host gives the parent transcript. */
type LayoutEntry = {
	component?: Component;
	basis?: number | "auto";
	grow?: number;
	shrink?: number;
	minSize?: number;
};

/** The private slice of Pi's fullscreen TUI this adapter needs. */
type LayoutHost = {
	mode?: "regular" | "fullscreen";
	layoutRoot?: { entries?: LayoutEntry[] };
};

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
	const headerComponent = doc.children[0] as Container;
	const loadedComponent = doc.children[1] as Container;
	const pendingComponent = pending as Container;
	const statusComponent = status as Container;
	const aboveComponent = above as Container;
	const footerComponent = footer as Container;
	// The footer stays: it is Pi's own chrome and its render slot is re-assigned
	// by the host, so patching it here would be unreliable.
	const pendingRender = pendingComponent.render;
	const statusRender = statusComponent.render;
	const headerRender = headerComponent.render;
	const loadedRender = loadedComponent.render;
	const aboveRender = aboveComponent.render;
	const empty = () => [];
	let active = false;
	let current = transcript;
	let chromeHidden = false;
	let aboveBlankHidden = false;
	const layoutHost = tui as unknown as LayoutHost;
	let viewportEntry: LayoutEntry | undefined;
	let viewportMinSize: number | undefined;

	// Pi's above-editor widget container always starts with a blank spacer, even
	// when it has no widgets. While a child owns the whole viewport that spacer
	// is the blank row between the top of the screen and the child's first row.
	const renderAbove = (width: number): readonly string[] => {
		const lines = aboveRender.call(aboveComponent, width);
		if (!aboveBlankHidden || lines.length === 0) return lines;
		const plain = lines[0]!.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
		return plain.trim().length === 0 ? lines.slice(1) : lines;
	};
	const hideAboveLeadingBlank = (hidden: boolean) => {
		if (hidden === aboveBlankHidden) return;
		aboveBlankHidden = hidden;
		if (hidden) {
			aboveComponent.render = renderAbove;
		} else if (aboveComponent.render === renderAbove) {
			aboveComponent.render = aboveRender;
		}
	};

	/**
	 * Fullscreen Pi always gives the transcript scroll view at least one row
	 * (`minSize: 1`). A child composited into the editor slot therefore cannot
	 * reach the top of the screen unless that row is released. Claim it while
	 * the child owns the display, and put it back exactly as it was afterwards.
	 *
	 * The layout is validated before it is touched: the first entry must be the
	 * scroll view whose only child is the document we are already swapping. In
	 * regular mode there is no layout root and this is a no-op.
	 */
	const claimViewport = (enabled: boolean): boolean => {
		if (!enabled) {
			hideAboveLeadingBlank(false);
			if (viewportEntry) {
				viewportEntry.minSize = viewportMinSize;
				viewportEntry = undefined;
				viewportMinSize = undefined;
			}
			return true;
		}
		if (layoutHost.mode === "fullscreen" && !viewportEntry) {
			const entries = layoutHost.layoutRoot?.entries;
			if (!Array.isArray(entries) || entries.length !== 2) return false;
			const entry = entries[0];
			if (!entry || !container(entry.component) || entry.component.children[0] !== document) return false;
			const minSize = entry.minSize;
			if (typeof minSize !== "number" || !Number.isFinite(minSize) || minSize < 0) return false;
			viewportEntry = entry;
			viewportMinSize = minSize;
			entry.minSize = 0;
		}
		hideAboveLeadingBlank(true);
		return true;
	};
	const hideDocumentChrome = (hidden: boolean) => {
		if (hidden === chromeHidden) return;
		chromeHidden = hidden;
		if (hidden) {
			headerComponent.render = empty;
			loadedComponent.render = empty;
		} else {
			if (headerComponent.render === empty) headerComponent.render = headerRender;
			if (loadedComponent.render === empty) loadedComponent.render = loadedRender;
		}
	};
	return {
		/**
		 * Whether the ordinary editor owns the keyboard. A selector or dialog
		 * mounted in the editor slot is also a child of that container, but it is
		 * not the editor: `/resume`, `/model` and extension dialogs must keep
		 * Up/Down, Enter and Esc instead of moving the Agent List beneath them.
		 * A focused editor with its autocomplete open also owns the viewport.
		 */
		editorFocused(): boolean {
			const focused = (tui as unknown as { getFocusedComponent(): Component | null }).getFocusedComponent();
			if (!focused || !(editor as Container).children.includes(focused)) return false;
			return (focused as Component & { capturesViewportInput?: boolean }).capturesViewportInput !== true;
		},
		/**
		 * Whether some component other than the editor or `owned` has focus.
		 * A native picker or another extension's modal must keep every key;
		 * the Agent List and the inline child shortcut must not act beneath it.
		 * `owned` is normally the composited child, which is not in the editor
		 * slot but is still the view the Parent is driving.
		 */
		foreignFocus(owned?: Component): boolean {
			const focused = (tui as unknown as { getFocusedComponent(): Component | null }).getFocusedComponent();
			if (!focused || focused === owned) return false;
			return !this.editorFocused();
		},
		activate(): boolean {
			return this.activateWith(transcript);
		},
		/**
		 * Show another component in the chat slot, keeping Pi's chrome around it.
		 * `hideDocumentChrome` also blanks the Parent's header and loaded-resource
		 * rows, so a full child TUI does not appear under a duplicate Parent header.
		 *
		 * `takeViewport` releases the one transcript row fullscreen Pi reserves and
		 * trims the blank spacer above the editor widgets, so a child drawn in the
		 * editor slot is one contiguous screen from row 0 to its own footer. It
		 * defaults to `hideDocumentChrome` because a hidden document with a reserved
		 * blank row is exactly the top gap this avoids. The transcript release is
		 * fullscreen-only; the spacer trim applies in both TUI modes.
		 */
		activateWith(
			component: Component,
			options: { hideDocumentChrome?: boolean; takeViewport?: boolean } = {},
		): boolean {
			const takeViewport = options.takeViewport ?? options.hideDocumentChrome ?? false;
			if (active) {
				if (doc.children[2] !== current) return false;
				if (!claimViewport(takeViewport)) return false;
				doc.children[2] = component;
				current = component;
				hideDocumentChrome(options.hideDocumentChrome ?? false);
				tui.requestRender(true);
				return true;
			}
			if (
				doc.children[2] !== original ||
				pendingComponent.render !== pendingRender ||
				statusComponent.render !== statusRender
			) {
				return false;
			}
			// Validate and claim before mutating any other slot: a refusal must leave
			// the Parent exactly as it was so the caller can fall back to a handoff.
			if (!claimViewport(takeViewport)) return false;
			doc.children[2] = component;
			current = component;
			pendingComponent.render = empty;
			statusComponent.render = empty;
			hideDocumentChrome(options.hideDocumentChrome ?? false);
			active = true;
			tui.requestRender(true);
			return true;
		},
		restore(): void {
			if (!active) return;
			if (doc.children[2] === current) doc.children[2] = original;
			if (pendingComponent.render === empty) pendingComponent.render = pendingRender;
			if (statusComponent.render === empty) statusComponent.render = statusRender;
			hideDocumentChrome(false);
			claimViewport(false);
			active = false;
			current = transcript;
			tui.requestRender(true);
		},
	};
}
