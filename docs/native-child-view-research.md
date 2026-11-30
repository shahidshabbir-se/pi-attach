# Can an extension show the child Pi's real interactive TUI in the same terminal?

Research question: could pi-attach's Subagent view be the child's **actual `pi` interactive
TUI** — the child's own editor, slash commands, dialogs, loaders and theme — instead of the
current RPC transcript re-rendered with Pi's components?

**Status update:** Option C is no longer only a research option. pi-attach now ships an
inline composite view (`src/pty-composite.ts`) that reuses the live PTY and mirror, gives the
child the same full conversation area as the main agent with the Agent List below it, and
falls back to Option A's handoff when the mirror cannot expose screen cells. The analysis
below predates that implementation and is kept as the decision record for why it is
emulation, not native rendering.

Version checked: `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` **1.7.0**,
installed under `~/.npm-global/lib/node_modules/`; upstream `main` at commit `dfe4849` is the
same version (`packages/*/package.json` both say `1.7.0`) and its docs are byte-identical to
the installed ones except `terminal-setup.md`, which upstream has since extended by two lines.
Doc line numbers below are from the installed `docs/`; source line numbers are from upstream
`main` (same version).

## Bottom line

1. **No supported API renders a child Pi TUI inside the parent's frame.** Pi's TUI is a
   terminal-owning renderer that emits its own absolute frames; it cannot composite a foreign
   TUI's ANSI stream, and the docs say extensions must not build a second terminal renderer
   ([tui.md:18](#src-tui-doc)).
2. **A real child TUI can own the same terminal, with the parent suspended.** This is a
   first-party pattern: `ctx.ui.custom()` → `tui.stop()` → `spawn(..., { stdio: "inherit" })`
   → `tui.start()` → `tui.requestRender(true)`. Upstream ships it as
   `examples/extensions/interactive-shell.ts` and uses the same mechanism in-product for the
   `ctrl+g` external editor. The maintainer recommends it for "any other TUI app"
   ([issue #1972](https://github.com/earendil-works/pi/issues/1972)).
3. **"Attach" then means a full-screen takeover, not a view.** While the child owns the
   terminal the parent does not render, does not read input, and cannot show the Agent List,
   footer or notifications. Coming back requires the child to exit (optionally via a shortcut
   registered by an extension loaded *into the child*).
4. **Session ownership is the hard constraint for pi-attach.** A Task currently runs as an
   `--mode rpc` child. Its session file cannot also be driven by a second interactive `pi`
   process. A real child TUI therefore has to replace the RPC transport for that Task, not
   sit beside it — see [Architecture fit](#architecture-fit).
5. **Switching the parent's own `InteractiveMode` between in-memory sessions — the clean way
   to get "100% native TUI per subagent" — is explicitly not planned.** The maintainers
   rejected it as extension-facing API and deferred multi-session UI to "pi server":
   [#830](https://github.com/earendil-works/pi/issues/830),
   [#5700](https://github.com/earendil-works/pi/issues/5700). Third-party `pi-sessions` does it
   today by importing internals.
6. **A PTY + terminal emulator is possible but is emulation, not native rendering**, and Pi
   ships no PTY dependency. It is the only option that keeps the parent's chrome alive around
   a real child TUI.

## What "native" can mean

| Level | What the user sees | Who draws | Supported? |
|---|---|---|---|
| **N1. Same process, one TUI, switched session** | The real `InteractiveMode` for the child's `AgentSession` | Pi's own controller, same renderer | No extension API; maintainers declined; `pi-sessions` uses internals |
| **N2. Terminal handed to a child `pi` process** | The child's real TUI, full screen, zero re-implementation | The child Pi process | Yes, via `ctx.ui.custom()` + `tui.stop()`/`start()` |
| **N3. PTY + VT emulator drawn in a component** | A faithful picture of the child's TUI inside Pi's layout | The parent, from an emulated screen | Mechanically possible, no support, no precedent in Pi |
| **N4. RPC events re-rendered with Pi's components (today)** | Pi-looking transcript, not the child's UI | The parent | Yes — the current pi-attach design |

pi-attach implements N4: it consumes `--mode rpc` events (`src/rpc-child.ts`, `src/replay.ts`)
and rebuilds the view from Pi's components (`src/transcript-view.ts`, `src/render.ts`), swapping
the chat container in place (`src/screen-swap.ts`). That buys steering, resume, the Agent List
and mouse in both TUI modes. What it cannot buy is the child's *own* chrome: its editor and
keybindings, its slash-command and autocomplete surfaces, its `/settings`, `/model` or `/tree`
screens, and its in-flight dialogs as the child renders them.

## Why a child TUI cannot simply be composited

- Pi's TUI writes absolute frames: cursor addressing per row, synchronized output, alt-screen
  enter/leave, mouse and Kitty-keyboard mode negotiation
  ([terminal-setup.md:226](#src-terminal-setup), `:228` upstream). `ProcessTerminal.start()` sets raw mode,
  bracketed paste, a resize handler, and queries the Kitty protocol
  (`packages/tui/src/terminal.ts`, installed `dist/terminal.js:123-160`); `stop()` reverses all
  of it and pauses stdin (`dist/terminal.js:372-425`). Two owners of one tty would both read
  input and both paint.
- A `Component` renders **lines for a width** and returns them; it does not own a screen buffer
  or a cursor (`packages/tui/src/tui.ts`, installed `dist/tui.d.ts:70-93`). There is no
  "sub-terminal" region that a foreign program can address. The docs are explicit: "Do not
  create a second terminal renderer inside an extension" ([tui.md:18](#src-tui-doc)).
- Pi only opens its TUI when **stdin and stdout are terminals**; redirected streams select
  print mode, and `--mode rpc`/`--mode json` select their own interfaces
  ([cli.md:32](#src-cli)). So a child `pi` needs either the real tty or a pty to have a TUI at
  all.
- In RPC mode the child has no TUI to show, and RPC's UI surface is a proxy protocol:
  `ctx.ui.custom()` returns `undefined`, component factories, footer/header and theme switching
  are unavailable ([rpc-extension-ui.md:14-25](#src-rpc-ui)). Dialog proxying
  (`select`/`confirm`/`input`/`editor`) and `notify`/`setStatus` are the ceiling.
- Multi-session TUI switching inside one Pi process has no extension API. Issue
  [#830](https://github.com/earendil-works/pi/issues/830) proposed exactly this ("100% of the
  native interactive Pi UX" for in-process subagents); the maintainer replied that the simple
  swap will not work because extensions hold closures over the `AgentSession` and
  `InteractiveMode`, and closed with: *"I have no plans for this I'm afraid. You can always run
  subagents in Tmux if you require full observability and interactivity."* Issue
  [#5700](https://github.com/earendil-works/pi/issues/5700) (multi-session TUI switching) was
  closed with: *"this is what pi server will be for. shoehorning this on the current
  architecture will not work, due to the way extensions need to be started and stopped."*

## Option A — terminal handoff (real child TUI, parent suspended)

### Mechanism

```ts
const code = await ctx.ui.custom<number | null>((tui, _theme, _kb, done) => {
  tui.stop({ preserveScreen: true });          // release the terminal, keep the screen
  const child = spawn(invocation.command, invocation.args, { stdio: "inherit", env: process.env });
  child.on("close", (status) => {
    tui.start();                                // reclaim the terminal
    tui.requestRender(true);                    // reset stale render state, full redraw
    done(status);
  });
  return { render: () => [], invalidate() {} };
});
```

### Evidence that this is the intended path

- `TuiStopOptions.preserveScreen` is documented as *"Leave renderer output in place for another
  TUI taking over the same terminal"* (`packages/tui/src/tui.ts:542-545`).
- The suspend-signal listener is only installed while the TUI owns the terminal, *"so a child
  that owns the terminal afterwards is suspended normally"* (`tui.ts:1104`).
- Upstream's own `ctrl+z` implementation stops the TUI, hands the terminal to the job-control
  shell, and restarts on `SIGCONT` (`interactive-mode.ts:4714`), and `ctrl+g` opens `$EDITOR`
  through the same stop/start pair (`components/extension-editor.ts:130-143`) with an async
  `spawn(..., { stdio: "inherit" })` (`external-editor.ts:33-34`) — deliberately not
  `spawnSync`, because synchronous spawn races for console input on Windows (comment in the
  same file).
- `examples/extensions/interactive-shell.ts` packages the pattern for `!vim`, `lazygit`,
  `htop`, `ssh`, …; the maintainer's answer to "expose `ui.stop()`/`ui.start()`" was "the
  functionality you need is already available via `ctx.ui.custom()`" and a pointer to that
  example ([#1972](https://github.com/earendil-works/pi/issues/1972)).

### Constraints

| Constraint | Detail |
|---|---|
| **Parent is dark** | While stopped, renders are suppressed (`scheduleRender`/`doRender` bail on `stopped`) and terminal input is unsubscribed. No Agent List, footer, loader, toast or dialog is visible. |
| **Return requires the child to exit** | There is no key path back: the parent is not reading stdin. A child-side extension (`pi -e detach.ts`) can register a shortcut that calls `ctx.shutdown()`; the parent then resumes. |
| **Parent keeps running while detached** | The event loop is alive (the external editor awaits a child process), so agent runs, tool calls and other Tasks continue. A dialog opened in that window (`ctx.ui.select`, a permission guard) is invisible and blocks until someone answers — effectively until the parent resumes. |
| **Writes that bypass the renderer corrupt the child's screen** | `terminal.setTitle`, `setProgress`, OSC 7501 program status, clipboard OSC 52 and Kitty image uploads write directly. `pi-sessions` gates `setTitle`/`setProgress` behind "is this the active session" for exactly this reason (`index.ts:361-380` in that repo). pi-attach would need the same gate. |
| **Alt screen must be preserved** | With `preserveScreen: true` the alt-screen renderer exits the alt screen without printing the transcript (`tui-alt-screen.ts:413-416`); without it, `stop()` dumps the whole document into scrollback. The shipped `interactive-shell.ts` example calls plain `tui.stop()`, so it is noisy in fullscreen mode. Use `{ preserveScreen: true }`. |
| **Regular (main-screen) mode is noisy** | The parent's inline frame stays in the scrollback; after the child exits, `requestRender(true)` reprints the viewport below it, duplicating the last view. Fullscreen handoff is clean; treat regular mode as degraded. |
| **Child mode should be pinned** | Spawn the child with `--tui-mode fullscreen` so its frames live in the alt screen and vanish on exit, whatever the parent's mode is. |
| **Session exclusivity** | The child is a full Pi process. `pi --session <file>` continues (writes) that session. It must be the only writer, so the RPC child for that Task has to be gone or never started. |
| **Keyboard protocol handoff** | `stop()` disables Kitty/modifyOtherKeys and bracketed paste; the child renegotiates from scratch. `pi-sessions` additionally writes `\x1b[<999u\x1b[>4;0m` on suspend to reset extended keyboard modes for the next owner (`index.ts:282-286`). Expect at least this to be necessary when the child is not a Pi process. |
| **Windows** | Async `spawn` only; `spawnSync` keeps a console read alive and races the child (upstream comment in `external-editor.ts:23-26`). |
| **No TUI in RPC/print** | `ctx.ui.custom()` returns `undefined` in RPC mode, so this cannot be done from inside the parent's RPC transport; it must be a TUI-mode-only feature (`ctx.mode === "tui"`). |

## Option B — a second in-process `InteractiveMode` (real TUI, unsupported)

`InteractiveMode` is exported from the package root and its options accept an injected
terminal — *"Terminal implementation. Defaults to the current process terminal"*
(`packages/coding-agent/src/modes/interactive/interactive-mode.ts:489-490`). A host can create
an `AgentSessionRuntime` per Subagent and give each its own `InteractiveMode`, starting only the
one that should own the terminal.

Third-party prior art: [`liushihao456/pi-sessions`](https://github.com/liushihao456/pi-sessions)
does exactly this — the README's runtime model is "parent Pi process → parent: existing
InteractiveMode; child A/B/C: AgentSessionRuntime + InteractiveMode … Child sessions are real
native `InteractiveMode` instances, not embedded panels. When active, child UI is full-screen
and native Pi slash-command UI works as usual." Its adapter wraps each mode with
`suspend() → ui.stop()`, `resume() → ui.start() + requestRender(true)`, patches
`terminal.setTitle`/`setProgress` per active session, and resets extended keyboard modes on
handoff (`index.ts:344-430`).

Constraints:

- **No public API and no maintainer appetite.** #830 asked for
  `InteractiveMode.setActiveSession` / `ctx.ui.focusSession`; it was declined, and #5700 defers
  the whole model to "pi server". `pi-sessions` reaches this capability only by importing
  `InteractiveMode`, `createAgentSessionRuntime`, `createAgentSessionServices`,
  `SessionManager`, `SettingsManager`, `ProjectTrustStore` and friends.
- **Process-global UI singletons.** The theme lives on `globalThis` under a fixed symbol
  (`theme.ts:653-656`) and keybindings are a module-level singleton
  (`packages/tui/src/keybindings.ts:315-318`), so two modes in one process share theme,
  keybinding overrides and terminal capabilities. `pi-sessions` compensates by patching
  per-session terminal methods rather than by isolating state.
- **Extensions run per session in one process.** Every `InteractiveMode` initializes its own
  extension runtime and session services; agent-dir-level side effects (package discovery, MCP
  servers, provider registrations, file watchers) are duplicated unless carefully inherited.
- **Not reachable from `ctx.ui`.** `custom()` hands the extension the *current* TUI, not a
  second `InteractiveMode`, and there is no `focusSession`/`setActiveSession` in the 1.7.0
  declarations.
- **For pi-attach specifically** this would mean abandoning the RPC transport and running
  Subagents in-process — a different product with different failure modes (one crash takes the
  Parent with it, no process isolation, no independent cwd per child unless carefully handled).

## Option C — PTY + terminal emulator rendered into a component

Spawn the child `pi` on a pseudo-terminal (so its stdin/stdout are TTYs and it opens its TUI,
per [cli.md:32](#src-cli)), parse its output with a VT emulator, and draw the resulting screen
inside a widget, overlay or custom component. Keys are forwarded as terminal input.

Constraints:

- **PTY dependency.** Pi ships none (`node-pty`/`xterm` are absent from
  `@earendil-works/pi-coding-agent`'s dependencies). `node-pty` is native with per-platform
  prebuilds; POSIX-only alternatives (`script -qec`, `forkpty`) are not portable, and Windows
  needs ConPTY.
- **The emulator must answer the terminal's side of the conversation**, not just render:
  DA1 (`CSI c`), Kitty keyboard flags (`CSI >7u` / `CSI ?u`), cell-size (`CSI 16 t`), color
  queries, DSR/cursor reports, OSC 7501 program status, OSC 133 prompt marks, OSC 8 links,
  plus alt-screen, erase/cursor ops, bracketed paste, mouse tracking (1000/1002/1003/1006) and
  the Kitty/iTerm2 image protocols if images are to work.
- **Input must be re-encoded.** A `Component.handleInput` receives raw bytes from Pi's own
  parser (`StdinBuffer`, escape-timeout reassembly, `matchesKey`); the child expects whatever
  protocol *its* negotiation asked for, so the emulator has to synthesize keys as a terminal
  would, including modifiers and releases.
- **Geometry and cursor.** Pi renders fixed-height viewport rows; a full-screen child fits, but
  hardware-cursor placement (`CURSOR_MARKER`) for IME, selection, scrollback and images do not
  map. Mouse clicks inside the emulated screen must be translated back into the child's
  mouse encoding.
- **Verdict.** This is the only design that keeps the parent's Agent List *and* shows the
  child's real UI, but it is a terminal emulator in an extension — the opposite of "no
  re-implementation" — and Pi has no precedent for it.

## Option D — put the child in a multiplexer pane (the official recommendation)

`tmux split-window -h pi --session <file>`, a zellij pane, or a kitty window. The Subagent is
then a genuine Pi TUI in a real terminal, and the parent keeps its own. The maintainer's answer
to "full native TUI for subagents" was precisely this: *"You can always run subagents in Tmux
if you require full observability and interactivity"*
([#830](https://github.com/earendil-works/pi/issues/830)).

Constraints: requires a multiplexer (or terminal splits), so it is not "any terminal"; keys need
tmux extended-key configuration ([tmux.md](#src-tmux)); Pi has no attach protocol, so
correlation between a Task and its pane is out-of-band; and pi-attach's stated differentiator
is "No tmux. No panes. No overlay."

## Architecture fit

| | A. Handoff | B. In-process mode | C. PTY emulator | D. tmux pane | E. Today (RPC + components) |
|---|---|---|---|---|---|
| Child is a real Pi TUI | yes | yes | yes (screen only) | yes | no |
| Child can stay RPC-controlled | no | n/a (in-process) | no (the rendered child is a second `pi`; it would need the same session as the RPC child) | no | yes |
| Parent visible while attached | no | yes (the mode *is* the screen) | yes | yes (other pane) | yes |
| Agent List / steering from parent view | no | n/a | yes | no | yes |
| Works in fullscreen *and* regular | fullscreen clean, regular noisy | either (one TUI at a time) | either | n/a | either |
| Windows | yes (async spawn) | yes | ConPTY needed | no (tmux) | yes |
| Extra deps | none | internals | `node-pty` + VT parser | tmux | none |
| Supported by upstream | pattern shipped as an example | no | no | recommended | yes |

## Recommendation for pi-attach

1. **Keep N4 as the default and only shipped view.** It is the only design that works in both
   TUI modes, keeps the Agent List, steering, resume and the worktree banner, needs no terminal
   handoff, and survives VSCode/tmux/Windows terminals.
2. **If a "real TUI" is wanted, implement it as Option A, explicitly as a takeover, and only
   where session ownership allows it:**
   - finished Task → "open in real Pi": `tui.stop({preserveScreen:true})`, spawn
     `pi --session <child session file> --tui-mode fullscreen -e <detach extension>`, resume the
     parent on exit. The child writes the same session file because the RPC child is already
     gone; the parent re-reads it for the new state.
   - running Task → *not* possible without giving up RPC ownership. Either launch such Tasks as
     interactive children from the start (losing programmatic steering, turn limits and
     delivery), or keep the RPC view.
3. **In either case, gate the parent's out-of-renderer writes** (`setTitle`, `setProgress`,
   program status, clipboard, images) while detached, the way `pi-sessions` does, and use async
   `spawn` on Windows.
4. **Do not build Option B or C.** B is unsupported and duplicates extensions in-process; C adds
   a native PTY dependency and a VT emulator for a view that is still emulated. If native
   multi-session attachment matters, the upstream answer is to wait for "pi server"
   ([#5700](https://github.com/earendil-works/pi/issues/5700)), not to reimplement it.

## Open questions to verify empirically

- Does `tui.stop({ preserveScreen: true })` through the `ctx.ui.custom()` proxy reach the
  renderer with options intact (the proxy forwards methods and args, but this is undocumented
  for this call)?
- In fullscreen mode, does a stopped parent stay silent through a whole child run (no title,
  progress, program-status or image writes), or does `interactive-mode` still emit them?
- How much scrollback noise does the handoff produce in regular mode, and is a pre-`start()`
  erase worth it?
- Does a parent dialog opened while detached queue and appear correctly on resume, or does it
  block the run?
- Does the child inherit a clean environment (no parent session metadata) when spawned from an
  extension rather than through a `spawnHook` (see
  [environment-variables.md:60-73](#src-env))?

## Sources

<a id="src-docs"></a>
**Official docs** (installed `@earendil-works/pi-coding-agent/docs`; the same text as upstream
`packages/coding-agent/docs` at 1.7.0, except the two-line difference noted above):

- <a id="src-tui-doc"></a>`tui.md:14-20` (integration points, "do not create a second terminal
  renderer"), `:68` (`ctx.ui.custom()` gives one component the interactive area), `:186`
  (test regular and fullscreen). Upstream:
  <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/tui.md>
- `extensions.md:1171-1177` (`ctx.mode` / `ctx.hasUI`), `:3058-3130` (custom components,
  overlay mode), `:3272-3279` (mode behavior table), `:3356` (`subagent/` example uses `exec`,
  i.e. JSON mode, not a TUI).
- <a id="src-rpc-ui"></a>`rpc-extension-ui.md:14-25` (RPC UI limitations: `custom()` returns
  `undefined`, factories and themes unavailable).
- <a id="src-cli"></a>`cli.md:32` (TUI only when stdin and stdout are terminals), `:237-238`
  (`--tui-mode fullscreen|regular`), `:92-110` (`--session`, `--fork`, `--no-session`).
- <a id="src-terminal-setup"></a>`terminal-setup.md:226` (modes enabled while running, restored
  on exit; kill -9 leaves them on; `:228` upstream), `:244` (manual `?1049l` recovery; `:246`
  upstream).
- <a id="src-tmux"></a>`tmux.md` (extended keys; Pi works inside tmux).
- <a id="src-env"></a>`environment-variables.md:60-73` (nested Pi processes and session
  metadata), `:87` ("in-process subagents" for codemode workers).
- `how-pi-works.md:33-39` (interfaces: interactive renders, RPC/JSON/SDK do not; "all interfaces
  use the same agent and session mechanisms").

**Upstream source** (<https://github.com/earendil-works/pi>, tag/version 1.7.0):

- `packages/coding-agent/examples/extensions/interactive-shell.ts` — `ctx.ui.custom()` +
  `tui.stop()` + `spawnSync(shell, …, { stdio: "inherit" })` + `tui.start()` +
  `tui.requestRender(true)`: <https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/interactive-shell.ts>
- `packages/tui/src/tui.ts:542-545` (`TuiStopOptions.preserveScreen`: "another TUI taking over
  the same terminal"), `:1051` (`start()`), `:1104` (suspend listener only while owning the
  terminal): <https://github.com/earendil-works/pi/blob/main/packages/tui/src/tui.ts>
- `packages/tui/src/tui-alt-screen.ts:413-416` (leave alt screen; `preserveScreen` skips the
  transcript dump), `packages/tui/src/tui-main-screen.ts:172` (cursor handling on stop).
- `packages/tui/src/terminal.ts` (`ProcessTerminal.start/stop`: raw mode, bracketed paste,
  Kitty/modifyOtherKeys negotiation, resize handler, stdin pause).
- `packages/coding-agent/src/modes/interactive/components/extension-editor.ts:130-143` and
  `.../external-editor.ts:23-34` (in-product stop → `spawn(stdio: inherit)` → start, async on
  purpose).
- `packages/coding-agent/src/modes/interactive/interactive-mode.ts:4714` (`handleCtrlZ` stops
  the TUI, `SIGTSTP`, restarts on `SIGCONT`), `:1050` (`switchTuiMode` reuses
  `preserveScreen: true` while swapping renderers), `:1032` (`stopInteractiveTui`),
  `:489-490` (`terminal?: Terminal` option).
- `packages/coding-agent/src/modes/interactive/theme/theme.ts:653-656` (theme on `globalThis`),
  `packages/tui/src/keybindings.ts:315-318` (global keybindings) — why two in-process
  `InteractiveMode`s share UI state.

**Upstream discussion (primary, maintainer statements):**

- [#830 — InteractiveMode: support switching the active in-memory AgentSession (enables full
  native TUI for subagents/extensions)](https://github.com/earendil-works/pi/issues/830) —
  declined; "run subagents in Tmux if you require full observability and interactivity".
- [#5700 — Support multiple live agent sessions with TUI switching](https://github.com/earendil-works/pi/issues/5700)
  — "this is what pi server will be for. shoehorning this on the current architecture will not
  work, due to the way extensions need to be started and stopped."
- [#1972 — Allow launching external TUI apps like ctrl+g for external editor](https://github.com/earendil-works/pi/issues/1972)
  — closed as completed with the `ctx.ui.custom()` + `stop`/`start` recipe and a pointer to
  `interactive-shell.ts`.

**Third-party prior art** (not authoritative for Pi, listed for the design space):

- [`liushihao456/pi-sessions`](https://github.com/liushihao456/pi-sessions) — in-process
  multiplexer of real `InteractiveMode` instances; suspend/resume via `ui.stop()`/`ui.start()`,
  terminal title/progress gating, extended-keyboard reset. Works by importing internals.
- <https://github.com/gotgenes/pi-packages> (`pi-subagents` decision 0004, "reconsider UI
  direction") — another package's reasoning about the same trade-off.
