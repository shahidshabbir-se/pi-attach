# Model choice is layered, and roles keep ids out of agent files

A Subagent's model follows six layers, in order: `forceModel`, the model the Parent passes to `task` (a declared role or an exact `provider/model-id`), `agentModels[<name>]`, the agent file's `model:`, `agentModels["*"]`, then inheriting the Parent's model. `inherit` is a keyword at any layer and stops the search.

Two alternatives were rejected. A single global model — Claude's three aliases — does not fit Pi, where a provider can expose dozens of models with different prices and context windows; hardcoding one leaves money on the table for cheap exploration and blocks a careful task from using a strong model. Inheriting by default, which is what we shipped first, is the expensive version: an `Explore` run reading half a repository at the Parent's Opus-class price.

So agents ask for **roles** (`fast`, `balanced`, `deep`) and `config.json` decides what those mean on this machine. Agent files stay portable, and switching providers is one config edit.

The ordering copies Claude Code's layering, with one deliberate difference: Claude has a *default* (an environment variable, below the agent file) and a separate *force* switch. We keep that separation — `agentModels["*"]` is the default, `forceModel` is the force — because folding them together is how our first draft accidentally let a wildcard override an agent file.

Errors split by origin, but never fall back. A per-Task model that is not a declared role or an exact, available `provider/model-id` fails before launch; there is no warning-and-continue and no fuzzy match. A role or id from `config.json` or an agent file is a setup mistake and fails the same way, naming the layer and the id. `forceModel` keeps its historical precedence over role requests, but an explicit per-Task `provider/model-id` that would resolve to a different model is a conflict error rather than a silent override; naming the forced model explicitly is allowed. This keeps an exact choice exact in both directions while leaving existing role-based configs working.

Per-Task reasoning follows the same rule. `task({ reasoning })` maps to Pi's `--thinking` on both transports and is retained on resume. It is validated against the selected model's supported levels before launch, because Pi clamps an unsupported level silently; a request the model cannot honour is an error instead. When the model would otherwise be inherited, it is recorded on the Task so validation, launch and resume all name the same model.

Consequence: the tool description shows each agent's role, so the Parent chooses with cost in mind; the Task records the model it ran on; and `budget.maxTokensPerTask` is the backstop when a task is simply too big for its model.
