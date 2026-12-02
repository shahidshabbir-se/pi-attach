# Subagents

A Pi extension that lets the parent agent delegate work to **Subagents** and lets the human move between their live transcripts inside Pi's own TUI.

## Language

**Subagent**:
A Pi process with its own context window, spawned by a **Parent** through the `task` tool.
_Avoid_: child session, worker, agent instance, teammate

**Task**:
One delegation of one prompt to one **Subagent**. A Task produces exactly one **Delivery**.
_Avoid_: job, spawn, invocation

**Mention**:
The `@Name` token, chosen from the editor's autocomplete, that names the agent a Task should use. The **Parent** still writes the delegated prompt; a Mention chooses the agent, it is not the prompt.
_Avoid_: tag, invocation, command

**Parent**:
The Pi session that called `task`. There is only ever one Parent per Task.
_Avoid_: main, orchestrator, host

**Attach**:
Viewing a **Subagent** from the **Agent List**. Under the default **Transport** this shows the child's own Pi screen in the **Composite view**, or hands over the terminal when compositing is unsupported; when PTY is unavailable it shows the reconstructed **Subagent view**. Select **main** in the list to return to the **Parent**. Attaching itself never stops the Subagent; `Esc` on a focused live child does, matching Claude, except while the child's own dialog or `esc to interrupt` hint owns the key. A running Subagent can receive an instruction from its view.
_Avoid_: focus, switch to, open, drill in

**Transport**:
How a **Subagent** runs. `pty` is the default: a real interactive `pi` on a pseudo-terminal, so its own TUI can be attached to. `rpc` is the headless fallback whose events are reconstructed in Pi; it needs no optional native package.
_Avoid_: mode, backend, driver

**Handoff**:
Giving the Parent's terminal to a running PTY **Subagent**'s own TUI, and taking it back with `Ctrl-]`. The fallback when a **Composite view** cannot be built; distinct from the reconstructed **Subagent view** used when PTY is unavailable.
_Avoid_: takeover, switch, suspend

**Handle**:
The name the Parent receives when a **Task** starts, used to correlate the later **Delivery** with the call that caused it.
_Avoid_: id, token, ref

**Delivery**:
The finished **Task**'s final answer arriving in the **Parent** as a queued follow-up message. Usage stays out of it.
_Avoid_: result callback, callback, notification

**Agent List**:
The region listing the **Parent** and every **live** Task, with selection, status and elapsed time. It sits below the editor and is absent while nothing is running — a finished Task keeps its row only while it is being viewed. When a child is composed inline, its own list is hidden and its live Tasks appear as **Nested rows** in this one.
_Avoid_: agent bar, fleet view, switcher, panel, task list

**Nested row**:
A Task of a child, indented under that child in the Parent's **Agent List**: live ones always, finished ones while the child is still running. The Parent does not own the nested PTY: under the PTY transport, selecting a live row asks the child that does to open it, stopping it is routed through that child, and selecting a finished row asks that child to resume it in its own session. The tree is drawn once because the composed child's own list is hidden. RPC nested rows remain informative.
_Avoid_: grandchild, sub-subagent

**Name**:
The short Title Case phrase that labels a **Task** in the **Agent List**, the launch card and its **Delivery**, such as "List ADR files in docs". The **Parent** supplies it when it delegates; without one it falls back to the delegated prompt.
_Avoid_: title, label, description, subject

**Activity**:
The short phrase describing what a running **Subagent** is doing right now, such as `read tasks.ts` or `bash ls -la`. It appears as the live line in the **Subagent view**; the **Agent List** shows the **Name** instead so rows do not flap.
_Avoid_: status text, progress, spinner label

**Subagent view**:
The conversation shown while **Attached** when PTY is unavailable or `handoff` is false: the delegated prompt labelled "From main", the **Subagent**'s Markdown, its tool cards, and its own usage, reconstructed from the child's event stream. Under the default **Transport**, Attach uses the child's own TUI instead.
_Avoid_: overlay, popup, panel

**Composite view**:
The inline **Attach** presentation: the child's mirrored PTY screen fills the same conversation area the main agent uses, with the Parent **Agent List** still below it and the child's own editor and footer intact. The Agent List keeps focus when the view opens; `↑`/`↓` select, `Enter` switches, and `Esc` only blurs the list. Once the child owns focus, `Esc` stops a live child (unless its own dialog or `esc to interrupt` hint has the key), and `Ctrl-]` returns while the child keeps running. When the Task settles the view closes and its **Delivery** arrives. It reuses the live Task's PTY and mirror, so it is not a second Pi process and does not change Task ownership.
_Avoid_: handoff, takeover, overlay

**Model role**:
A name such as `fast` or `deep` that an agent or a **Task** asks for, which `config.json` maps to a provider model id. Keeps machine-specific ids out of agent files. A **Task** may instead name an exact `provider/model-id`; either form is validated and never falls back.
_Avoid_: alias, tier, model profile

**Resume**:
Continuing a finished **Subagent** in its own child session with a new message, so it keeps everything it already learned. Available by typing in its view. A resume continues a session in place only when its header names the same **Task** and **Parent**; legacy and cross-**Parent** sessions are copied to a new id rather than adopted, and a header-only session is not resumable.
_Avoid_: restart, reopen, continue

**Session tree**:
Pi's `/resume` list, where a session is drawn under the session named by its header's `parentSession`. Every **Task** writes a normal Pi session into the **Parent**'s session directory and links it there, so Subagent sessions and their nested Tasks appear in one thread. Opening a child directly from Pi's picker does not relaunch it through pi-attach, so its agent launch limits are not guaranteed to apply.
_Avoid_: session list, history tree, transcript tree

**Budget**:
The optional per-**Task** token ceiling that stops a runaway **Subagent** and delivers what it produced, with the reason.
_Avoid_: limit, quota, cap

## Not in this context

**Pane**, **tab**, **window**, **popup**: the extension never asks a terminal multiplexer to create one. Views are drawn by Pi.

## Worktree

The git checkout a Task runs in when isolation is on: one per Task, under `<git common dir>/pi-attach/worktrees/<taskId>`, on its own `pi-attach/…` branch. Distinct from the Parent's working directory, which a Worktree Task never touches. See [environment](./docs/adr/0010-worktrees-are-opt-in-and-own-their-lifecycle.md).

## Limits

The bounds and capabilities an agent file declares for its Subagent — turns, effort, skills, MCP servers, hooks, memory, context files — merged with `agentLimits` from config and validated before launch. A **Task** may also set `reasoning`, which overrides `effort` for that Task and is kept on resume.

## Depth

How many Subagents deep a session is. The Parent is `0`; a Task's Subagent is `1`. `nesting.maxDepth` (default `2`) is the point at which `task` is not registered.
