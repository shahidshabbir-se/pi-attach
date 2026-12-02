# Agent definitions

The extension ships two definitions in `agents/`, so nothing has to be created under `~/.pi/agent/agents`:

| Agent | Tools | Use it for |
|---|---|---|
| `Explore` | `read`, `grep`, `find`, `ls`, `bash` | Fast, read-only search: where something lives, which files reference a symbol |
| `general-purpose` | every default tool | Multi-step implementation; runs in the parent directory by default |

`agents/explore.md` also spells out its read-only rules in the prompt. The tool list is the honest part of that: `bash` is included for `rg`/`find`, and prompt instructions do not sandbox a shell.

## Precedence

1. `~/.pi/agent/agents/*.md` — user definitions
2. `<extension>/agents/*.md` — bundled definitions

A user file with the same `name` replaces the bundled one; it does not add a second entry. Names resolve case-insensitively, so `explore`, `Explore` and `EXPLORE` all reach the same agent.

If the bundled directory is missing or empty, two inline fallbacks (`explore`, `general`) keep delegation working.

## Frontmatter

```markdown
---
name: worker
description: When to use this agent. This text is what the Parent chooses from.
tools: read, grep, edit, write, bash
model: provider/model-id
extensions: none
worktree: true
maxTurns: 40
effort: high
skills: [skills/review]
mcpServers: [sentry]
hooks: [hooks/guard.ts]
memory: [notes/project.md]
context: none
---
The system prompt.
```

| Field | Meaning |
|---|---|
| `name` | Unique identifier, matched case-insensitively |
| `description` | Shown to the Parent in the `task` tool's agent list |
| `tools` | Comma-separated list or YAML array; omitted means the child's default selection |
| `model` | Overrides the Parent's model for this agent |
| `extensions: none` | Starts the child without discovered extensions, skills, templates or MCP |
| `worktree: true` | Runs the Task in its own git worktree (see below) |
| `maxTurns` | Stop after this many assistant turns; the Delivery keeps what it produced |
| `effort` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` — becomes `--thinking` |
| `skills` | Paths to preload, or `none` to start without skills |
| `mcpServers` | Servers this agent may use, or `none`; the others are excluded by tool pattern |
| `hooks` | Extension files loaded into the child, in order |
| `memory` | Files appended to the prompt under a `# Memory` heading, capped at 16k characters |
| `context: none` | Starts the child without `AGENTS.md` / `CLAUDE.md` discovery |

Every limit is checked at launch. A thinking level Pi would reject, a skill directory that does not exist, an unreadable hook or memory file — each fails the Task **before** the child starts, naming the agent and the field. A limit that silently did nothing would be worse than a Task that never ran.

`agentLimits` in config overrides the file, field by field, and `"*"` sets the default for agents without an entry:

```json
{ "agentLimits": { "Explore": { "maxTurns": 30, "effort": "low" }, "*": { "maxTurns": 80 } } }
```

## Worktrees

`worktree: true` runs that agent in `~/.pi/agent/worktrees/<taskId>` (or `worktree.dir`), on branch `pi-attach/<slug>-<id>`. Checkouts live outside every repository by default, so a project tree is never touched. The Parent's tree is untouched, and the Delivery names the branch, the diffstat, and the merge command.

A per-Task `isolate: true` overrides the file in either direction. `worktree.enabled: false` in config turns the feature off entirely, whatever the files say. Cleanup follows `worktree.cleanup`: `when-clean` (default) keeps a directory that has changes, `always` commits the leftovers to the branch and reclaims it, `never` keeps everything. Branches are never discarded; only an empty one is deleted. Reaping only touches checkouts whose marker names the same repository, so one shared directory can serve every project. See [ADR 0010](./adr/0010-worktrees-are-opt-in-and-own-their-lifecycle.md).

## Models

Pi has many providers and models, so agent files name a **role** and the config decides what that role means. Nothing is hardcoded:

```json
{
  "models": {
    "fast": "cliproxyapi/opendesign/deepseek-v4.1-flash-eco",
    "balanced": "cliproxyapi/claude-sonnet-4-6",
    "deep": "cliproxyapi/claude-opus-4-6-thinking"
  },
  "agentModels": {
    "Explore": "fast",
    "general-purpose": "balanced",
    "*": "fast"
  },
  "budget": { "maxTokensPerTask": 200000 }
}
```

Resolution order for a Task, mirroring Claude Code's layering:

1. **`forceModel`** — a deliberate “one model for every Subagent” switch; it applies to every layer below
2. the **`model` the Parent passes** to `task({ agent, prompt, model })` — a declared role or an exact `provider/model-id`
3. **`agentModels[<agent name>]`** — an explicit override for that agent
4. **`model:` in the agent file**
5. **`agentModels["*"]`** — the default for agents that say nothing
6. otherwise the child **inherits the Parent's model**

`inherit` is a keyword at any of these layers and stops the search, so an agent can opt out of a `"*"` default on purpose.

A value in `config.json` or an agent file that is not a declared role is passed through as a raw `provider/model` id, so `model: cliproxyapi/gemini-3-flash` works without declaring anything. The per-Task `model` argument is stricter: it accepts a declared role or an exact `provider/model-id`, never a bare id. There is no fuzzy matching and no fallback at that layer.

**Unknown models.** A per-Task model that is neither declared nor available **fails the Task before launch**, naming the request, so a typo cannot quietly become a different model. A role or id from `config.json` or an agent file that this Pi cannot run fails the same way and names its layer. `forceModel` still forces role requests, but if it would override an explicit per-Task `provider/model-id`, that conflict is an error rather than a silent replacement; naming the forced model explicitly is allowed.

**Reasoning.** `task({ agent, prompt, reasoning })` sets that Task's thinking level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. It overrides the agent's `effort`, is passed as `--thinking` on both PTY and RPC children, and is kept when the Task is resumed. The level is checked against the selected model's supported levels before launch; Pi clamps an unsupported level, so pi-attach rejects it instead of silently running at a different effort. If the Task would otherwise inherit the Parent's model, that model is recorded for the Task so the validated model is the one that runs, including on resume. A per-Task reasoning level is the one launch limit the Parent may pass; capabilities such as `skills`, `mcpServers`, `hooks` and `memory` remain authored by the human in the agent file.

Inheritance is the reason a "cheap" subagent can quietly cost as much as the Parent: an `Explore` agent on the Parent's Opus model does the same reading at the same price. Mapping the two bundled agents to `fast` is the fix, and it is a config change rather than an edit to the agent files — which is why the shipped definitions carry no `model:`.

**Budget.** `budget.maxTokensPerTask` stops a Task that spends more than the limit. The child is stopped, its partial output is delivered, and the Delivery says why:

```
Subagent "Explore" was stopped. Handle: sa-…
[token budget of 200,000 exceeded (210,431 spent)]
```

The body is appended to the child's system prompt with `--append-system-prompt`, so Pi's own tool guidance stays intact.

## Nesting

A Subagent runs with `PI_SUBAGENT_DEPTH` set, and `task` is registered only below `nesting.maxDepth` (default `2`). At the limit the tool is **withheld**, as Claude Code does, so the agent does the work itself instead of failing a call.

Raise it to delegate deeper:

```json
{ "nesting": { "maxDepth": 2 } }
```

A child that delegates is not finished when its first turn ends: it publishes its own Task list to a ledger, the Parent draws those Tasks as indented rows with a `(+N)` count, and the Parent waits until the child's follow-up turn — the one that carries the nested result — before settling. A finished nested Task can be resumed from the Agent List while that child is still running: the root sends the fresh instruction to the child, which continues the nested Task's own session at its own depth with its own model and worktree, and refuses if the nested Task is still live or its previous process has not exited. Once the child finishes, its nested rows and that route are gone; the Parent never adopts the session. See [ADR 0012](./adr/0012-nesting-is-a-depth-limit-a-visible-tree-and-a-wait.md).

## Sessions and `/resume`

Every Task writes a normal Pi session into the Parent's session directory and links it with `parentSession`, so `/resume` lists the Parent and its Subagents as one thread. Nested Tasks appear under the child that spawned them. A finished Task can be resumed from the Agent List, which relaunches it with the agent's prompts and limits; a child resumed from a forked Parent is copied into a new session instead of interleaving two histories. Support files — the child's prompt, ledger and filtered MCP directory — stay in `<parent session dir>/subagents/`, so the picker only sees sessions. Opening a child directly from Pi's `/resume` opens its history in a plain Pi session and does not re-apply the agent's launch flags, so use the Agent List when the child's restrictions matter. A child's own `/resume` is guarded in-process: it can switch only to sessions it can prove it owns — `/new`, its current and remembered sessions, and their forks — while the Parent, siblings, lateral `/new` roots and other unowned sessions are refused. The Parent's own `/resume` refuses a child that is still running, held, or open in a viewer, and allows it once finished. When Pi filters by cwd for a non-default `--session-dir`, worktree children are hidden from that scope; see the ADR for the exact limits. See [ADR 0015](./adr/0015-child-sessions-are-discoverable-in-the-resume-tree.md).

## How the Parent learns about them

`task`'s description ends with the live roster:

```
Available agents:
- Explore: Fast read-only search agent for locating code…
- general-purpose: General-purpose agent for researching complex questions…
```

Adding a file to `~/.pi/agent/agents` in the same format makes it appear there on the next delegation.

## Mentioning an agent

Type `@` in the editor to choose a declared agent. `Explore`, `general-purpose` and every user agent appear above the usual file suggestions, so `@` still attaches files; `@agent-Explore` is the explicit form when typing the mention by hand.

Choosing an agent inserts `@explore ` and leaves the request to you:

```text
@explore where is the task registry defined?
```

The whole message still goes to the Parent. It calls `task` with that agent and writes the subagent's prompt from what you asked, exactly as Claude Code's `@` agent mentions do. The mention chooses the agent; it is not the delegated prompt.
