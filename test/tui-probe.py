#!/usr/bin/env python3
"""Exercise actual Pi transcript switching in a disposable pseudo-terminal.

Run with: python3 test/tui-probe.py
No provider, model call, user session, or additional extension is required.
"""
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time

EXTENSION = Path(__file__).resolve().parent.parent / "index.ts"

ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def visible(data):
    return ANSI.sub("", data.decode("utf-8", "replace"))


def exercise(mode):
    with tempfile.TemporaryDirectory(prefix="pi-screen-switch-") as directory:
        now = int(time.time() * 1000)
        stamp = "2026-01-01T00:00:00.000Z"
        header = lambda sid: {"type": "session", "version": 3, "id": sid, "timestamp": stamp, "cwd": directory}
        child = Path(directory) / "child.jsonl"
        parent = Path(directory) / "parent.jsonl"
        child_entries = [header("child-test"),
            {"type": "message", "id": "abc", "parentId": None, "timestamp": stamp,
             "message": {"role": "user", "content": "Probe child prompt", "timestamp": now}},
            {"type": "message", "id": "def", "parentId": "abc", "timestamp": stamp,
             "message": {"role": "assistant", "content": [{"type": "text", "text": "PROBE_CHILD_TRANSCRIPT"},
                 {"type": "toolCall", "id": "tool-1", "name": "bash", "arguments": {"command": "echo TOOL_CARD_PROBE"}}], "timestamp": now}},
            {"type": "message", "id": "tool01", "parentId": "def", "timestamp": stamp,
             "message": {"role": "toolResult", "toolCallId": "tool-1", "toolName": "bash", "content": [{"type": "text", "text": "FIRST_TOOL_OUTPUT\n" + "\n".join(f"output line {i}" for i in range(20)) + "\nTOOL_OUTPUT_PROBE"}], "isError": False, "timestamp": now}}]
        task = {"id": "sa-test", "agent": "explore", "title": "Probe task", "prompt": "Probe child prompt", "state": "done",
                "createdAt": now - 13000, "endedAt": now, "sessionFile": str(child)}
        parent_entries = [header("parent-test"),
            {"type": "message", "id": "parent01", "parentId": None, "timestamp": stamp,
             "message": {"role": "user", "content": "PROBE_PARENT_TRANSCRIPT", "timestamp": now}},
            {"type": "message", "id": "parent02", "parentId": "parent01", "timestamp": stamp,
             "message": {"role": "assistant", "content": [{"type": "toolCall", "id": "parent-call", "name": "task", "arguments": {"agent": "explore", "prompt": "Probe child prompt"}}],
                 "api": "openai-completions", "provider": "test", "model": "test", "usage": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0, "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0}}, "stopReason": "toolUse", "timestamp": now}},
            {"type": "message", "id": "parent03", "parentId": "parent02", "timestamp": stamp,
             "message": {"role": "toolResult", "toolCallId": "parent-call", "toolName": "task", "content": [{"type": "text", "text": "Started"}],
                 "details": {"handle": "sa-test", "agent": "explore", "name": "Inspect probe files", "title": "Probe task", "prompt": "Probe child prompt", "state": "running"}, "isError": False, "timestamp": now}},
            {"type": "custom", "id": "11111111", "parentId": "parent03",
             "timestamp": stamp, "customType": "subagents-task", "data": task},
            {"type": "message", "id": "parent04", "parentId": "11111111", "timestamp": stamp,
             "message": {"role": "custom", "customType": "subagent", "content": "DELIVERY_BODY_PROBE detailed result",
                 "display": True, "details": {"state": "done", "agent": "explore", "title": "Probe task", "handle": "sa-test", "elapsedMs": 12000}, "timestamp": now}}]
        for file, entries in [(child, child_entries), (parent, parent_entries)]:
            file.write_text("".join(json.dumps(entry) + "\n" for entry in entries))

        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 36, 120, 0, 0))
        # A probe launched from an attached subagent must behave like a Parent.
        env = {key: value for key, value in os.environ.items()
               if key not in ("PI_SUBAGENT_CHILD", "PI_SUBAGENT_DEPTH", "PI_ATTACH_TASK_ID", "PI_ATTACH_LEDGER")}
        env["TERM"] = "xterm-256color"
        env["PI_CODING_AGENT_DIR"] = str(Path(directory) / "agent")
        # This probe exercises the RPC transcript fallback with fixture sessions.
        config = Path(directory) / "config.json"
        config.write_text(json.dumps({"transport": "rpc"}))
        env["PI_ATTACH_CONFIG"] = str(config)
        proc = subprocess.Popen(["pi", "--tui-mode", mode, "--no-extensions", "--no-mcp", "-e", str(EXTENSION),
                                 "--session", str(parent)], stdin=slave, stdout=slave, stderr=slave,
                                cwd=directory, env=env, start_new_session=True)
        os.close(slave)
        output = bytearray()

        def collect(seconds):
            deadline = time.monotonic() + seconds
            while time.monotonic() < deadline:
                readable, _, _ = select.select([master], [], [], 0.1)
                if readable:
                    try:
                        output.extend(os.read(master, 65536))
                    except OSError:
                        break

        try:
            collect(2.0)
            _dump = lambda: Path(f"/tmp/probe-fail-{mode}.ansi").write_bytes(output)
            # A finished Task leaves the Agent List; the delivery notice is the record.
            assert b"Inspect probe files" in output, f"{mode}: delivery did not name the Task"
            assert b"Started in background" not in output, f"{mode}: stale launch wording"
            assert b"DELIVERY_BODY_PROBE" not in output, f"{mode}: delivery body should be collapsed"
            assert b"ctrl+o" in output, f"{mode}: delivery should advertise expansion"
            assert b"Explore" in output, f"{mode}: delivery should name the agent"
            os.write(master, b"\x0f")
            collect(0.4)
            assert b"DELIVERY_BODY_PROBE" in output, f"{mode}: delivery body did not expand"
            os.write(master, b"\x0f")
            collect(0.2)
            capture = os.environ.get("PI_SUBAGENTS_TUI_CAPTURE")
            if capture:
                Path(f"{capture}-{mode}-parent.ansi").write_bytes(output)
            # /agents is the way back to a finished Task.
            os.write(master, b"/agents")
            collect(0.4)
            os.write(master, b"\r")
            collect(0.8)
            assert b"Subagents" in output, f"{mode}: /agents did not open a picker"
            os.write(master, b"\r")
            collect(0.6)
            assert b"PROBE_CHILD_TRANSCRIPT" in output, f"{mode}: child transcript did not appear"
            assert b"TOOL_CARD_PROBE" in output and b"TOOL_OUTPUT_PROBE" in output, f"{mode}: native tool card missing"
            capture = os.environ.get("PI_SUBAGENTS_TUI_CAPTURE")
            if capture:
                Path(f"{capture}-{mode}-collapsed.ansi").write_bytes(output)
            before_expand = len(output)
            os.write(master, b"\x0f")  # Pi's ctrl+o: expand tool output
            collect(0.4)
            assert b"FIRST_TOOL_OUTPUT" in output[before_expand:], f"{mode}: tool output did not expand"
            if capture:
                Path(f"{capture}-{mode}-expanded.ansi").write_bytes(output)
            assert b"esc main" in output, f"{mode}: child view did not appear"

            # Claude parity: the Agent List keeps focus when a child opens, the
            # Parent row reads ◯ main, keyboard selection is the ❯ marker, and
            # the contextual hint sits above the list.
            screen = visible(output)
            assert "esc focus child" in screen, f"{mode}: list did not open focused with a hint"
            assert "◯ main" in screen, f"{mode}: inactive main glyph missing"
            assert "❯" in screen, f"{mode}: selection marker missing"

            # Pi's ctrl+o belongs to the child and blurred the list; Down on an
            # empty editor focuses it again, selecting `main` as Claude's list does.
            before_focus = len(output)
            os.write(master, b"\x1b[B")
            collect(0.4)
            focused = visible(output[before_focus:])
            assert "esc focus child" in focused, f"{mode}: Down did not refocus the list"
            assert "❯ ◯ main" in focused, f"{mode}: Down on the child editor did not select main"

            # A second Down moves the selection to the child.
            before_child = len(output)
            os.write(master, b"\x1b[B")
            collect(0.3)
            selected = visible(output[before_child:])
            assert "❯ ✓ explore" in selected, f"{mode}: Down did not select the child"

            # Esc with the list focused blurs only: the child stays on screen.
            before_blur = len(output)
            os.write(master, b"\x1b")
            collect(0.5)
            assert b"PROBE_PARENT_TRANSCRIPT" not in output[before_blur:], f"{mode}: first Esc left the child"

            # A finished viewer closes on the next Esc, with no Task to stop.
            before_close = len(output)
            os.write(master, b"\x1b")
            collect(0.6)
            if mode == "fullscreen" and b"PROBE_PARENT_TRANSCRIPT" not in output[before_close:]:
                for _ in range(4):
                    os.write(master, b"\x1b[5~")  # page up in fullscreen transcript
                    collect(0.2)
            assert b"PROBE_PARENT_TRANSCRIPT" in output[before_close:], f"{mode}: second Esc did not close the finished viewer"

            # Returning to main is explicit: select `main` with Up, then Enter.
            before_return = len(output)
            os.write(master, b"/agents")
            collect(0.4)
            os.write(master, b"\r")
            collect(0.8)
            os.write(master, b"\r")  # choose the finished Task
            collect(0.8)
            os.write(master, b"\x1b[A")
            collect(0.2)
            os.write(master, b"\r")
            collect(0.6)
            if mode == "fullscreen" and b"PROBE_PARENT_TRANSCRIPT" not in output[before_return:]:
                for _ in range(4):
                    os.write(master, b"\x1b[5~")
                    collect(0.2)
            assert b"PROBE_PARENT_TRANSCRIPT" in output[before_return:], f"{mode}: main + Enter did not return"

            # Steering still goes to the child, not to the Parent session. Then
            # Esc on the focused child either stops the resumed Task or closes a
            # viewer that had already settled; both restore the Parent.
            os.write(master, b"/agents")
            collect(0.4)
            os.write(master, b"\r")
            collect(0.8)
            os.write(master, b"\r")  # choose the finished Task
            collect(0.8)
            os.write(master, b"PROBE_FAILED_STEER")
            collect(0.1)
            os.write(master, b"\r")
            collect(0.3)
            parent_messages = [json.loads(line).get("message", {}) for line in parent.read_text().splitlines()]
            assert not any(message.get("role") == "user" and "PROBE_FAILED_STEER" in str(message.get("content"))
                           for message in parent_messages), f"{mode}: message leaked into parent session"
            os.write(master, b"\x15")  # clear restored editor text before navigating
            collect(0.1)
            before = len(output)
            os.write(master, b"\x1b")
            collect(0.6)
            if mode == "fullscreen" and b"PROBE_PARENT_TRANSCRIPT" not in output[before:]:
                for _ in range(4):
                    os.write(master, b"\x1b[5~")
                    collect(0.2)
            assert b"PROBE_PARENT_TRANSCRIPT" in output[before:], f"{mode}: focused-child Esc did not restore the Parent"
            assert proc.poll() is None, f"{mode}: Pi exited unexpectedly"
            print(f"PASS {mode}: list focus, Esc blur/close, main+Enter, focused-child Esc")
        except AssertionError:
            _dump()
            raise
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
            os.close(master)


if __name__ == "__main__":
    for selected_mode in ("regular", "fullscreen"):
        exercise(selected_mode)
