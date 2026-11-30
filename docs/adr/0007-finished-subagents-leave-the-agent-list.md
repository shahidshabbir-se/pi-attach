# Finished Subagents leave the Agent List

The Agent List shows only **live** Tasks: running and queued. When a Task settles its row disappears, and the list disappears with the last one. This matches Claude Code, whose agent area empties on completion and whose footer then points at `/tasks to see subagents`; ours points at `/agents`.

The earlier design kept finished rows until the Parent's next turn so they could be inspected. That was wrong twice over: it made the list a history rather than a status board, and a row could vanish mid-inspection the moment a prompt was sent.

Nothing is lost by dropping the row:

- The **Delivery** stays in the Parent transcript, expandable with `ctrl+o`.
- **`/agents`** opens a picker of running and finished Tasks; Enter Attaches to the chosen transcript, read-only.
- The registry still remembers finished Tasks, keeping the newest twenty so the picker stays bounded.

While a finished Task is being viewed, its row is kept so the list cannot strand you. `Esc` first blurs the Agent List; with the finished viewer focused, the next `Esc` returns to the Parent. Selecting `main` and pressing `Enter` does the same.
