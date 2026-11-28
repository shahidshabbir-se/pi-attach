# Changelog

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
