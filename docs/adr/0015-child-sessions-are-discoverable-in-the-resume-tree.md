# Child sessions are discoverable in Pi's `/resume` tree

Pi's session picker is a flat directory scan plus a tree. `SessionManager.list()` reads `*.jsonl` files **directly** in the session directory, and `SessionManager.listAll()` reads one level of directories under `~/.pi/agent/sessions/`; neither recurses. The picker then nests entries by the `parentSession` field in each session header. A child written into `<parent session dir>/subagents/` is therefore invisible to `/resume`, and one written without `parentSession` appears as an unrelated root.

We now write every child session into the Parent's session directory and set its header's `parentSession` to the Parent's session file. A new Task gets a small header file before the child starts, passed with `--session`; Pi loads it as a normal session and appends to it. The child still gets `--session-dir <parent session dir>`, so its own `/new`, `/branch` and nested children stay in the same discoverable directory. Support files (the prompt, ledger and filtered MCP directory) remain in `<parent session dir>/subagents/`, which keeps the session directory free of non-session clutter.

Both transports go through `prepareChildSession()` in `src/session-tree.ts`, so PTY and RPC children cannot drift apart. Nested agents work without a special case: the child's own Pi session is its Parent's session file, so a grandchild links to the child.

## Ownership is conservative

The header records the Task that created the session (`piAttach.taskId`). A resume only continues a file **in place** when all three are true:

1. the marker names the same Task;
2. `parentSession` names the current Parent; and
3. the file already lives directly in the Parent's session directory.

Everything else is copied to a new file with a new id, a current `parentSession`, and the current Task's marker. The source is only read, never rewritten:

- **Legacy child in `subagents/`, or a header without a marker and without a Parent link** — copied into the discoverable directory. The old file stays for snapshots that still reference it. Because the copy gets a new id, a later resume of the source does not silently reuse a stale copy; the launcher records the new file as the Task's session.
- **A different `parentSession`** — the history is forked into a new file. Pi's `/fork` and `/clone` copy the Parent's entries, including Task snapshots that point at a child; appending both Parents' continuations to one file would interleave two histories. This is the same reasoning as [`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) `reopenSession`.
- **The Parent itself, or a copy with the Parent's id** — refused. A child's `/resume` lists the Parent because both share a directory; recording that path would create a `parentSession` self-cycle or re-parent the real Parent.
- **Another Task's marker, or a same-Parent file without the marker** — refused. The second case could be a sibling (including a child written by an early version of this branch), and adopting it would merge two child histories or give two writers one file. Unmarked files with no Parent link are still copied, which covers the old `subagents/` layout.

No code path rewrites a header in place. `rewriteHeader`'s read-temp-rename could lose an append from a live Pi and replace the inode under a writer; safe copies avoid both. A copy drops an incomplete trailing line from a concurrent append, leaving the source intact.

## Prompts and initialization

A real Pi session persists its structured system prompt as a system message. A newly prepared child, or a legacy/header-only file with no recorded system message, is launched with `--append-system-prompt`; a genuine resume relies on the persisted prompt and does not duplicate it. The launcher decides from the prepared file, not merely from "is this a resume".

Pi itself only creates a session file after the first user or assistant message, but pi-attach pre-creates a header so the child can be passed with `--session`. A header-only file has no conversation and no prompt, so it is not resumable. Empty files created by a failed launch are removed once the child is gone; a file with entries is kept for diagnostics and resume. A Parent without a session file (`--no-session`) gets a normal root child in the default session directory while it runs, and the same empty-file cleanup applies.

## Consequences

- `/resume` shows Subagent sessions in the threaded view, which is the point. Opening one **directly** is a normal Pi session with the child's history, but it is not relaunched by pi-attach and does not necessarily keep the launch-time restrictions. See the next two bullets.
- **Direct `/resume` does not re-apply an agent's launch limits.** `--tools`, `--no-extensions`, `--no-mcp`, `--agent-dir`, `--thinking`, `--skill`, hooks and the model choice are CLI flags given by the launcher; Pi does not persist them as policy. The session's history and persisted system message may still be present, and Pi restores the tool loadout recorded in the transcript, but extensions, MCP servers and other flags are whatever the direct launch resolves. A restricted child opened this way is therefore not guaranteed to stay restricted. Only resuming through Attach relaunches with the full flag set. We cannot enforce this from inside the child, because the child may not load pi-attach at all; do not claim enforcement. Treat direct `/resume` as "open the history", not "resume the agent".
- **Worktree and custom-session-dir cwd filtering.** `SessionManager.list()` filters by exact header `cwd` whenever the session directory was given explicitly. A child's header records its real cwd, so a worktree Task (`cwd` = the worktree) is hidden from the Parent's local `/resume` scope and from a custom `--session-dir` scan; inside a worktree child, the Parent and siblings are hidden for the same reason. The all-projects scope (`listAll`) has no such filter and still shows them. Recording the Parent's cwd instead would make the picker see the file but break opening the session in its real directory, so this is a Pi limitation, not something pi-attach can fix.
- **`pi -c` can choose a child.** `findMostRecentSession` sorts by mtime and has no "root sessions only" filter, so the most recently modified session in a project may be a Subagent. For a worktree child whose checkout was released, the recorded cwd no longer exists and `pi -c` stops at the missing-cwd selector (or exits in print/RPC mode). Use `/resume` or `pi --session <parent>` when the Parent must be chosen exactly.
- **A child's `/new` is a new root.** Pi creates the replacement session without `parentSession`. It appears as an unrelated root until the Task is resumed through Attach; `prepareChildSession` then copies it into the linked tree. We cannot rewrite the live file without risking the data-loss problem above, so the temporary root is the tradeoff.
- Sessions created by versions before this change stay in `subagents/` until they are resumed through Attach, at which point they are copied and linked; the original is left intact.
- The Parent's own session may be replaced by `/new`, `/resume` or `/fork`; `session_start` tears down the registry, and the next registry reads the new session directory and file. The Parent's session file path can exist before its first message: Pi allocates it in `SessionManager.newSession()`, so the link is still correct when the Parent writes later.
- Empty pre-created sessions are removed on failure or when a child exits without writing an entry, so a failed spawn does not leave picker clutter.

See [ADR 0004](./0004-child-sessions-live-in-a-nested-directory.md) for the old decision this replaces.
