# Subagent UI contract

Everything here is drawn by Pi. Nothing opens a pane, tab, or terminal popup.

## Agent List (below the editor)

Shown while at least one Task is **live** (running or queued), plus the Task currently being viewed. Otherwise the region is absent.

```
  ↑↓ select · enter switch · x stop · esc focus child
◯ main
❯ ● Explore  List ADR files in docs                    running · 2m07s · 22.3k tok
  ● General  Summarize the docs folder                 running · 12s · 8.9k tok
```

A finished Task keeps its row only while you are viewing it; otherwise it leaves the list on settle.

- **Marker** — `❯` while the list has focus. Keyboard selection is the marker alone: there is no full-row background. Mouse hover keeps Pi's native selected-row background, so pointer feedback stays distinct from selection.
- **Status glyph** — `●` running, `◌` queued, `✓` done, `✗` failed, `■` stopped. The Parent row shows `● main` while main is the active view and `◯ main` while a child is open.
- **Label** — agent name, then the Task's **Name**: the short Title Case phrase the Parent supplies when it delegates, falling back to the delegated prompt. Names lose trailing punctuation and are shortened with a single `…` at 48 columns. The live Activity belongs to the Subagent view, so rows do not flap while tools run.
- **Metadata**, right-aligned: state, elapsed time and total tokens (`done · 28s · 8.9k tok`). Token counts only ever grow: cumulative session stats and per-response stream updates are merged by maximum, so a figure never flickers downwards. Cost appears only on the focused or viewed row. Below 56 columns tokens disappear, below 48 elapsed time, and a row never wraps.
- **Overflow** — more than `maxRows` Tasks collapse into `+N more` rows, keeping the selection visible.
- **Finished Tasks leave the list** when they settle. Their Delivery stays in the transcript, and `/agents` opens their transcript again.
- **Hint** — above the list, Claude-style. While the list has focus it names the keys for the current context; while a child has focus it warns that `Esc` stops the child. Without focus it says `N running · ↓ to manage`.

## Subagent view (Attach)

Selecting a Task opens it in place. The reconstructed view replaces the visible conversation and keeps the editor, both widget rows and the footer; the inline PTY view replaces the editor and keeps the Parent transcript, Agent List and footer.

With the default PTY transport, selecting a live Task gives the child the whole area the Parent uses for its own conversation and editor, so the child looks and behaves like the main agent: its own transcript, input, status and footer, with the Parent Agent List still below it. There is no second header or footer around the child. While the child is composed, its own Agent List is hidden and the nested tree belongs to the Parent list, so the two lists are never drawn on top of each other. The list keeps focus when the child opens, as Claude's does: `↑`/`↓` move the selection, `Enter` switches to the selected Task (or selects `main` to return), nested rows open through the child that owns them, and `Esc` only blurs the list. `↓` on the child's empty editor returns to the list on `main`; from `main`, `↑` leaves the list for the child's input. `x` on the row already on screen is typing — it blurs into that child instead of stopping it — while `x` on another live row is the explicit stop. Once the child owns focus, `Esc` stops a live child (or the nested Task shown in it); a child that is showing a dialog or a running turn's `esc to interrupt` hint gets the key instead, and a finished viewer closes. `Ctrl-]` always returns to the Parent while the child keeps running, and a Task that settles closes its inline view so the Delivery is not held behind a finished child. Keys, paste, wheel and clicks go to the child. If the mirror cannot expose screen cells, the same child is shown through the full-screen handoff instead; that path leaves the child's own Agent List visible, because the Parent list is not on screen. If PTY is unavailable, `handoff` is false, or the terminal cannot be composited or handed over, Attach shows the reconstructed transcript described below.

```
◇ Explore · List ADR files in docs                          (Parent transcript)
✓ Explore · List ADR files in docs — completed · ctrl+o · /agents to view
```
```
● Explore · List ADR files in docs  running · 42s
worktree pi-attach/list-adr-files-abc123                     (only for worktree Tasks)
──────────────────────────────────────────────────────────
From main
 Inspect the extension source files.
The source is split into a registry and an adapter.
$ ls src                      (native tool card, ctrl+o to expand)
● read tasks.ts
@Explore · ↓ manage · esc stop                           (above the editor)
```

- The delegated prompt is Pi's own user-message component, labelled **From main**, so the block matches the Parent exactly, including its horizontal inset from Pi's `outputPad` setting. Steering messages use the same component under **From you**.
- Assistant text is Plain Pi Markdown: no bullet, no decoration.
- Tool calls use Pi's own renderers where one exists, so `ctrl+o` expands them exactly as in the Parent.
- A running Task ends with a live `<glyph> <activity>` line (`● read tasks.ts` by default); queued Tasks say so; a missing transcript is stated instead of showing an empty view.
- Finished Tasks print their own usage, because the footer belongs to the Parent session.
- A Worktree Task prints its branch under the header, so the view says which checkout it is.
- Selecting **main**, or pressing Esc in the reconstructed view after the list is blurred, returns to the Parent. Esc on a focused live child stops it, matching Claude.
- The inline child view has no extra header or footer: the child's own Pi TUI, including its editor and footer, fills the Parent's conversation area. The Agent List stays below it and the Parent footer stays at the bottom.
- In the inline view, the Agent List keeps focus when the child opens, like Claude's agent list; `↑`/`↓` move the selection, `Enter` opens the selected Task (or `main` closes the child view), and `Esc` blurs the list. `Esc` while a live child has focus stops that child; a child dialog or `esc to interrupt` keeps the key. Switching is never implicit. Every other key belongs to the child. `Ctrl-]` returns to the Parent without stopping a live child. `F4` scrolls the child's local viewport to the bottom. The wheel scrolls the local viewport, or is forwarded to a fullscreen child that enabled SGR mouse reporting.
- When a live Task settles while its inline view is open, the view closes and the Parent receives the Delivery immediately; the finished child is not left holding the screen.
- A finished Task in PTY mode opens its saved session in a fresh `pi --session <file>` TUI, inline like a live Task. That viewer is closed before the Parent resumes, and the Task can then be resumed normally.

## Parent transcript

- **Launch card** — one line in a padded tool box, agent as the subject: `◇ Explore · List ADR files in docs · ↓ to manage` while live. The hint disappears when the Task finishes. The box background follows the Task: `toolPendingBg` while live, `toolSuccessBg` when done, `toolErrorBg` on failure. Expanding with `ctrl+o` adds `Prompt:` and `Handle:`. In fullscreen mode, clicking a live card Attaches to that Task; a finished card leaves the click to Pi's normal expand/collapse behavior.
- **Delivery** — one padded line: `✓ General · Summarize the docs folder — completed · ctrl+o · /agents to view`. The `/agents` hint remains visible when expanded, alongside duration, tokens, cost and the answer Markdown. A long report never floods the Parent.

## Running indicator

A message to a running Subagent steers it by default; `{"messageMode": "queue"}` delivers it as a follow-up after the current work instead. Typing into a **finished** Subagent resumes its own session with that text.

A running Task uses a single static glyph (`●`) by default, so rows stay calm. `config.json` can animate it instead:

```json
{ "animation": { "frames": ["·", "•", "●", "•"], "intervalMs": 600 } }
```

Frames are drawn in the state colour; `intervalMs` is ignored when there is one frame. Glyphs themselves are configurable too, which is how a Nerd Font icon set is plugged in:

```json
{ "glyphs": { "queued": "◌", "done": "✓", "failed": "✗", "stopped": "■" } }
```

## Mouse

Fullscreen mode routes mouse events to the list: **click** a row to Attach (or `main` to return), **hover** to paint Pi's selected-row background under the pointer, and the **wheel** to move the selection and take focus. In the Parent transcript, **click** a live launch card to Attach to that Task; a finished card's click still toggles expansion. Inside an inline child screen, **press**, **move**, **drag** and **release** are re-encoded as SGR mouse events; the **wheel** is forwarded when the child enabled SGR mouse reporting, and scrolls the local viewport otherwise. Tool cards inside the reconstructed Subagent view keep their own click-to-expand. Regular mode leaves the mouse to the terminal, so every action above also has a key.

Hit-testing is unit-tested against the rendered layout. Delivery of mouse events to an extension widget has **not** been observed in this environment (the harness never forwarded any), so treat mouse support as implemented-but-unverified until it is seen working in a real terminal.

## Configuration

`~/.pi/agent/pi-attach.json` (or `$PI_ATTACH_CONFIG`); the package's own `config.json` is the development fallback:

| Key | Default | Meaning |
|---|---|---|
| `key` | `ctrl+shift+a` | Shortcut that focuses the Agent List |
| `concurrency` | `4` | Running Tasks at once; the rest queue |
| `maxRows` | `8` | Agent List rows before `+N more` |
| `messageMode` | `steer` | `queue` delivers a message after the current work |
| `animation` | `{ frames: ["●"], intervalMs: 1000 }` | One frame means a static glyph |
| `glyphs` | `◌ ✓ ✗ ■` | Per-state glyphs, for icon fonts |
| `models` | `{}` | Named model roles, e.g. `{ "fast": "provider/model" }` |
| `agentModels` | `{}` | Role or model per agent name; `"*"` is the default |
| `forceModel` | unset | Role or id forced onto every Subagent; role requests are forced, a conflicting per-Task exact model is rejected |
| `budget.maxTokensPerTask` | unset | Stop a Task that spends more than this |
| `agentLimits` | `{}` | Per-agent limits that override the agent file, e.g. `{ "Explore": { "maxTurns": 30 } }`; `"*"` is the default |
| `worktree.enabled` | `true` | Kill switch for worktree isolation; `false` runs every Task in the Parent's directory |
| `worktree.cleanup` | `when-clean` | `when-clean` keeps a worktree that has changes, `always` commits leftovers and reclaims it, `never` keeps everything |
| `worktree.dir` | `~/.pi/agent/worktrees` | Where checkouts are created; `~` is expanded, and any path works |
| `nesting.maxDepth` | `2` | How deep Subagents may delegate; `1` means they cannot |
| `transport` | `pty` | `pty` runs a real interactive child; `rpc` reconstructs its events in Pi |
| `handoff` | `true` | With `transport: "pty"`, `Enter` attaches to the child (inline, or a full-screen fallback) |

`transport: "pty"` needs the optional `node-pty`, `@xterm/headless` and `@xterm/addon-serialize` packages. When they are missing, or Pi is not in its interactive TUI, Tasks run over RPC and their transcript is reconstructed from the event stream. `transport: "rpc"` forces that path; `handoff: false` keeps the PTY child but uses the reconstructed view for Attach. A mirror that cannot expose cells still attaches, through the full-screen handoff.

## Worktrees, orphans, and what you will see

A Worktree Task runs in `~/.pi/agent/worktrees/<taskId>` (configurable with `worktree.dir`) on branch `pi-attach/<slug>-<id>`, so parallel writers never share a tree and the Parent's checkout stays clean. The working directory is reclaimed according to `worktree.cleanup`; the branch is kept unless the Task changed nothing at all.

A Parent that is killed cannot clean up after itself, so starting Pi in a repository reaps worktrees whose owning process is gone and reports `Reaped 2 stale subagent worktrees.`. Reaping commits uncommitted edits to the branch before removing the checkout, so it is lossless.

The Delivery states the things that are easy to get wrong: a worktree is a working directory, not a sandbox — a Task given an absolute path can still write into the Parent's tree — the worktree branches from `HEAD`, so **uncommitted Parent edits are not in the child's checkout**; and a directory that is not a git repository cannot be isolated — an explicit `isolate: true` fails the Task, while an agent's own `worktree: true` falls back to the Parent's directory and says so.

## Nested rows

With `nesting.maxDepth` above `1`, a child's own Tasks appear under it, indented, while they are live. A finished nested Task keeps its row while the child that spawned it is still running:

```
main
❯ general-purpose  Nested check (+1)                        running · 21s · 5.0k tok
  └ ● Explore  List files                                   running · 15s · 2.1k tok
```

`(+N)` counts the descendants a Task has. The parent row is the one to attach to or stop directly. Nested rows are selectable under the PTY transport: `Enter` asks the child that owns the nested PTY to open a live one, `x` stops that nested Task through its owner, and `Esc` on a focused nested screen stops the nested Task rather than its parent. While a child is composed inline its own Agent List is hidden, so the tree is drawn once by the Parent; leaving the child restores it. With RPC the rows stay informative, because there is no child PTY to route to. A child that delegated is held open until its follow-up turn carries the nested result, which is why the parent row keeps saying `running` after the child's first turn ends.

`Enter` on a **finished** nested row asks for a fresh instruction, and the hint above the list says `enter resume` instead of `enter view`. The prompt names the destination — `Resume Explore · List files in its own session, through General-purpose · Nested check` — because the text goes into the nested Task's session, not to the child whose screen is nearby. The instruction is routed to the child that spawned the Task; that child continues the Task's own session with the same model, reasoning level, depth and worktree, and the answer arrives in the child's session. The child refuses a nested Task that is still running (two writers), has no saved session, is open in a real Pi TUI viewer, or whose previous process has not exited, and the refusal is shown as a notification. Rows are read from the child's published ledger, so a row that lags behind reality is answered by the owner rather than trusted by the Parent. Once the child finishes, its nested rows are gone and those sessions are reachable only through Pi's own `/resume`; the Parent never adopts them.

## /agents

A picker of live and finished Tasks, newest finished first:

```
Subagents
❯ Explore · List ADR files in docs · done · 28s · 8.9k tok
  General · Summarize the docs folder · done · 12s · 2.1k tok
```

Enter Attaches to that Task; under PTY it opens the child's screen inline (or takes the terminal when compositing is unsupported). Esc closes. This is the only way back to a finished Task once its row has left the Agent List, and it matches Claude's `/tasks` route.

## Keys

| Key | Where | Effect |
|---|---|---|
| `↓` on an empty editor | Agent List | Focus the list (`main` from a child editor; the viewed Task from the Parent editor) |
| `↑` `↓` | Agent List | Move the selection; `↑` on `main` leaves the list for the editor |
| `Enter` | Agent List | View the selected Task, open a live nested Task, resume a finished nested one through its owner, or `main` to return |
| `x` | Agent List | Stop another selected live Task (or nested Task through its owner); on the row already on screen, type `x` into that child instead |
| `Esc` | Agent List | Leave the list; a live child keeps running |
| `Enter` | Subagent view | Steer, queue (per `messageMode`), or resume a finished Subagent with that text |
| `↓` | Subagent view | Focus the Agent List |
| `Esc` | Subagent view | Stop a focused live child or nested Task; return to the Parent otherwise |
| `↑` `↓` | Inline child view | Move the Agent List selection; `Enter` switches, `Esc` blurs the list |
| `Esc` | Inline child view | Stop the focused live child; a finished viewer closes. Child dialogs and `esc to interrupt` keep the key |
| `Ctrl-]` | PTY view | Return to the Parent; a live child keeps running, a finished viewer closes |
| `F4` | Inline child view | Scroll the child's local viewport to the bottom |
| `ctrl+o` | everywhere | Expand tool output, prompts, and results |
| configured key (`ctrl+shift+a`) | anywhere | Focus the list directly |

Terminals using the Kitty keyboard protocol send a release event for every press (`…:3B`). Releases are ignored, so one press moves the selection one row.

## Known limits

- Nested Attach and nested resume work one level deep: the Parent routes to its direct child's own Tasks, which is exactly what `nesting.maxDepth: 2` (the default) produces. Both need the PTY transport, because the nested PTY and its session belong to that child; RPC nested rows are display-only. Deeper configured descendants are not routed from the Parent.
- A finished nested Task can be resumed only while the child that spawned it is running. A finished (or held-open finished) child is not a route: its rows go away with it, there is no rehydration, and the Parent never adopts the nested session. The new instruction is a single-line dialog, and a nested Task the owner has already pruned from its own list cannot be resumed.
- The view swap depends on Pi's internal layout; it refuses to draw and warns when the layout is unrecognised.
- PTY views only exist in Pi's interactive TUI; RPC and print parents use the reconstructed transcript.
- The inline child screen is an emulated viewport: text, colours and cursor are reproduced, but images, OSC 8 links, OSC 52 clipboard writes, terminal title/bell side effects, IME cursor placement and a child's alternate-screen scrollback are not. A mirror without cell snapshots falls back to the full-screen handoff instead of failing. Native pickers are recognised from their title and filter hints inside the child's editor slot, so a transcript line that happens to mention `/resume` is not read as an open dialog; `x` remains the explicit stop.
- The footer always describes the Parent session.
- `Esc` stops a focused live child, as Claude does. A child dialog, its native `/resume` picker or an `esc to interrupt` hint keeps the key, but that guard is a heuristic over the child's editor slot (the bottom-most rule-delimited block, where Pi mounts dialogs) and the last rows of its screen; transcript rows never count as an open dialog. A forwarded RPC dialog owns the keyboard while it is open. `x` in the Agent List is the explicit stop for another live row; on the row already on screen it is typing for that child. When the Agent List is blurred, Up/Down reach the child's own picker, editor and autocomplete instead of moving the list.
- A resumed Subagent reuses the prompt persisted in its session; `--append-system-prompt` is only applied when the session has no recorded prompt (legacy or header-only), so edits to the agent file normally affect new Tasks only (ADR 0008).
- Child sessions live in the Parent's session directory so `/resume` can show them threaded under it. The Parent's own `/resume` refuses a child that is still live, held, or open in a viewer, then allows it once finished. Opening a finished one directly with `/resume` (or `pi -c`) is a plain Pi session: it keeps the history, but pi-attach is not relaunching it, so the agent's `--tools`, `--no-extensions`, `--no-mcp`, `--agent-dir`, model, thinking, skill and hook flags are not guaranteed to be applied. Use the Agent List when those restrictions matter.
- A child's `/resume` can see the Parent and siblings because they share a session directory. pi-attach allows only sessions it can prove belong to that child — `/new`, its current and remembered sessions, and their forks — and refuses the Parent, siblings, lateral `/new` roots, and other unowned sessions at `session_before_switch`. A live manifest is checked before an unreadable header. A reopened real-TUI viewer and an RPC child load the same guard.
- When a non-default `--session-dir` is in use, Pi filters `/resume` by the session header's cwd. A worktree Task records the worktree path, so the Parent's local scope hides worktree children and a worktree child's scope hides the Parent and siblings; the all-projects scope still lists them. A `--session-dir` equal to the default is not filtered. This is a Pi limitation, not a pi-attach setting.
- `pi -c` chooses the most recently modified session in the directory, which can be a Subagent after it ran. If that child was a worktree Task whose checkout was released, its cwd is gone and `pi -c` stops at the missing-cwd selector (or exits in print/RPC mode); use `/resume` or `--session <parent>` when the Parent must be chosen exactly.
- A child's `/new` creates a Pi session without `parentSession`, so it appears as an unrelated root until it is resumed through Attach and linked. pi-attach does not rewrite a live session's header.
- Widths below ~60 columns are tested for truncation but are cramped by design.
