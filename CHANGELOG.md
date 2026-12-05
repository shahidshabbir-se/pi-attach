# Changelog

## [0.3.11] - 2026-12-05

- When the Agent List has focus, `x` stops the selected live Task even if it is already on screen. When the input has focus, `x` types normally. Nested Tasks stop through their owner without stopping unrelated Tasks.

## [0.3.10] - 2026-12-04

- Deliver background Task results on the Parent's next model request after the active tool batch, instead of waiting for the entire Parent run to finish. If the Parent is idle, the result starts a new turn.
- Tell the Parent to avoid repeating delegated work or acting on pending findings. If no independent work remains, it should end its turn and wait for the completion notification.

## [0.3.9] - 2026-12-04

- Report final responses cut off by the model's output-token limit as failed Tasks in PTY and RPC. A later successful response can still recover the Task.
- Let the parent continue a finished Task it owns with `task({ resume: "sa-…", prompt: "…" })`, preserving its handle and saved session. Guide the parent to verify what is missing and prefer resume over launching a replacement.

## [0.3.8] - 2026-12-03

- Fix Down from the child input when its top border contains a long model or activity label. Down now focuses the Parent Agent List from empty input or the last line of a draft without stopping the child or losing the draft.

## [0.3.7] - 2026-12-03

- In an attached child, Down at the bottom of a wrapped draft focuses the Parent Agent List without losing the draft. Down above the last line still moves the cursor; pickers and autocomplete keep their keys.
- Added a real-TUI regression probe for Down from an empty, focused child input selecting `main`. The intermittent failure reported in a user session was not reproduced.

## [0.3.6] - 2026-12-02

- PTY children no longer inherit the Parent's Herdr pane identity, preventing nested sessions from reporting against the Parent's pane.
- Down on a single-line child draft returns to the Agent List without losing the draft; autocomplete retains its keys and Esc dismisses it without stopping the child.

- `task.model` now accepts a declared role or an exact `provider/model-id`. Unknown roles, bare ids, malformed ids, unavailable models, and an exact model that conflicts with `forceModel` all fail before launch instead of warning and falling back. Role requests keep `forceModel`'s historical precedence. Model requests now actually reach the child; previously the per-Task value was validated but not stored on the queued Task.
- Add per-Task `reasoning` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). It overrides the agent's `effort`, reaches both PTY and RPC children as `--thinking`, survives resumes, and is rejected when the selected model does not support that level, so Pi cannot silently clamp it.
- Persist each Task's resolved model and reasoning with the Parent's session and replay them, so resuming a restored Task keeps the same model and effort.
- **Resume a finished nested Task from the root, through its owner.** While the child that spawned it is still running, a finished nested row stays in the Agent List and `Enter` asks for a fresh instruction; the prompt names the destination. The instruction is routed over the PTY control channel to the owner, which resumes the Task in its own session, with its own model, reasoning level, depth and worktree — the root never launches or adopts it. The owner refuses a live nested Task, one with no saved session, an empty instruction, a session open in a real Pi TUI viewer, or a previous process that has not exited, so a session never gets two writers. Once the owner finishes the nested rows are gone and resume is unavailable. Covered by `test/nested-resume.test.ts`, the nested-control/PTY-protocol tests, and `test/nested-resume-e2e.py` (real Parent, holder and nested Pi processes against a local fake provider).
- **Nested Attach.** A composed child no longer draws its own Agent List under the Parent's: the Parent's list is the single tree. Under the PTY transport, nested rows are selectable now — `Enter` asks the child that owns the nested PTY to open it, `x` stops that nested Task through its owner, and a focused nested screen's `Esc` stops the nested Task. Leaving the child restores its own list. RPC nested rows remain display-only, and routing covers the direct child's own Tasks (one level at the default `nesting.maxDepth: 2`).
- Agent List focus follows Claude more closely. `Enter` keeps the list focused; `↓` on the child's empty editor selects `main`; `↑` on `main` returns to the child's input; and `Esc` only blurs. `x` on another live row remains the explicit stop, but on the row already on screen it is typed into that child instead of stopping it. Covered by `test/tui-probe.py`, focused unit tests, and `test/live-focus.test.ts`, which drives a real local-provider Parent and child through a PTY.
- **Nested Delivery settlement is no longer a timer guess.** A child that delegated can receive a nested Task's Delivery after its first turn has ended, so the launcher now cancels any pending grace timer on `agent_start`, asks the child for control status (`isStreaming` / queued messages; a new `get_state` command on the PTY control channel) before emitting a Delivery, and keeps watching when the nested ledger lags. It also re-enters the hold when a nested Task appears after the grace check, instead of returning and leaving the Task wedged. These checks reduce the chance that a late Delivery is truncated; settlement is not an atomic handshake. Covered by deterministic RPC, PTY and lifecycle tests.

## [0.3.5] - 2026-11-30

- Clarify `task` tool guidance for broad exploration and independent substantial work, while keeping simple lookups direct.
- Press Down on an attached child's empty editor to focus the Parent Agent List without stopping the child. Child pickers and nonempty editors keep their keys; use the child's `/agents` picker to manage nested Tasks.

## [0.3.4] - 2026-11-30

- Input ownership is decided by what is actually focused. Up/Down reach an attached child's own `/agents` picker, editor and autocomplete when the Parent Agent List is blurred, instead of moving the list behind them. Native `/resume` is recognised in both the Parent and an attached child, so its arrows and Enter stay with the picker and Esc closes the picker rather than stopping the Task or closing a finished viewer. The Agent List also treats a selector mounted in the editor slot as foreign focus, not as the editor.
- The `Esc` guard reads only the child's keyboard-owning rows — the bottom-most rule-delimited block, where Pi draws its editor and mounts every dialog, plus the last rows of the screen — instead of a fixed eight-row tail. An attached child's own Agent List and footer can push its `/agents` picker hint to row 28 of 37, and a padded `/resume` list hides its header even higher; both kept Esc before, but the tail rule missed them and stopped the running child. Transcript rows no longer count as an open dialog.
- Added `test/tui-input-probe.py` (also `npm run test:tui-input`): a real-PTY regression probe for attached-child `/agents`, attached-child `/resume`, and Parent `/resume` with a Subagent active.

## [0.3.3] - 2026-11-30

- **Native `/resume` tree.** Every Subagent session is now written into the Parent's Pi session directory with a `parentSession` link, so `/resume` shows the Parent and its Subagents as one thread. Nested Tasks appear under the child that spawned them, on both PTY and RPC transports.
- Session ownership is recorded per Task. A resume continues a file in place only when the Task marker, Parent link and location all match; the Parent/sibling files, another Task's session, and same-Parent files without a marker are refused or copied with a new id. Sources are never rewritten, so a live writer cannot lose an append to a header rename.
- Legacy sessions in `subagents/` are copied into the Parent's directory and linked the first time they are resumed; their old file is left intact, and a stale copy is never reused. Header fields are not trusted for filenames.
- **Guarded child `/resume`.** A child sharing the Parent's session directory could previously select the Parent or a sibling from `/resume` and append to a live history. Every PTY, RPC, and reopened-viewer child now loads a session guard explicitly (even with `extensions: none`) and cancels the switch at Pi's `session_before_switch` event. The guard is allow-list based: `/new`, the child's current and remembered sessions, Task-marked sessions, and forks whose ancestry reaches them are allowed; the Parent, marked siblings, lateral `/new` roots, other Parents' sessions, and unreadable or otherwise unowned targets are refused. The live manifest is checked before the header, so a live file with an unreadable header is still protected.
- **Guarded Parent `/resume`.** The Parent also refuses a `/resume` target that is a running or queued Task, a prepared child file, a PTY child still held across settlement, or a session open in a reopened viewer. A finished Task's session is allowed, so its history can still be opened directly once no process is writing it.
- Only sessions with real entries are resumable; a header-only failed launch is cleaned up, and a resumed session without a recorded system prompt gets the agent prompt again. A prepared copy that no child ever wrote to is removed even though it contains the source's entries, and an ownership mismatch is reported before a Task is queued instead of failing every launch. A preparation failure on the RPC transport settles once and cleans up without touching an uninitialized session record.
- Support files (prompt, ledger, filtered MCP directory) stay in `<parent session dir>/subagents/`, so the picker sees sessions only.
- Documented the unavoidable Pi limits: direct `/resume` does not re-apply agent launch restrictions, custom `--session-dir`/worktree cwd filtering, `pi -c` selecting a child (including a removed worktree cwd), and a child's `/new` appearing as a root until relinked.

## [0.3.2] - 2026-11-30

- The `@` menu ranks agents the way Claude ranks peer mentions: by name prefix, shortest name first, with no description fallback, so a partly typed filename keeps its own rows above unrelated agents. Agent rows now show the description's opening sentence instead of the whole model briefing.
- Add `explore` and `web-researcher` routing guidance to the `task` tool only when those agents exist in the roster.

## [0.3.1] - 2026-11-30

- Type `@` in the editor to pick a declared agent. `explore`, `general-purpose` and user agents stack above file suggestions; choosing one inserts `@explore ` and the Parent delegates with its own prompt. `@agent-Explore` is accepted as an explicit alias.
- Attach now gives a live PTY child the whole area the Parent uses for its own conversation and editor, with its own Pi TUI, editor and footer intact instead of a small panel with duplicate navigation chrome. The Parent Agent List stays below; the list keeps focus when the child opens, as in Claude, so `↑`/`↓` move its selection, `Enter` switches agents or selects `main` to return, and `Esc` only blurs. A second `Esc` on the focused live child stops it (a child dialog or `esc to interrupt` keeps the key), while `Ctrl-]` always returns without stopping the child. A Task that settles closes its inline view so the Delivery arrives. Keys, paste, mouse, wheel, resize and scroll go to the child. Sessions whose mirror cannot expose cells safely fall back to the existing full-screen handoff.
- The Agent List follows Claude's presentation: `● main`/`◯ main` for the active view, `❯` for keyboard selection without a full-row background, mouse hover on Pi's themed background, and contextual navigation hints above the list.
- Finished PTY Tasks reopen their real Pi session in the same inline view.
- Default nesting depth is 2, allowing one nested Subagent level.

## [0.3.0] - 2026-11-30

- Run interactive Subagents in native Pi TUIs using PTYs by default; detach with Ctrl-] and reattach while work continues.
- Fall back to RPC and the reconstructed view when PTY support is unavailable or Pi is not interactive.
- Preserve custom Task names when restoring parent sessions.

## [0.2.4] - 2026-11-29

- Improve navigation performance for long subagent transcripts by caching transcript bodies and limiting invalidation to the viewed task.

## [0.2.3] - 2026-11-28

- Fix arrow-key navigation in `/agents` while tasks are running.
- Click a completed delivery in fullscreen mode to toggle tool-output expansion.

## [0.2.2] - 2026-11-28

- Improve agent navigation with stable selection, contextual hints, and native selected-row highlighting.

## [0.2.1] - 2026-11-28

- Run bundled agents in the parent directory by default; worktrees are explicitly requested per task or agent.
- Explain that worktree isolation requires an existing commit when the repository has no HEAD.

## [0.2.0] - 2026-11-28

- **Worktree isolation.** `worktree: true` in an agent file or `isolate: true` per Task runs that Task in `~/.pi/agent/worktrees/<taskId>` (configurable with `worktree.dir`) on branch `pi-attach/<slug>-<id>`. Checkouts live outside every repository; reaping only touches checkouts whose marker names the same repository. The Delivery reports the branch, diffstat and merge command. `worktree.cleanup` chooses whether the checkout survives; the branch always does. Orphaned worktrees from a killed Parent are reaped at startup, committing their edits first.
- **Per-agent limits.** `maxTurns`, `effort`, `skills`, `mcpServers`, `hooks`, `memory` and `context` in agent frontmatter, overridable with `agentLimits` in config. Every value is validated before the child starts. `mcpServers` filters connections, not tools: the child runs against a mirrored agent directory whose `mcp.json` holds only the servers it named.
- **Nesting.** Children carry `PI_SUBAGENT_DEPTH`; `task` is withheld at `nesting.maxDepth` (default `1`). Above it, a child publishes its Task list to a ledger, the Parent draws those Tasks as indented rows with `(+N)` counts, and a child that delegated is held open until its follow-up turn carries the nested result.
- **Environment seam.** `LaunchRequest` now carries `environment` and `limits`; `inheritEnvironment` is the Parent-directory implementation.
- The Subagent view shows the worktree branch under its header.
- Delivery changes list untracked files by name, not just a count.
- `npm run typecheck` (TypeScript) joins the test commands.

## [0.1.0] - 2026-11-28

First release.

- `task` delegates to a background Subagent: one `pi --mode rpc` child per Task, its own context, its own nested session directory.
- Agent List below the editor: live Tasks only, status glyphs, elapsed time, live token counts, `+N more` overflow.
- Attach: the child's transcript replaces the parent's view using Pi's own user-message, Markdown and tool components, with the child's usage and `Esc` back.
- Steering and queueing from the view, and resuming a finished Subagent in its own session.
- `/agents` picker for live and finished Tasks.
- Bundled `Explore` and `general-purpose` agents, overridable by name from `~/.pi/agent/agents`.
- Layered model choice through roles, `forceModel`, and `budget.maxTokensPerTask`.
- Guardrail dialogs forwarded to the parent, naming the agent that asked.
- Configurable key, concurrency, row cap, glyphs, animation, message mode and mouse support.
