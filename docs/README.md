# pi-attach — documentation

```bash
pi install npm:pi-attach
```


Start with the behaviour, then the decisions behind it.

| Document | What it covers |
|---|---|
| [agents.md](./agents.md) | Bundled `Explore` and `general-purpose` definitions, frontmatter fields, precedence, model roles and budget |
| [ui.md](./ui.md) | The UI contract: Agent List, Subagent view, Parent transcript, `/agents`, mouse, keys, and every `config.json` key |
| [v2.md](./v2.md) | The v2 plan: the environment seam, per-agent limits, worktree isolation, and why nesting stays blocked |
| [adr/](./adr/) | Decision records |
| [../GLOSSARY.md](../GLOSSARY.md) | The domain language used across all of the above |

## Decisions in order

1. [0001](./adr/0001-navigation-lives-in-the-pi-tui.md) — navigation lives in the Pi TUI, not a multiplexer
2. [0002](./adr/0002-subagents-are-rpc-child-processes.md) — Subagents are RPC child processes
3. [0003](./adr/0003-subagents-run-in-the-background.md) — background by default
4. [0004](./adr/0004-child-sessions-live-in-a-nested-directory.md) — child sessions live in a nested directory
5. [0005](./adr/0005-the-subagent-view-swaps-pis-chat-component.md) — the view swaps Pi's chat component
6. [0006](./adr/0006-steering-happens-from-the-subagent-view.md) — steering happens from the view
7. [0007](./adr/0007-finished-subagents-leave-the-agent-list.md) — finished Subagents leave the Agent List
8. [0008](./adr/0008-finished-subagents-resume-in-their-own-session.md) — resume continues the child session
9. [0009](./adr/0009-model-choice-is-layered.md) — model choice is layered, with roles

## Running the tests

```bash
npm test                            # unit + boundary tests
npm run test:tui                    # real Pi TUI: /agents, attach, Ctrl+O, Esc, both modes
PI_SUBAGENTS_LIVE=1 node --test test/live-rpc.test.ts   # one real child, costs a model call
```
