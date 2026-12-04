#!/usr/bin/env python3
"""Run with python3 test/delivery-timing-e2e.py (real Pi; local provider only)."""
import importlib.util
import json
import shutil
import sys
import time
from pathlib import Path

spec = importlib.util.spec_from_file_location("pi_probe", Path(__file__).with_name("nested-resume-e2e.py"))
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)
fake = harness.fake_provider
base_handler = fake.make_handler
idle = "--idle" in sys.argv


def handler(state):
    cls = base_handler(state)

    class DeliveryProbe(cls):
        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            users = " ".join(fake.user_texts(req))
            history = json.dumps(req["messages"])
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()

            def call(name, id_, args):
                self.chunk(self.envelope({"role": "assistant"}))
                self.chunk(self.envelope({"tool_calls": [{
                    "index": 0, "id": id_, "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)},
                }]}))
                self.chunk(self.envelope({}, "tool_calls"))
                self.usage()

            try:
                if "DELIVERY_PARENT_PROMPT" not in users:
                    assert "DELIVERY_CHILD_PROMPT" in users
                    time.sleep(1)
                    if idle:
                        deadline = time.monotonic() + 10
                        while "parent-yielded" not in state.requests and time.monotonic() < deadline:
                            time.sleep(0.02)
                        assert "parent-yielded" in state.requests
                        time.sleep(0.5)  # Allow Pi to settle the parent's completed turn.
                    self.text("DELIVERY_CHILD_REPORT")
                    state.record("child-reported")
                elif "launch-probe" not in history:
                    call("task", "launch-probe", {"agent": "explore", "prompt": "DELIVERY_CHILD_PROMPT"})
                elif idle:
                    if "DELIVERY_CHILD_REPORT" in history:
                        assert "PARENT_WAITING_IDLE" in history
                        state.record(f"idle-request:report={history.count('DELIVERY_CHILD_REPORT')}")
                        self.text("PARENT_SAW_REPORT")
                    else:
                        self.text("PARENT_WAITING_IDLE")
                        state.record("parent-yielded")
                elif "boundary-1" not in history:
                    call("bash", "boundary-1", {"command": "sleep 3; printf BATCH_DONE"})
                elif "boundary-2" not in history:
                    tools = [message for message in req["messages"] if message["role"] == "tool"]
                    batch_done = any("BATCH_DONE" in json.dumps(message["content"]) for message in tools)
                    state.record(f"next-request:batch={batch_done} report={history.count('DELIVERY_CHILD_REPORT')}")
                    call("bash", "boundary-2", {"command": "true"})
                elif "DELIVERY_CHILD_REPORT" in history:
                    state.record(f"later-request:report={history.count('DELIVERY_CHILD_REPORT')}")
                    self.text("PARENT_SAW_REPORT")
                else:
                    self.text("PARENT_FINISHED_WITHOUT_REPORT")
                self.wfile.write(b"data: [DONE]\n\n")
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass
            finally:
                self.close_connection = True

    return DeliveryProbe


if __name__ == "__main__":
    fake.make_handler = handler
    session = harness.Session()
    try:
        session.start()
        session.send("DELIVERY_PARENT_PROMPT\r")
        assert session.wait_for(lambda: "PARENT_SAW_REPORT" in session.raw_text(), 20), session.state.requests
        if idle:
            assert session.state.requests == ["parent-yielded", "child-reported", "idle-request:report=1"], session.state.requests
            print("PASS: completed subagent report wakes an idle parent, once")
        else:
            assert session.state.requests == [
                "child-reported", "next-request:batch=True report=1", "later-request:report=1",
            ], session.state.requests
            print("PASS: completed subagent report reaches the next parent request after the running tool, once")
    finally:
        session.close()
        shutil.rmtree(session.dir)
