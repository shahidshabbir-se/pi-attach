# Subagent UI contract

Everything here is drawn by Pi. Nothing opens a pane, tab, or terminal popup.

## Agent List (below the editor)

Shown while at least one Task is **live** (running or queued), plus the Task currently being viewed. Otherwise the region is absent.

```
  main
❯ ● Explore  List ADR files in docs                    running · 2m07s · 22.3k tok
  ● General  Summarize the docs folder                 running · 12s · 8.9k tok
  2 running · ↓ to manage
```

A finished Task keeps its row only while you are viewing it; otherwise it leaves the list on settle.

- **Marker** — `❯` while the list has focus. There is no gutter bar; the viewed Task is simply accented.
- **Status glyph** — `●` running, `◌` queued, `✓` done, `✗` failed, `■` stopped. The Parent row has no glyph, so a dot always means Task status.
- **Label** — agent name, then the Task's **Name**: the short Title Case phrase the Parent supplies when it delegates, falling back to the delegated prompt. Names lose trailing punctuation and are shortened with a single `…` at 48 columns. The live Activity belongs to the Subagent view, so rows do not flap while tools run.
- **Metadata**, right-aligned: state, elapsed time and total tokens (`done · 28s · 8.9k tok`). Token counts only ever grow: cumulative session stats and per-response stream updates are merged by maximum, so a figure never flickers downwards. Cost appears only on the focused or viewed row. Below 56 columns tokens disappear, below 48 elapsed time, and a row never wraps.
- **Overflow** — more than `maxRows` Tasks collapse into `+N more` rows, keeping the selection visible.
- **Finished Tasks leave the list** when they settle. Their Delivery stays in the transcript, and `/agents` opens their transcript again.
- **Hint** — while the list has focus, the key line; otherwise `N running · ↓ to manage`.

## Subagent view (Attach)

Selecting a Task replaces the visible conversation, keeping the editor, both widget rows, and the footer.

With the default PTY transport, selecting a live Task hands the terminal to the child's own Pi TUI; `Ctrl-]` returns to the Parent while the child keeps running. If PTY is unavailable, `handoff` is false, or the terminal cannot be handed over, Attach shows the reconstructed transcript described below instead.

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
@Explore · ↓ manage · esc main                              (above the editor)
```

- The delegated prompt is Pi's own user-message component, labelled **From main**, so the block matches the Parent exactly, including its horizontal inset from Pi's `outputPad` setting. Steering messages use the same component under **From you**.
- Assistant text is Plain Pi Markdown: no bullet, no decoration.
- Tool calls use Pi's own renderers where one exists, so `ctrl+o` expands them exactly as in the Parent.
- A running Task ends with a live `<glyph> <activity>` line (`● read tasks.ts` by default); queued Tasks say so; a missing transcript is stated instead of showing an empty view.
- Finished Tasks print their own usage, because the footer belongs to the Parent session.
- A Worktree Task prints its branch under the header, so the view says which checkout it is.
- Selecting **main**, or pressing Esc in the view, returns to the Parent without stopping anything. Esc in the Agent List only leaves the list.
- The hint above the editor is the only navigation chrome in this view.
- A finished Task in PTY mode opens its saved session in a fresh `pi --session <file>` TUI. That viewer is closed before the Parent resumes, and the Task can then be resumed normally.

## Parent transcript

- **Launch card** — one line in a padded tool box, agent as the subject: `◇ Explore · List ADR files in docs · ↓ to manage` while live. The hint disappears when the Task finishes. The box background follows the Task: `toolPendingBg` while live, `toolSuccessBg` when done, `toolErrorBg` on failure. Expanding with `ctrl+o` adds `Prompt:` and `Handle:`.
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

Fullscreen mode routes mouse events to the list: **click** a row to Attach (or `main` to return), **hover** to accent the row under the pointer, and the **wheel** to move the selection and take focus. Tool cards inside the Subagent view keep their own click-to-expand. Regular mode leaves the mouse to the terminal, so every action above also has a key.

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
| `forceModel` | unset | Role or id forced onto every Subagent, ignoring files and requests |
| `budget.maxTokensPerTask` | unset | Stop a Task that spends more than this |
| `agentLimits` | `{}` | Per-agent limits that override the agent file, e.g. `{ "Explore": { "maxTurns": 30 } }`; `"*"` is the default |
| `worktree.enabled` | `true` | Kill switch for worktree isolation; `false` runs every Task in the Parent's directory |
| `worktree.cleanup` | `when-clean` | `when-clean` keeps a worktree that has changes, `always` commits leftovers and reclaims it, `never` keeps everything |
| `worktree.dir` | `~/.pi/agent/worktrees` | Where checkouts are created; `~` is expanded, and any path works |
| `nesting.maxDepth` | `1` | How deep Subagents may delegate; `1` means they cannot |
| `transport` | `pty` | `pty` runs a real interactive child; `rpc` reconstructs its events in Pi |
| `handoff` | `true` | With `transport: "pty"`, `Enter` hands the terminal to the child |

`transport: "pty"` needs the optional `node-pty`, `@xterm/headless` and `@xterm/addon-serialize` packages. When they are missing, or Pi is not in its interactive TUI, Tasks run over RPC and their transcript is reconstructed from the event stream. `transport: "rpc"` forces that path; `handoff: false` keeps the PTY child but uses the reconstructed view for Attach.

## Worktrees, orphans, and what you will see

A Worktree Task runs in `~/.pi/agent/worktrees/<taskId>` (configurable with `worktree.dir`) on branch `pi-attach/<slug>-<id>`, so parallel writers never share a tree and the Parent's checkout stays clean. The working directory is reclaimed according to `worktree.cleanup`; the branch is kept unless the Task changed nothing at all.

A Parent that is killed cannot clean up after itself, so starting Pi in a repository reaps worktrees whose owning process is gone and reports `Reaped 2 stale subagent worktrees.`. Reaping commits uncommitted edits to the branch before removing the checkout, so it is lossless.

The Delivery states the things that are easy to get wrong: a worktree is a working directory, not a sandbox — a Task given an absolute path can still write into the Parent's tree — the worktree branches from `HEAD`, so **uncommitted Parent edits are not in the child's checkout**; and a directory that is not a git repository cannot be isolated — an explicit `isolate: true` fails the Task, while an agent's own `worktree: true` falls back to the Parent's directory and says so.

## Nested rows

With `nesting.maxDepth` above `1`, a child's own Tasks appear under it, indented, while they are live:

```
main
❯ general-purpose  Nested check (+1)                        running · 21s · 5.0k tok
  └ ● Explore  List files                                   running · 15s · 2.1k tok
```

`(+N)` counts the live descendants a Task has. A nested row is informational: its transcript lives in another process, so it cannot be attached to or stopped from here — select its parent Task instead. A child that delegated is held open until its follow-up turn carries the nested result, which is why the parent row keeps saying `running` after the child's first turn ends.

## /agents

A picker of live and finished Tasks, newest finished first:

```
Subagents
❯ Explore · List ADR files in docs · done · 28s · 8.9k tok
  General · Summarize the docs folder · done · 12s · 2.1k tok
```

Enter Attaches to that transcript; under PTY it hands over the terminal instead. Esc closes. This is the only way back to a finished Task once its row has left the Agent List, and it matches Claude's `/tasks` route.

## Keys

| Key | Where | Effect |
|---|---|---|
| `↓` on an empty editor | Agent List | Focus the list |
| `↑` `↓` | Agent List | Move the selection |
| `Enter` | Agent List | View the selected Task, or `main` to return |
| `x` | Agent List | Stop the selected Task |
| `Esc` | Agent List | Leave the list |
| `Enter` | Subagent view | Steer, queue (per `messageMode`), or resume a finished Subagent with that text |
| `↓` | Subagent view | Focus the Agent List |
| `Esc` | Subagent view | Return to the Parent without stopping anything |
| `Ctrl-]` | PTY handoff | Return to the Parent; a live child keeps running, a finished viewer closes |
| `ctrl+o` | everywhere | Expand tool output, prompts, and results |
| configured key (`ctrl+shift+a`) | anywhere | Focus the list directly |

Terminals using the Kitty keyboard protocol send a release event for every press (`…:3B`). Releases are ignored, so one press moves the selection one row.

## Known limits

- The view swap depends on Pi's internal layout; it refuses to draw and warns when the layout is unrecognised.
- PTY handoff only exists in Pi's interactive TUI; RPC and print parents use the reconstructed transcript.
- The footer always describes the Parent session.
- A resumed Subagent keeps the prompt it started with: `--append-system-prompt` is not applied twice, so edits to the agent file affect new Tasks only (ADR 0008).
- Widths below ~60 columns are tested for truncation but are cramped by design.
