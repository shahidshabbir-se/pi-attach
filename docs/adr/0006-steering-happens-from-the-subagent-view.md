# Steering happens from the Subagent view

A running Subagent accepts messages from the person watching it: the Agent List selects it, Attach shows its transcript, and Enter in the editor sends what you typed to that child over the RPC `steer` command. Messages appear in the child transcript as *From you*, next to the original *From main* prompt.

Only the child's own run receives the message; the Parent is not involved, and nothing is added to the Parent's context. Drafts are kept per view, so switching from the Parent to a Subagent and back never carries text to the wrong recipient.

A message can also be queued instead of steered (`messageMode: "queue"`), which delivers it as a follow-up once the child stops working. A finished Subagent resumes its own session instead of failing; see [ADR 0008](./0008-finished-subagents-resume-in-their-own-session.md).
