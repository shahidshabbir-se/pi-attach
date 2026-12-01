# Finished Subagents resume in their own session

Every child writes a normal Pi session file, so a finished Subagent can be continued rather than restarted: the launcher starts the child with `--session <file>` instead of `--session-dir`, and a genuine session restores its own conversation.

Pi persists the structured system prompt as a system message, so a session that actually ran already holds the agent's prompt and is not given `--append-system-prompt` again. A header-only or legacy session has no such message; the launcher checks the prepared file and appends the prompt in that case, rather than resuming as a default Pi with no agent instructions. For sessions that did record a prompt, the agent definition on disk is fixed for the life of the session: edits apply to new Tasks, not to resumed ones.

Resume is available where the person is already looking: type in a finished Subagent's view and press Enter. A running Subagent steers or queues (per `messageMode`); a finished one resumes with that text as its next prompt. Tasks without a session file, whose file is gone, or whose file never received an entry refuse with a visible message instead of silently starting fresh.

See [ADR 0015](./0015-child-sessions-are-discoverable-in-the-resume-tree.md) for session discovery, ownership, and the limits of opening a child directly from Pi's `/resume`.
