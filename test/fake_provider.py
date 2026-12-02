#!/usr/bin/env python3
"""Deterministic, local, OpenAI-compatible provider for the nested-resume E2E.

It listens on 127.0.0.1 only: no network egress and no paid provider. The
markers in the conversation's *user* messages decide what a request means, so
the whole process tree (Parent, holder child, two nested Tasks, one resume) can
be driven from one terminal.

  PARENT_PROMPT_E2E     the Parent delegates to a general-purpose holder child
  CHILD_PROMPT_E2E      the holder delegates to two explore Tasks:
                          NESTED_ONESHOT_E2E finishes and exits,
                          NESTED_PROMPT_E2E streams, keeping the holder alive
  NESTED_ONESHOT_E2E    the nested Task that finishes first
  NESTED_RESUME_E2E     the fresh instruction sent to that finished Task
                        (same transcript, new process)
  NESTED_PROMPT_E2E     the nested Task that never finishes on its own

`start(..., both_nested_stream=True)` gives the child two streaming nested
Tasks instead, so a keyboard test has two live siblings to move between.

The order matters: a resumed request still contains NESTED_ONESHOT_E2E in its
history, so the fresh marker has to win.

Every request is logged with its model, user-message count and last user text.
That log is the evidence that a resumed request carried both the old transcript
and the new instruction, and that a refused resume never reached the provider.
"""
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PARENT = "PARENT_PROMPT_E2E"
CHILD = "CHILD_PROMPT_E2E"
ONESHOT = "NESTED_ONESHOT_E2E"
RESUME = "NESTED_RESUME_E2E"
NESTED = "NESTED_PROMPT_E2E"
NESTED_TWO = "NESTED_PROMPT_TWO_E2E"

ANSWERS = {
    "oneshot": "NESTED_ONESHOT_ANSWER_E2E",
    "resume": "NESTED_RESUME_ANSWER_E2E",
    "child": "CHILD_TURN_DONE",
    "parent": "PARENT_TURN_DONE",
}


def user_texts(body):
    texts = []
    for message in body.get("messages") or []:
        if message.get("role") != "user":
            continue
        content = message.get("content")
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    texts.append(part.get("text") or "")
    return texts


def has_tool_history(body):
    for message in body.get("messages") or []:
        if message.get("role") == "assistant" and message.get("tool_calls"):
            return True
    return False


class State:
    def __init__(self, log_path, both_nested_stream=False):
        self.lock = threading.Lock()
        self.requests = []
        self.log_path = log_path
        self.stopping = False
        self.both_nested_stream = both_nested_stream

    def record(self, line):
        with self.lock:
            stamp = time.strftime("%H:%M:%S")
            with open(self.log_path, "a", encoding="utf-8") as handle:
                handle.write(f"{stamp} {line}\n")
            self.requests.append(line)


def make_handler(state):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            return

        def do_GET(self):
            body = json.dumps({"data": [{"id": "fake-model", "object": "model"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b"{}"
            try:
                body = json.loads(raw.decode("utf-8", "replace"))
            except Exception:
                body = {}
            texts = user_texts(body)
            joined = "\n".join(texts)
            if RESUME in joined:
                level = "nested-resume"
            elif ONESHOT in joined:
                level = "nested-oneshot"
            elif NESTED_TWO in joined:
                level = "nested-two"
            elif NESTED in joined:
                level = "nested-stream"
            elif CHILD in joined:
                level = "child"
            elif PARENT in joined:
                level = "parent"
            else:
                level = "unknown"
            follow_up = has_tool_history(body)
            last = texts[-1].splitlines()[0][:80] if texts else ""
            state.record(
                f"POST /{self.path} level={level} follow_up={follow_up} "
                f"users={len(texts)} model={body.get('model')} last={last!r}"
            )
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                if level == "nested-stream":
                    self.stream_forever("NESTED_STREAM")
                    return
                if level == "nested-two":
                    self.stream_forever("NESTED_TWO_STREAM")
                    return
                if level == "nested-resume":
                    self.delayed_text(ANSWERS["resume"], 4.0, "RESUMED_WORK")
                    return
                if level == "nested-oneshot":
                    self.delayed_text(ANSWERS["oneshot"], 1.5, "ONESHOT_WORK")
                    return
                if level == "child":
                    if follow_up:
                        self.text(ANSWERS["child"])
                    elif state.both_nested_stream:
                        self.tool_calls([
                            ("explore", "Nested probe one", NESTED, "call-nested-one"),
                            ("explore", "Nested probe two", NESTED_TWO, "call-nested-two"),
                        ])
                    else:
                        self.tool_calls([
                            ("explore", "Nested one-shot probe", ONESHOT, "call-nested-oneshot"),
                            ("explore", "Nested stream probe", NESTED, "call-nested-stream"),
                        ])
                    return
                if level == "parent":
                    if follow_up:
                        self.text(ANSWERS["parent"])
                    else:
                        self.tool_calls([("general-purpose", "Holder child probe", CHILD, "call-child")])
                    return
                self.text("FAKE_READY")
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                try:
                    self.wfile.write(b"data: [DONE]\n\n")
                    self.wfile.flush()
                except Exception:
                    pass
                self.close_connection = True

        # -- streaming helpers -------------------------------------------------

        def chunk(self, payload):
            data = json.dumps(payload)
            self.wfile.write(f"data: {data}\n\n".encode())
            self.wfile.flush()

        def envelope(self, delta, finish=None):
            return {
                "id": "chatcmpl-fake",
                "object": "chat.completion.chunk",
                "created": int(time.time()),
                "model": "fake-model",
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish}],
            }

        def text(self, value):
            self.chunk(self.envelope({"role": "assistant", "content": value}))
            self.chunk(self.envelope({}, "stop"))
            self.usage()

        def delayed_text(self, value, seconds, marker):
            """Keep the process alive long enough for a writer/PID sample."""
            self.chunk(self.envelope({"role": "assistant", "content": ""}))
            deadline = time.monotonic() + seconds
            index = 0
            while not state.stopping and time.monotonic() < deadline:
                index += 1
                self.chunk(self.envelope({"content": f"{marker}_{index} "}))
                time.sleep(0.5)
            self.chunk(self.envelope({"content": value}))
            self.chunk(self.envelope({}, "stop"))
            self.usage()

        def tool_calls(self, calls):
            self.chunk(self.envelope({"role": "assistant"}))
            payload = []
            for index, (agent, name, prompt, call_id) in enumerate(calls):
                arguments = json.dumps({"agent": agent, "name": name, "prompt": prompt})
                payload.append(
                    {
                        "index": index,
                        "id": call_id,
                        "type": "function",
                        "function": {"name": "task", "arguments": arguments},
                    }
                )
            self.chunk(self.envelope({"tool_calls": payload}))
            self.chunk(self.envelope({}, "tool_calls"))
            self.usage()

        def usage(self):
            self.chunk(
                {
                    "id": "chatcmpl-fake",
                    "object": "chat.completion.chunk",
                    "created": int(time.time()),
                    "model": "fake-model",
                    "choices": [],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
                }
            )

        def stream_forever(self, marker="NESTED_STREAM"):
            self.chunk(self.envelope({"role": "assistant", "content": ""}))
            deadline = time.monotonic() + 1500
            index = 0
            while not state.stopping and time.monotonic() < deadline:
                index += 1
                self.chunk(self.envelope({"content": f"{marker}_{index} "}))
                time.sleep(1.0)

    return Handler


def start(log_path, both_nested_stream=False):
    state = State(log_path, both_nested_stream=both_nested_stream)
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, state
