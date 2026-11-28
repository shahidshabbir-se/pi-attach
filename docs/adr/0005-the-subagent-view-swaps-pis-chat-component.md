# The Subagent view swaps Pi's chat component

Pi exposes no API for showing another transcript. `ctx.ui.custom()` and overlays draw *on top of* the conversation, which is why the first Attach implementation read as a modal: wrong background, competing scroll, and the Parent's footer still visible underneath.

Attach therefore swaps the host's chat component in place and restores it on the way back:

- Validate the installed layout first — seven root children, a three-child document container whose third child is the chat, and our own selector inside the below-editor widget. If any of that differs, refuse and tell the user instead of drawing something broken.
- Replace only the chat child; blank the pending-message and status render slots so the Parent's working indicator does not appear in the child's conversation.
- Keep the editor, both widget containers, and the footer. They are Pi's; re-creating them would lose keybindings, IME handling, and other extensions' statuses.
- Restore the exact components and render functions previously captured, and only if the slot still holds our transcript, so a competing extension is never clobbered.
- Take no keyboard input unless the editor currently holds focus; a guardrail dialog or another overlay must keep its keys.

Consequence: this module is the extension's only dependence on Pi internals. It is isolated in one file, covered by layout-validation tests, exercised by a real pseudo-terminal probe in both TUI modes, and expected to need attention after Pi upgrades. The footer keeps reporting the **Parent** session — model, context and cost — so the Subagent's own usage is printed inside its transcript.
