# Finished Subagents resume in their own session

Every child writes a normal Pi session file, so a finished Subagent can be continued rather than restarted: the launcher starts the child with `--session <file>` instead of `--session-dir`, and the restored session carries its own context and system prompt.

The side effect worth stating: a resumed child does **not** get `--append-system-prompt` again. The session already holds the agent's prompt, and appending would duplicate it. The agent definition on disk is therefore fixed for the life of the session; edits apply to new Tasks, not to resumed ones.

Resume is available where the person is already looking: type in a finished Subagent's view and press Enter. A running Subagent steers or queues (per `messageMode`); a finished one resumes with that text as its next prompt. Tasks without a session file, or whose file is gone, refuse with a visible message instead of silently starting fresh.
