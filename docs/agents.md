# Agent definitions

The extension ships two definitions in `agents/`, so nothing has to be created under `~/.pi/agent/agents`:

| Agent | Tools | Use it for |
|---|---|---|
| `Explore` | `read`, `grep`, `find`, `ls`, `bash` | Fast, read-only search: where something lives, which files reference a symbol |
| `general-purpose` | every default tool | Multi-step research and implementation |

`agents/explore.md` also spells out its read-only rules in the prompt. The tool list is the honest part of that: `bash` is included for `rg`/`find`, and prompt instructions do not sandbox a shell.

## Precedence

1. `~/.pi/agent/agents/*.md` — user definitions
2. `<extension>/agents/*.md` — bundled definitions

A user file with the same `name` replaces the bundled one; it does not add a second entry. Names resolve case-insensitively, so `explore`, `Explore` and `EXPLORE` all reach the same agent.

If the bundled directory is missing or empty, two inline fallbacks (`explore`, `general`) keep delegation working.

## Frontmatter

```markdown
---
name: Explore
description: When to use this agent. This text is what the Parent chooses from.
tools: read, grep, find, ls, bash
model: provider/model-id
extensions: none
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

1. **`forceModel`** — a deliberate “one model for every Subagent” switch; it ignores everything below
2. the **`model` role the Parent passes** to `task({ agent, prompt, model })` — roles only, never raw ids
3. **`agentModels[<agent name>]`** — an explicit override for that agent
4. **`model:` in the agent file**
5. **`agentModels["*"]`** — the default for agents that say nothing
6. otherwise the child **inherits the Parent's model**

`inherit` is a keyword at any of these layers and stops the search, so an agent can opt out of a `"*"` default on purpose.

A value that is not a declared role is passed through as a raw `provider/model` id, so `model: cliproxyapi/gemini-3-flash` works without declaring anything.

**Unknown models.** A role the Parent invents is ignored with a warning and the next layer applies. A role or id from `config.json` or an agent file that this Pi cannot run **fails the Task at launch**, naming the layer and the id, so a typo costs nothing.

Inheritance is the reason a "cheap" subagent can quietly cost as much as the Parent: an `Explore` agent on the Parent's Opus model does the same reading at the same price. Mapping the two bundled agents to `fast` is the fix, and it is a config change rather than an edit to the agent files — which is why the shipped definitions carry no `model:`.

**Budget.** `budget.maxTokensPerTask` stops a Task that spends more than the limit. The child is stopped, its partial output is delivered, and the Delivery says why:

```
Subagent "Explore" was stopped. Handle: sa-…
[token budget of 200,000 exceeded (210,431 spent)]
```

The body is appended to the child's system prompt with `--append-system-prompt`, so Pi's own tool guidance stays intact.

## How the Parent learns about them

`task`'s description ends with the live roster:

```
Available agents:
- Explore: Fast read-only search agent for locating code…
- general-purpose: General-purpose agent for researching complex questions…
```

Adding a file to `~/.pi/agent/agents` in the same format makes it appear there on the next delegation.
