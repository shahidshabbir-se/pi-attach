# A finished nested Task is resumed through the child that owns it

The Agent List shows a live child's Tasks as nested rows. Those rows named a process the root does not own, so the only action they had was "ask the owner to open or stop it". Resuming was the same claim with a worse failure mode: the session file, the Task's registry entry, its resolved model and reasoning level, its nesting depth and its worktree all belong to the child that spawned it. A root that launched `pi --session <nested file>` itself would continue the history **twice** — the child still holds the finished Task and can resume it as well — and it would run at the root's depth, with the root's model and in the root's directory, which is not the Task that produced the transcript.

So the root routes the resume: it asks the owning child over the existing PTY control channel (`nested_resume`), the child answers from its own registry, and the delivery still lands in the child's session. `src/nested-resume.ts` is the whole guard, and the child's UI is the only caller that can launch.

## The owner must be alive

Nested resume is available only while the child that spawned the Task is `running` or `queued`. Two consequences are deliberate:

- A finished child's nested rows are not offered, even though its ledger is still on disk, and even when the child is held open waiting for its own delivery. There is no rehydration path: reaching that registry would mean launching a second process that believes it owns the same Tasks, which is exactly the double-writer problem.
- The root never adopts the nested Task. A nested Task id is not in the root's registry, and no code path copies it there. If the owner is gone, the row is gone, and the nested session is only reachable through Pi's own `/resume`, like any other finished session.

The ledger is the source of the row, so a nested Task the owner has pruned is not offered either: the owner would have no registry entry to resume.

## What the root shows

Finished nested rows appear under their live owner, indented like live ones, and `Enter` asks for a fresh instruction. The prompt names the destination — the nested Task's own session, through the named owner — because the instruction does not go to the child that is on screen. The Agent List hint says `enter resume` for those rows rather than `enter view`, and `x` still stops a live nested Task through its owner.

The instruction is a single-line dialog. A multi-line editor would be nicer, but the dialog is the affordance Pi exposes to extensions that have one line of text, and the resume itself is the same registry call either way.

## One writer at a time

`resumeFinishedNestedTask` refuses, in this order, before anything is launched:

1. a nested Task the owner no longer has;
2. a `running` or `queued` nested Task — resuming it would give one session two writers;
3. a Task with no saved session;
4. an empty instruction;
5. a session held open in a real Pi TUI viewer;
6. a previous process that has not exited yet — the child watches the process itself (`PtyRuntime.childAlive`), not the released mirror, waits up to four seconds (below the control bridge's five-second answer timeout) and then refuses rather than start beside it.

Only then does it call the registry's own resume, which re-checks session ownership and initialization. The Task keeps its recorded model and reasoning level, its `resumeFrom` session and its worktree because the owner's registry resolves them exactly as it did on the first launch; a root-side launch could not.

Every refusal is reported to the root as a notification, so a stale row, a viewer, or a live run never looks like a silent no-op.

## Rejected alternatives

- **Root opens the nested session directly.** Two writers for one transcript, wrong model, wrong depth, wrong worktree. This is the failure the whole feature exists to avoid.
- **Adopt the nested Task at the root.** Requires inventing a registry entry the root never created and cannot validate; it would also duplicate the Task in the owner's list while the owner is still alive.
- **Rehydrate an exited owner.** A fresh child process cannot prove it owns the nested sessions, and two such processes could resume the same one. It would need its own ownership protocol and manifest; until then "unavailable" is the honest answer.
- **A separate resume key.** `Enter` already means "view" for a live row; making it mean "resume" for a finished one keeps the key set small. The guard, not the key, is what protects the session.

## Consequences

- Nested resume needs the PTY transport, a live owner, and one nesting level (`nesting.maxDepth: 2`, the default) — the same limits nested Attach has. RPC nested rows stay display-only.
- A child that finishes ends nested resume for its Tasks; the rows disappear with it.
- The fresh instruction is single-line, and the session is identified in the confirmation by its owner rather than by path.
- The guard is exercised by `test/nested-resume.test.ts` (ordering, waiting, refusals), the control-protocol tests, and `test/nested-resume-e2e.py`, which drives real Parent, holder and nested Pi processes against a local fake provider.
