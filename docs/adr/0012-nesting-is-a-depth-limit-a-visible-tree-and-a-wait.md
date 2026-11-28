# Nesting is a depth limit, a visible tree, and a wait — in that order

Claude Code's behaviour is the reference: a subagent may spawn subagents up to `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH` layers below the main conversation (three by default today, one for a while), and **at the limit the `Agent` tool is withheld** rather than failing a call, so the agent does its own work and returns one summary. Its panel shows nested agents as a tree, marks a row with a `(+N)` descendant count, and the spawning subagent **waits for each nested report** before it finishes.

Shipping only the guard would have produced the worst version of that: nesting that runs, costs money, and shows nothing. Three pieces had to exist together.

**The limit withholds the tool.** A child carries `PI_SUBAGENT_DEPTH`; the extension registers `task` only below `nesting.maxDepth` (default `1`). At the limit the tool is absent, exactly as Claude does it, so the model does not try a call it cannot make.

**Depth is visible.** A child publishes its own live Task list to a ledger file beside its session, and the Parent draws those rows indented under it with a `(+N)` count. This is the piece that makes nesting legible: without it the Parent shows one row while three agents spend tokens. Nested rows are informational — the transcript lives in another process — and the parent row is the one to attach to or stop.

**The Parent waits for the child's follow-up turn.** This was the bug that made the first implementation useless: a child's `task` returns a handle, so its first turn ends with "delegated, waiting for the follow-up", and settling there closed the child before the nested result arrived. The launcher now holds a child open while its ledger still lists live Tasks, and settles on the *next* `agent_settled` — the turn that carries the nested answer. A ten-minute cap settles anyway, so a child that cannot report back never strands its Parent.

Two things are still not shared, and the ADR says so rather than implying otherwise: concurrency and `maxTokensPerTask` are per-registry, so a tree can spend more than one Task's budget, and the ledger is presentation only — it never drives delivery.

Consequence: `nesting.maxDepth` is a supported knob rather than a hidden one, the default stays at `1` because nesting multiplies context cost and the model decides when to nest, and a raised depth produces the same tree-with-counts shape Claude users expect.
