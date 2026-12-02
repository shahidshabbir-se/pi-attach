# pi-attach — documentation

```bash
pi install npm:pi-attach
```


Start with the behaviour, then the decisions behind it.

| Document | What it covers |
|---|---|
| [agents.md](./agents.md) | Bundled definitions, frontmatter fields, per-agent limits, worktrees, nesting, model roles and budget |
| [ui.md](./ui.md) | The UI contract: Agent List, Subagent view, Parent transcript, `/agents`, mouse, keys, and every `config.json` key |
| [adr/](./adr/) | Decision records |
| [../GLOSSARY.md](../GLOSSARY.md) | The domain language used across all of the above |

## Decisions in order

1. [0001](./adr/0001-navigation-lives-in-the-pi-tui.md) — navigation lives in the Pi TUI, not a multiplexer
2. [0002](./adr/0002-subagents-are-rpc-child-processes.md) — Subagents are RPC child processes
3. [0003](./adr/0003-subagents-run-in-the-background.md) — background by default
4. [0004](./adr/0004-child-sessions-live-in-a-nested-directory.md) — child sessions live in a nested directory (superseded by 0015)
5. [0005](./adr/0005-the-subagent-view-swaps-pis-chat-component.md) — the view swaps Pi's chat component
6. [0006](./adr/0006-steering-happens-from-the-subagent-view.md) — steering happens from the view
7. [0007](./adr/0007-finished-subagents-leave-the-agent-list.md) — finished Subagents leave the Agent List
8. [0008](./adr/0008-finished-subagents-resume-in-their-own-session.md) — resume continues the child session
9. [0009](./adr/0009-model-choice-is-layered.md) — model choice is layered, with roles
10. [0010](./adr/0010-worktrees-are-opt-in-and-own-their-lifecycle.md) — worktrees are opt-in and own their lifecycle
11. [0011](./adr/0011-per-agent-limits-are-declared-in-the-agent-file.md) — per-agent limits are declared in the agent file
12. [0012](./adr/0012-nesting-is-a-depth-limit-a-visible-tree-and-a-wait.md) — nesting: a depth limit, a visible tree, and a wait
13. [0013](./adr/0013-pty-is-the-default-transport.md) — PTY is the default transport, with an RPC fallback
14. [0014](./adr/0014-escape-follows-claudes-two-stage-focus.md) — Escape follows Claude's two-stage focus
15. [0015](./adr/0015-child-sessions-are-discoverable-in-the-resume-tree.md) — child sessions are discoverable in `/resume`'s tree
16. [0016](./adr/0016-nested-resume-goes-through-its-owner.md) — a finished nested Task resumes through its owner

## Deliberately not built

Each of these is a decision, not an omission, and the ADRs carry the reasoning:

- **Automatic merging** of a worktree branch — the Delivery gives the command; merging is a code judgement ([ADR 0010](./adr/0010-worktrees-are-opt-in-and-own-their-lifecycle.md)).
- **Detached Subagents** that outlive their Parent — needs a supervisor process.
- **Foreground Tasks** — a blocking `task` would change the turn contract.
- **Per-agent MCP credentials** — servers are filtered by connection, not re-credentialed ([ADR 0011](./adr/0011-per-agent-limits-are-declared-in-the-agent-file.md)).
- **Memory as a store** — `memory` is file contents in the prompt, not a searchable history.
- **Shared budgets across a nested tree** — concurrency and `maxTokensPerTask` are per registry ([ADR 0012](./adr/0012-nesting-is-a-depth-limit-a-visible-tree-and-a-wait.md)).
- **Rehydrating an exited owner to resume its nested Tasks** — a fresh child process cannot prove it owns those sessions, so the row is gone instead ([ADR 0016](./adr/0016-nested-resume-goes-through-its-owner.md)).

## Running the tests

```bash
npm test                            # unit + boundary tests
npm run test:tui                    # real Pi TUI: /agents, attach, Ctrl+O, Esc, both modes
PI_SUBAGENTS_LIVE=1 node --test test/live-rpc.test.ts   # one real child, costs a model call
```
