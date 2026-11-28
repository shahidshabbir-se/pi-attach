# Navigation lives in the Pi TUI, not in a multiplexer

Subagent navigation is drawn by Pi: an **Agent List** rendered below the editor, and an **Attach** view that replaces the visible conversation with the Subagent's transcript. Nothing asks Herdr, tmux, or the terminal to open panes, tabs, or popups. Terminals differ (tmux, screen, Ghostty, plain SSH), so anything that delegates the view to a multiplexer only works for the developers who happen to use it. A first draft used Herdr's native `type = "popup"` bindings and was rejected for that reason; the Yazi popup plugin was a workaround, not a model.

Consequence: every navigation affordance must be expressible as Pi UI, and the entry keybinding is user-configurable rather than hardcoded to one terminal's prefix key.

Revised after testing: the first implementation drew Attach as a full-screen `ctx.ui.custom()` overlay. It looked like a modal laid over the conversation rather than a conversation of its own, and it fought Pi's scrolling, footer, and focus handling. Attach now swaps the chat component in place; see [ADR 0005](./0005-the-subagent-view-swaps-pis-chat-component.md).
