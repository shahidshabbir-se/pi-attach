# PTY is the default transport, with an RPC fallback

[ADR 0002](./0002-subagents-are-rpc-child-processes.md) made every Subagent a `pi --mode rpc` child because its event stream is what the Agent List and Subagent view render. That is a good fallback, but it is not the child's own UI: RPC deliberately has no TUI, so the Parent can only reconstruct a transcript from events.

We now launch each Subagent as a real interactive `pi` on a pseudo-terminal by default. The child owns its TUI, and the Parent mirrors its screen so it can attach at any point. `Enter` hands the terminal over, and `Ctrl-]` gives it back while the child keeps running. A finished Task's `Enter` reopens its saved session in a fresh `pi --session <file>` viewer; that viewer is closed before the Parent resumes, so only one process writes the session file at a time.

PTY support depends on the optional `node-pty`, `@xterm/headless` and `@xterm/addon-serialize` packages, and a terminal handoff only exists in Pi's interactive TUI. Those are constraints, not reasons to fail a Task. The Parent probes the packages once per session; if they are missing, or the Parent is in RPC/JSON/print mode, Tasks run over the RPC transport and their transcript is reconstructed from the event stream. `transport: "rpc"` forces that path, and `handoff: false` keeps the PTY child while using the reconstructed view for Attach.

Consequence: the default install has a native optional dependency, and the PTY path has more moving parts (PTY lifecycle, terminal mirroring, session-file exclusivity). The fallback keeps RPC and the existing components working unchanged, so a missing native build degrades the attach experience instead of breaking delegation.
