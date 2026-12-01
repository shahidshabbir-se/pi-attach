# Child sessions are discoverable in Pi's `/resume` tree

Pi's session picker is a flat directory scan plus a tree. `SessionManager.list()` reads `*.jsonl` files **directly** in the session directory, and `SessionManager.listAll()` reads one level of directories under `~/.pi/agent/sessions/`; neither recurses. The picker then nests entries by the `parentSession` field in each session header. A child written into `<parent session dir>/subagents/` is therefore invisible to `/resume`, and one written without `parentSession` appears as an unrelated root.

We now write every child session into the Parent's session directory and set its header's `parentSession` to the Parent's session file. A new Task gets a small header file before the child starts, passed with `--session`; Pi loads it as a normal session and appends to it. The child still gets `--session-dir <parent session dir>`, so its own `/new`, `/branch` and nested children stay in the same discoverable directory. Support files (the prompt, ledger and filtered MCP directory) remain in `<parent session dir>/subagents/`, which keeps the session directory free of non-session clutter.

Both transports go through `prepareChildSession()` in `src/session-tree.ts`, so PTY and RPC children cannot drift apart. Nested agents work without a special case: the child's own Pi session is its Parent's session file, so a grandchild links to the child.

Resume has to account for sessions that already exist:

- **Same Parent, already in the session directory** — continue in place.
- **Legacy child in `subagents/`, or a header without `parentSession`** — copy it into the Parent's session directory, link it, and leave the old file alone for snapshots that still reference it. A later resume reuses the copy by session id instead of making another.
- **Different `parentSession`** — fork it into a new file. Pi's `/fork` and `/clone` copy the Parent's entries, including Task snapshots that point at a child; appending both Parents' continuations to one file would interleave two histories. Forking is the same reasoning as [`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) `reopenSession`.
- **No Parent session file** (for example `--no-session`) — the child is created without a `parentSession`, and the default session directory for the cwd is used, so it is still discoverable as a root.

The Parent's own session may be replaced by `/new`, `/resume` or `/fork`; `session_start` tears down the registry, and the next registry reads the new session directory and file. The Parent's session file path can exist before its first message: Pi allocates it in `SessionManager.newSession()`, so the link is still correct when the Parent writes later.

Consequences:

- `/resume` now shows Subagent sessions in the threaded view, which is the point. Opening one directly is a normal Pi session with the child's history and cwd.
- `pi -c` picks the most recently modified session in the directory, which can be a child. Pi has no "root sessions only" filter and we do not change Pi, so this is a known limit; use `/resume` or `pi --session <parent>` when the Parent must be chosen exactly.
- An empty header is written before a child starts. If the child fails before writing a message, a session with no messages can be left behind; it is a normal Pi session and can be deleted from `/resume`.
- Sessions created by versions before this change stay in `subagents/` until they are resumed through Attach, at which point they are copied and linked.

See [ADR 0004](./0004-child-sessions-live-in-a-nested-directory.md) for the old decision this replaces.
