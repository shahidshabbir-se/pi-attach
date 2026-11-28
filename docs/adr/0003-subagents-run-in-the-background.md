# Subagents run in the background by default

A custom Subagent spawned from the Parent starts in the background: `task` returns as soon as the child accepts the prompt, the Parent keeps working, and the result is delivered when the Task finishes. This copies Claude Code's default for custom subagents rather than its foreground mode, where the turn blocks until the child completes.

Foreground-only was the simpler v1 — the Agent List would only ever list Tasks that were blocking the current turn. We rejected it because background is what makes navigation meaningful: a Subagent that keeps working while you read another one is the whole point of Attach, and the cheaper version would have looked finished while lacking the queueing, permission surfacing, and result-delivery semantics that make background safe.

Consequence: the extension owes result delivery into a possibly-idle Parent, permission prompts surfaced from a child into the Parent's TUI, and a defined lifecycle for a child whose Parent is interrupted. Finished Tasks leave the Agent List; see [ADR 0007](./0007-finished-subagents-leave-the-agent-list.md).
