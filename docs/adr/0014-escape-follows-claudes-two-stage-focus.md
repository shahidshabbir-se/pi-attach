# Escape follows Claude's two-stage focus, and the Agent List looks like Claude's

Claude Code's agent panel is navigated by focus, not by a separate mode: entering an agent leaves the list focused, `↑`/`↓` move its selection, `Enter` switches, and the first `Esc` only gives the arrows back to the agent. From the agent, `Esc` stops the running child. We adopt that behaviour rather than the earlier safe `Esc`-returns rule, because the two products should be predictable to the same hands.

The user-facing rules are:

- The Agent List keeps focus when a child opens.
- `Esc` with the list focused blurs it and touches nothing else.
- `Esc` with a live child focused stops that Task. `x` in the list remains the explicit stop.
- `Esc` with a finished viewer focused closes the viewer.
- `Enter` on `main` returns to the Parent; returning does not require `Esc`.
- The Parent row reads `● main` while main is active and `◯ main` while a child is open.
- Keyboard selection is the `❯` marker alone; mouse hover keeps Pi's themed row background.
- Context hints sit above the list and say what `Esc` means in the current focus.

Stopping on `Esc` is destructive, so a child keeps the key when its own screen advertises a dismissible action: a dialog's `esc to cancel`/`esc to close`, or a running turn's `esc to interrupt`. The guard reads the child's keyboard-owning rows rather than the whole screen: Pi draws the editor — and every dialog or picker it mounts in the editor slot — between two full-width rules, so the guard reads the bottom-most rule-delimited block plus the last few rows. That is what lets a picker's hint count when the child's own Agent List, footer or a padded list push it more than eight rows above the bottom, while a transcript line that merely mentions Escape or names a picker is never read as an open dialog. It is a heuristic, not an API from the child, so a false positive only makes `Esc` go to the child; `x` still stops the Task explicitly. When PTY is unavailable, a child's guardrail dialog is forwarded to the Parent, and that dialog owns the keyboard until it is answered, so `Esc` cancels it instead of stopping the Task behind it.

Consequence: `Esc` is no longer a non-destructive way to leave a live child. `Ctrl-]` is. The full-screen handoff still returns with its own detach path because no Agent List is visible there. The reconstructed RPC view follows the same two-stage rule so keyboard expectations do not change with the transport.
