# Per-agent limits are declared in the agent file, and every one maps to a Pi capability

Claude Code lets an agent declare `maxTurns`, `effort`, preloaded skills, per-agent `mcpServers`, `hooks` and `memory`. Pi has most of those as child-process capabilities, so the work is mapping rather than inventing: `effort` is `--thinking`, skills are `--skill`/`--no-skills`, context files are `--no-context-files`, hooks are `--extension`, and `maxTurns` is a registry rule next to the token budget.

`mcpServers` was the one field without a clean mechanism: Pi reads `~/.pi/agent/mcp.json` and `.pi/mcp.json` with no per-run override. The first implementation excluded tools by pattern (`--exclude-tools mcp__<server>__*`), which hid tools while the server still connected and still ran its own startup work — a filter that looks like a boundary but is not one.

The shipped mechanism is a **mirrored agent directory**: the child gets `--agent-dir` pointed at a generated directory whose `mcp.json` contains only the servers the agent named, and every other entry — auth, settings, extensions, skills, models — is a symlink to the real file. The child therefore behaves normally while connecting only to what it asked for; unwanted servers never start. `none` uses `--no-mcp` outright. The mirror is removed when the child exits, and because it is only links, removing it cannot touch the real files.

The cost is real and recorded here: the mirror depends on symlinks (plain files are copied where symlinks are unavailable), and a name that no config defines fails the launch rather than silently running with no MCP tools.

Limits are declared **in the agent file**, with `agentLimits[<name>]` in config as an override, matching how `agentModels` beats `model:`. A per-Task argument is deliberately absent for capabilities: the Parent already chooses the agent and the model, and a way to add skills, MCP servers, hooks or memory per Task would be a way to smuggle escalation past a file that the human wrote. `reasoning` is the exception: it tunes the model capability the Parent already chose and is validated against that model, rather than adding access.

Errors fail the Task before it launches, naming the agent and the field: an unknown thinking level, a skill directory that does not exist, a hook or memory file that is missing. A limit that silently does nothing is worse than a Task that does not start, because the user believes they asked for something.

Two things are intentionally not modelled. `hooks` loads an extension file, which means an agent definition can run code — that is a trust boundary, so it is the human's file, never something the Parent passes. `memory` is file contents appended to the prompt behind a `# Memory` heading, not a searchable store; a Task's own transcript is still the record of what it learned.

Consequence: `formatRoster` states the limits that change how a Task runs (`isolated worktree`, `≤8 turns`, `effort high`, `no skills`, `no context files`), so the Parent's choice is informed, and the Delivery says when a cap is what ended a Task.
