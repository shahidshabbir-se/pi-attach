# Subagents are `pi --mode rpc` child processes

> Amended by [ADR 0013](./0013-pty-is-the-default-transport.md): PTY is now the default transport, and RPC is the fallback for a missing native build or a non-interactive Parent.

Each Subagent runs as its own `pi` process driven over the RPC JSONL protocol, instead of an in-process `createAgentSession()`. The alternative was genuinely tempting: the SDK is typed, has no IPC, gives `abort()` for free, shares the provider prompt cache, and makes steering a method call. We chose process isolation because a runaway tool loop or allocation in a Subagent must not degrade or kill the Parent, because an RPC child's event stream is exactly what the Agent List and the Subagent view render, and because a child is a real session file that `pi --session <path>` can open later.

Cost we accept: one Node process per Subagent (tens of MB, ~100ms+ startup), and ownership of backpressure, stderr, spawn failure, partial records, and orphan cleanup that in-process sessions would not have required.

Consequence: dialog UI is available inside a Subagent only through the RPC `extension_ui_request` records (`select`, `confirm`, `input`, `editor`); `ctx.ui.custom()` returns `undefined` in a child, so any child tool needing a custom component degrades.
