# Child sessions live in a nested session directory

> **Superseded by [ADR 0015](./0015-child-sessions-are-discoverable-in-the-resume-tree.md).** The premise was right — Pi's picker is flat — but hiding children from `/resume` also hid them from its tree. Child sessions now live directly in the Parent's session directory with a `parentSession` link, while support files stay in `subagents/`.

Each Subagent writes a normal Pi session file into `<parent session dir>/subagents/`, chosen with `--session-dir`. Pi's session picker lists only `*.jsonl` files directly in the directory it is given (`session-manager.js` `discoverInDir` and `findMostRecentSession` are both flat), so a nested folder keeps Subagent transcripts out of `/resume` while leaving them readable and replayable by path.

The alternative was `--no-session`: no files at all, no clutter, but also no transcript once the child exits, which would have made Attach work only while a Subagent happened to be alive and made the resumed-Parent rows impossible. The other alternative, writing into the normal session directory and filtering in the picker, would have required a Pi feature that does not exist.

Consequence: a Task's handle identifies it, the session file is recorded when the child reports it and again in the finished snapshot, and replay after a Parent resume reads that file. `Resume` (ADR 0008) reopens the same file, which is why the snapshot has to carry the path rather than derive it.
