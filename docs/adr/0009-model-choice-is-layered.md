# Model choice is layered, and roles keep ids out of agent files

A Subagent's model follows six layers, in order: `forceModel`, the role the Parent passes to `task`, `agentModels[<name>]`, the agent file's `model:`, `agentModels["*"]`, then inheriting the Parent's model. `inherit` is a keyword at any layer and stops the search.

Two alternatives were rejected. A single global model — Claude's three aliases — does not fit Pi, where a provider can expose dozens of models with different prices and context windows; hardcoding one leaves money on the table for cheap exploration and blocks a careful task from using a strong model. Inheriting by default, which is what we shipped first, is the expensive version: an `Explore` run reading half a repository at the Parent's Opus-class price.

So agents ask for **roles** (`fast`, `balanced`, `deep`) and `config.json` decides what those mean on this machine. Agent files stay portable, and switching providers is one config edit.

The ordering copies Claude Code's layering, with one deliberate difference: Claude has a *default* (an environment variable, below the agent file) and a separate *force* switch. We keep that separation — `agentModels["*"]` is the default, `forceModel` is the force — because folding them together is how our first draft accidentally let a wildcard override an agent file.

Errors split by origin. A role the Parent invents cannot break a run: it is ignored with a warning and the next layer applies. A role or id from `config.json` or an agent file is a setup mistake, so the Task fails at launch, naming the layer and the id, before any tokens are spent.

Consequence: the tool description shows each agent's role, so the Parent chooses with cost in mind; the Task records the model it ran on; and `budget.maxTokensPerTask` is the backstop when a task is simply too big for its model.
