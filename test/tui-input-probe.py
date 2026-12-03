#!/usr/bin/env python3
"""Regression probe for input ownership in the composed Subagent view.

Run with: python3 test/tui-input-probe.py
No provider, model call, user session, or extra extension is required.

Four cases are exercised against a real Pi TUI:

1. `/agents` inside an attached child: the child picker owns Up/Down and Esc,
   and the Parent Agent List does not move behind it.
2. Pi's native `/resume` inside an attached child: the picker owns the keys,
   and Esc closes the picker instead of the viewer or the Task.
3. Pi's native `/resume` in the Parent: the Agent List does not intercept the
   picker's navigation while a Subagent is active.
4. Down from the reopened child's empty input focuses the Parent Agent List.
"""
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "index.ts"
ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
PARENT_LIST_HINT = "↑↓ select · enter switch · esc focus child"
STAMP = "2026-01-01T00:00:00.000Z"


def visible(data):
    return ANSI.sub("", data.decode("utf-8", "replace"))


def usage():
    return {"input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 2,
            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}}


def assistant(text, now, stop="endTurn"):
    return {"type": "message", "id": f"a-{text}", "parentId": None, "timestamp": STAMP,
            "message": {"role": "assistant", "content": [{"type": "text", "text": text}],
                        "api": "openai-completions", "provider": "test", "model": "test",
                        "usage": usage(), "stopReason": stop, "timestamp": now}}


def fixtures(directory, task_state):
    now = int(time.time() * 1000)
    header = lambda sid: {"type": "session", "version": 3, "id": sid, "timestamp": STAMP, "cwd": directory}
    child = Path(directory) / "child.jsonl"
    parent = Path(directory) / "parent.jsonl"
    nested = lambda ident, name, ended, parent: {
        "type": "custom", "id": f"n-{ident}", "parentId": parent, "timestamp": STAMP,
        "customType": "subagents-task",
        "data": {"id": ident, "agent": "explore", "name": name, "title": name, "prompt": name,
                 "state": "done", "createdAt": now - 4000, "startedAt": now - 4000,
                 "endedAt": ended, "answer": "nested answer"},
    }
    child_entries = [
        header("child-test"),
        {"type": "message", "id": "c1", "parentId": None, "timestamp": STAMP,
         "message": {"role": "user", "content": "CHILD_PROMPT", "timestamp": now}},
        assistant("CHILD_ANSWER", now),
        nested("sa-nested", "Nested task", now - 3000, "c2"),
        nested("sa-second", "Second nested", now - 1000, "n-sa-nested"),
    ]
    task = {"id": "sa-test", "agent": "explore", "title": "Probe task", "prompt": "Probe child prompt",
            "state": task_state, "createdAt": now - 13000, "endedAt": now if task_state != "running" else None,
            "sessionFile": str(child)}
    parent_entries = [
        header("parent-test"),
        {"type": "message", "id": "p1", "parentId": None, "timestamp": STAMP,
         "message": {"role": "user", "content": "PARENT_TRANSCRIPT", "timestamp": now}},
        {"type": "message", "id": "p2", "parentId": "p1", "timestamp": STAMP,
         "message": {"role": "assistant", "content": [
             {"type": "toolCall", "id": "tc", "name": "task",
              "arguments": {"agent": "explore", "prompt": "Probe child prompt"}}],
             "api": "openai-completions", "provider": "test", "model": "test",
             "usage": usage(), "stopReason": "toolUse", "timestamp": now}},
        {"type": "message", "id": "p3", "parentId": "p2", "timestamp": STAMP,
         "message": {"role": "toolResult", "toolCallId": "tc", "toolName": "task",
                     "content": [{"type": "text", "text": "Started"}],
                     "details": {"handle": "sa-test", "agent": "explore", "name": "Inspect probe files",
                                 "title": "Probe task", "prompt": "Probe child prompt", "state": "running"},
                     "timestamp": now}},
        {"type": "custom", "id": "p4", "parentId": "p3", "timestamp": STAMP,
         "customType": "subagents-task", "data": task},
    ]
    if task_state != "running":
        parent_entries.append(
            {"type": "message", "id": "p5", "parentId": "p4", "timestamp": STAMP,
             "message": {"role": "custom", "customType": "subagent", "content": "DELIVERY", "display": True,
                         "details": {"state": task_state, "agent": "explore", "title": "Probe task",
                                     "handle": "sa-test"}, "timestamp": now}})
    child.write_text("".join(json.dumps(entry) + "\n" for entry in child_entries))
    parent.write_text("".join(json.dumps(entry) + "\n" for entry in parent_entries))
    return parent


class Session:
    def __init__(self, directory, parent, load_extension):
        agent = Path(directory) / "agent"
        (agent / "extensions").mkdir(parents=True, exist_ok=True)
        if load_extension:
            os.symlink(EXTENSION, agent / "extensions" / "pi-attach.ts")
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        env = {key: value for key, value in os.environ.items()
               if key not in ("PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH", "PI_ATTACH_TASK_ID", "PI_ATTACH_LEDGER")}
        env["TERM"] = "xterm-256color"
        env["PI_CODING_AGENT_DIR"] = str(agent)
        self.output = bytearray()
        self.master = master
        self.proc = subprocess.Popen(
            ["pi", "--tui-mode", "fullscreen", "--session", str(parent)],
            stdin=slave, stdout=slave, stderr=slave, cwd=directory, env=env, start_new_session=True)
        os.close(slave)
        self.collect(2.0)

    def collect(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            readable, _, _ = select.select([self.master], [], [], 0.1)
            if readable:
                try:
                    self.output.extend(os.read(self.master, 65536))
                except OSError:
                    break

    def send(self, data, seconds=0.6):
        before = len(self.output)
        os.write(self.master, data)
        self.collect(seconds)
        return visible(self.output[before:])

    def close(self):
        if self.proc.poll() is None:
            os.killpg(self.proc.pid, signal.SIGTERM)
            try:
                self.proc.wait(timeout=1)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
                self.proc.wait()
        os.close(self.master)


def attach_first_task(session):
    assert "agents" in session.send(b"/agents")
    assert "Inspect probe files" in session.send(b"\r")
    attached = session.send(b"\r", 1.5)
    assert "Inspect probe files" in attached or "Inspect probe files" in visible(session.output), "viewer did not open"


def case_attached_agents(directory):
    parent = fixtures(directory, "done")
    session = Session(directory, parent, load_extension=True)
    try:
        attach_first_task(session)
        assert "agents" in session.send(b"/agents")
        picker = session.send(b"\r", 1.0)
        assert "Subagents" in picker, picker
        assert "Nested task" in picker and "escape/ctrl+c cancel" in picker, picker
        down = session.send(b"\x1b[B")
        assert "Second nested" in down and PARENT_LIST_HINT not in down, down
        up = session.send(b"\x1b[A")
        assert "Nested task" in up and PARENT_LIST_HINT not in up, up
        escaped = session.send(b"\x1b")
        assert "Closed the real Pi TUI" not in escaped, "Esc closed the viewer instead of the picker"
        assert PARENT_LIST_HINT not in escaped, "Parent list focused behind the picker"
        after = session.send(b"\x1b[B")
        assert PARENT_LIST_HINT in after, "Down on the child editor did not focus the Parent list"
        assert session.proc.poll() is None
        print("PASS attached child /agents: picker owns Up/Down/Esc, then Down focuses Parent list")
    finally:
        session.close()


def case_attached_resume(directory):
    parent = fixtures(directory, "done")
    session = Session(directory, parent, load_extension=True)
    try:
        attach_first_task(session)
        assert "resume" in session.send(b"/resume")
        picker = session.send(b"\r", 1.0)
        assert "Resume Session" in picker, picker
        assert "Resume Session" in picker and "Sort:" in picker, picker
        down = session.send(b"\x1b[B")
        assert "CHILD_PROMPT" in down and PARENT_LIST_HINT not in down, down
        up = session.send(b"\x1b[A")
        assert "PARENT_TRANSCRIPT" in up and PARENT_LIST_HINT not in up, up
        escaped = session.send(b"\x1b")
        assert "Closed the real Pi TUI" not in escaped, "Esc closed the viewer instead of the native picker"
        after = session.send(b"\x1b[A")
        assert PARENT_LIST_HINT not in after, "the Parent Agent List took focus after the native picker closed"
        assert session.proc.poll() is None
        print("PASS attached child /resume: native picker owns Up/Down/Esc, viewer survives")
    finally:
        session.close()


def case_parent_resume(directory):
    parent = fixtures(directory, "running")
    session = Session(directory, parent, load_extension=True)
    try:
        assert "Inspect probe files" in visible(session.output), "live Subagent row missing"
        assert "resume" in session.send(b"/resume")
        picker = session.send(b"\r", 1.0)
        assert "Resume Session" in picker, picker
        assert "Resume Session" in picker and "Sort:" in picker, picker
        down = session.send(b"\x1b[B")
        assert "CHILD_PROMPT" in down, down
        assert PARENT_LIST_HINT not in down, "the Agent List intercepted the Parent native picker"
        assert "Subagents" not in down, "the Agent List opened over the native picker"
        assert session.proc.poll() is None
        print("PASS Parent /resume: native picker owns Up/Down with a Subagent active")
    finally:
        session.close()


def case_empty_child_input(directory):
    session = Session(directory, fixtures(directory, "done"), load_extension=True)
    try:
        attach_first_task(session)
        focused = session.send(b"\x1b")
        assert "↓ list" in focused and PARENT_LIST_HINT not in focused, "child input did not gain focus"
        down = session.send(b"\x1b[B")
        assert PARENT_LIST_HINT in down and "❯ ◯ main" in down, "Down did not select main from empty child input"
        print("PASS empty child input: Down selects main without typing a draft")
    finally:
        session.close()


if __name__ == "__main__":
    for case in (case_attached_agents, case_attached_resume, case_parent_resume, case_empty_child_input):
        with tempfile.TemporaryDirectory(prefix="pi-input-probe-") as directory:
            case(directory)
