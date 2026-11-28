# pi-attach

**Subagents for Pi you can attach to.** Delegate work, then step into the running agent's own Pi conversation — live transcript, native tool cards, steering, resume — without leaving the terminal.

![pi-attach demo: delegate a task, attach to it, steer it, and read the delivery](https://raw.githubusercontent.com/shahidshabbir-se/pi-attach/main/assets/demo.gif)

```
pi install npm:pi-attach
```

Then just ask for help:

> use a background task: Explore reads every file in src and says what each does

## Why another subagents package

Most manage agents as rows in a dashboard. pi-attach treats a Subagent as a **whole Pi session you can walk into**. Attach and you get exactly what the child sees: its prompt, its Markdown, its tool output, its usage — rendered by Pi's own components, so it looks like Pi, not a re-implementation. Type while it runs and your message steers it. Type after it finishes and it resumes the same session, with everything it already learned.

No tmux. No panes. No overlay. It is drawn by Pi and works in any terminal.

| | pi-attach |
|---|---|
| Transport | one `pi --mode rpc` child per Task, isolated context |
| Navigation | the child's transcript **replaces** the parent's view in place |
| Steering | type in the child's view; `steer` or `queue` |
| Resume | `--session <file>` on the finished child |
| Sessions | children write to `<parent session>/subagents`, so `/resume` stays clean |
| Rendering | Pi's `UserMessageComponent`, Markdown, `ToolExecutionComponent` |

## The 30-second tour

| Step | What you see |
|---|---|
| **Delegate** | `task` returns a handle immediately; the box in the transcript is one line |
| **Watch** | the Agent List under the editor shows live Tasks, tokens and elapsed time |
| **Attach** | `↓` then `Enter` — the child's conversation replaces the parent's |
| **Steer** | type and press Enter; the child picks it up mid-run |
| **Return** | `Esc` goes back; nothing is stopped |
| **Reopen** | `/agents` lists live and finished Tasks; finished ones leave the list |

![Two running tasks, live tokens](https://raw.githubusercontent.com/shahidshabbir-se/pi-attach/main/assets/screenshot-list.png)

![Attached to a running agent, with the steer message and its native tool cards](https://raw.githubusercontent.com/shahidshabbir-se/pi-attach/main/assets/screenshot-steer.png)

![The /agents picker, listing live and finished tasks](https://raw.githubusercontent.com/shahidshabbir-se/pi-attach/main/assets/screenshot-agents.png)

![A delivery, expanded to its answer](https://raw.githubusercontent.com/shahidshabbir-se/pi-attach/main/assets/screenshot-delivery.png)

## Tools

The parent model gets one tool:

```ts
task({ agent: "Explore", name?: "List ADR files", prompt: "…", model?: "fast" })
```

`name` labels the Task in the Agent List and its delivery. `model` asks for a declared role such as `fast`; leave it out unless the Task needs something different.

Concurrency is capped (default 4) and the rest queue. `x` in the Agent List stops a Task. Closing Pi stops its children.

## Agents

Two definitions ship inside the package:

- **`Explore`** — read-only search and reading (`read`, `grep`, `find`, `ls`, `bash`)
- **`general-purpose`** — full tool access for multi-step work

Drop `~/.pi/agent/agents/<name>.md` to override one by name, or to add your own. The current roster, with each agent's role and model, is part of the `task` tool description, so the parent knows what it can delegate to.

Children inherit your installed extensions by default, so guardrail extensions still ask you before doing something risky — the dialog names the agent that triggered it. An agent can opt out with `extensions: none`.

## Models

Model choice is layered, Claude-style:

1. `forceModel` — one model for every Subagent
2. the role the parent passes to `task`
3. `agentModels[<agent>]`
4. `model:` in the agent file
5. `agentModels["*"]`
6. otherwise inherit the parent's model

`inherit` is a keyword at any layer and stops the search. A role the parent invents is ignored with a warning; a bad model from your config fails the Task **before** launch, naming the layer.

```json
{
  "models": { "fast": "provider/cheap-model", "deep": "provider/strong-model" },
  "agentModels": { "Explore": "fast", "general-purpose": "deep" },
  "budget": { "maxTokensPerTask": 200000 }
}
```

`budget.maxTokensPerTask` stops a runaway Subagent and delivers what it produced, with the reason.

## Configuration

Optional. pi-attach reads the first of:

1. `$PI_ATTACH_CONFIG`
2. `~/.pi/agent/pi-attach.json`
3. `config.json` inside the package (development)

| Key | Default | Meaning |
|---|---|---|
| `key` | `ctrl+shift+a` | Shortcut that focuses the Agent List |
| `concurrency` | `4` | Running Tasks at once; the rest queue |
| `maxRows` | `8` | Agent List rows before `+N more` |
| `messageMode` | `steer` | `queue` delivers a message after the current work |
| `animation` | `{ frames: ["●"], intervalMs: 1000 }` | One frame means a static glyph |
| `glyphs` | `◌ ✓ ✗ ■` | Per-state glyphs, for icon fonts |
| `models` | `{}` | Named model roles |
| `agentModels` | `{}` | Role or model per agent; `"*"` is the default |
| `forceModel` | unset | Role or id forced onto every Subagent |
| `budget.maxTokensPerTask` | unset | Stop a Task that spends more than this |

## Keys

| Key | Where | Effect |
|---|---|---|
| `↓` on an empty editor | Agent List | Focus the list |
| `↑` `↓` | Agent List | Move the selection |
| `Enter` | Agent List | View the selected Task, or `main` |
| `x` | Agent List | Stop the selected Task |
| `Esc` | Agent List | Leave the list |
| `Enter` | Subagent view | Steer, queue, or resume with the text |
| `Esc` | Subagent view | Back to the parent, nothing stopped |
| `ctrl+o` | everywhere | Expand tool output, prompts and results |

## Documentation

- [docs/ui.md](docs/ui.md) — the full UI contract
- [docs/agents.md](docs/agents.md) — agent definitions, model roles, budget
- [docs/v2.md](docs/v2.md) — the v2 plan: worktrees, per-agent limits, nesting
- [docs/adr/](docs/adr/) — the decisions, including two reversals this work forced
- [GLOSSARY.md](GLOSSARY.md) — the language used above

## Development

```bash
npm install
npm test                              # unit and boundary tests
npm run test:tui                      # drives real Pi in a PTY: /agents, attach, Ctrl+O, Esc
PI_SUBAGENTS_LIVE=1 node --test test/live-rpc.test.ts   # one real child, costs a model call
```

## Limits worth knowing

- The view swap depends on Pi's internal layout. It validates before touching anything, restores exactly what it replaced, and refuses with a warning otherwise — that code lives in one module and is covered by the real-TUI probe.
- The footer always describes the parent session; a child's usage is printed inside its own transcript.
- Mouse support (click, hover, wheel) is implemented and hit-tested, but has not been observed end to end in this environment.

## License

MIT
