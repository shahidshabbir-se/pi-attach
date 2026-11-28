# Worktrees are opt-in, and each one owns its own lifecycle

A Task that writes files runs in the Parent's directory, so two parallel writers and the human all edit the same tree. The fix is a git worktree per Task, but a worktree is not a temp directory: it is a branch, a checkout, an entry in `.git/worktrees`, and a marker the next person to open the repository will find. Building half of that leaves stray checkouts and branches nobody owns, which is why the ADR and the lifecycle came before the feature.

**Opt-in, with a kill switch.** `worktree: true` in an agent file, `isolate: true` per Task, and `worktree.enabled: false` in config to turn the whole thing off. The bundled agents do not request isolation by default; configure an agent or pass `isolate: true` to opt in. No Task gets an isolated tree because it *might* write.

**Checkouts live under Pi's agent directory**, at `~/.pi/agent/worktrees/<taskId>`, with branch `pi-attach/<slug>-<id>`, and `worktree.dir` moves the root. The first draft put them inside `.git`, which kept a project tree clean but made a checkout disappear with the repository, spread them across every project, and made a global cleanup impossible. One root also means one place to look, one place to reclaim, and nothing a `git status` in the user's project can trip over. The trade is that reaping must know which repository a checkout belongs to, so the marker records the repository's common git directory and reaping skips anything else: a shared root is not shared cleanup.

**No automatic merge.** The Delivery reports the branch, the diffstat, and the command to merge it. Merging is a judgement about code, and a Subagent that merges its own work is a review bypass with extra steps.

**Cleanup is a policy, and it never discards work.** `when-clean` (default) reclaims the directory when the Task changed nothing, and keeps it otherwise. `always` commits whatever is left to the branch and reclaims the directory. `never` keeps everything. In every mode the branch survives; only an empty branch is deleted.

**Orphans are expected.** A killed Parent cannot clean up, so startup in a repository reads the markers and reclaims any whose owning process is gone — committing uncommitted edits to the branch first, so reaping is lossless. That is the one place where "clean up automatically" is allowed to touch work, and it only ever adds a commit.

Isolation is a **working directory**, not a filesystem sandbox: a Task handed an absolute path writes wherever that path points, and a demo prompt that named `/repo/docs/SUMMARY.md` did exactly that. The agent prompt is written by the Parent, so the fix is in the delegation text, not in a syscall filter — and the Delivery says where the work actually landed.

Two traps are stated in the Delivery rather than left to be discovered: a worktree branches from `HEAD`, so **uncommitted Parent edits are not in the child's checkout**; and a directory that is not a git repository **cannot** be isolated, so an explicit `isolate: true` fails the Task instead of quietly running it in the Parent's directory. An agent's own preference falls back with a note — `Ran in the parent directory: not a git repository.` — because refusing would make `general-purpose` unusable outside git.

Consequence: `Task.environmentKind` and the branch are part of the Task, the Delivery says where the work is, and `git branch --list 'pi-attach/*'` is the list of everything a Subagent ever produced.
