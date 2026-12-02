#!/usr/bin/env python3
"""Real-process end-to-end test: resume a finished nested Subagent from the root.

Run with: python3 test/nested-resume-e2e.py [--keep]

It launches a real Parent Pi TUI, a real holder child Pi TUI and two real nested
Pi TUIs on local PTYs, all against the deterministic local provider in
fake_provider.py. No paid provider, no network egress and no private session is
used.

What passing proves:

  * the Parent delegates to a holder child, and the holder delegates to a
    one-shot nested Task and a streaming nested Task (depth 2);
  * the one-shot nested Task finishes while the holder is still alive;
  * the Parent's Agent List offers that finished nested row, and Enter asks for
    a fresh instruction that names where it will go;
  * the Parent routes the instruction to the holder over the control socket and
    the holder resumes the Task in the same session file, with the same model
    and depth, and only one process ever writes it;
  * the nested answer is delivered into the holder's session, not the Parent's;
  * asking the holder to resume a *live* nested Task is refused over the real
    control socket, with no new provider request and no second writer;
  * once the holder has exited, the Parent offers no nested row, the control
    socket is gone, and nothing adopts the nested session.

The Agent List row state comes from the holder's published ledger, so the test
waits for real state instead of assuming timing (concurrency is 4, so both
nested Tasks run at once and their order is not fixed).
"""
import argparse
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SCREEN = HERE / "screen.mjs"
sys.path.insert(0, str(HERE))
import fake_provider  # noqa: E402

ANSI = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
COLS, ROWS = 120, 46
CONTROL_VERSION = 1
ONESHOT = "Nested one-shot probe"
GUARD_MESSAGE = "GUARD_REFUSAL_MUST_NOT_RUN"
STREAM = "Nested stream probe"
FRESH = "NESTED_RESUME_E2E fresh instruction from the root"
RESULT = {
    "test": "nested-resume-e2e",
    "extension": str(ROOT / "index.ts"),
    "transport": "pty",
    "provider": "local fake (127.0.0.1)",
    "checks": {},
    "evidence": {},
    "limitations": [],
}


def visible(data):
    if isinstance(data, (bytes, bytearray)):
        data = bytes(data).decode("utf-8", "replace")
    return ANSI.sub("", data)


def check(key, value, detail=None):
    RESULT["checks"][key] = bool(value)
    if detail is not None:
        RESULT["evidence"][key] = detail
    print(f"  {'PASS' if value else 'FAIL'} {key}" + (f" — {detail}" if detail is not None else ""), flush=True)
    return bool(value)


# -- process and session inspection ------------------------------------------


def process_env(pid):
    try:
        parts = Path(f"/proc/{pid}/environ").read_bytes().split(b"\0")
    except OSError:
        return {}
    values = {}
    for part in parts:
        key, separator, value = part.partition(b"=")
        if separator:
            values[key.decode("utf-8", "replace")] = value.decode("utf-8", "replace")
    return values


def process_cwd(pid):
    try:
        return os.readlink(f"/proc/{pid}/cwd")
    except OSError:
        return None


def scan_processes():
    found = []
    try:
        entries = os.listdir("/proc")
    except OSError:
        return found
    for entry in entries:
        if not entry.isdigit():
            continue
        values = process_env(entry)
        task_id = values.get("PI_ATTACH_TASK_ID")
        if not task_id:
            continue
        found.append(
            {
                "pid": int(entry),
                "taskId": task_id,
                "depth": values.get("PI_SUBAGENT_DEPTH"),
                "cwd": process_cwd(int(entry)),
                "control": values.get("PI_ATTACH_CONTROL"),
                "token": values.get("PI_ATTACH_CONTROL_TOKEN"),
                "owns": values.get("PI_ATTACH_SESSION_GUARD_OWN"),
            }
        )
    return sorted(found, key=lambda item: item["pid"])


def writers_of(session_file):
    target = str(session_file)
    return [item for item in scan_processes() if item["owns"] == target]


def session_header(file):
    try:
        with open(file, encoding="utf-8") as handle:
            return json.loads(handle.readline())
    except Exception:
        return {}


def session_files(sessions_dir):
    return sorted(Path(sessions_dir).glob("*.jsonl"))


def files_for_task(sessions_dir, task_id):
    found = []
    for file in session_files(sessions_dir):
        header = session_header(file)
        if (header.get("piAttach") or {}).get("taskId") == task_id:
            found.append(file)
    return found


def parent_session_file(sessions_dir):
    for file in session_files(sessions_dir):
        header = session_header(file)
        if header.get("type") == "session" and not header.get("piAttach"):
            return file
    return None


def socket_refuses(path):
    probe = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    probe.settimeout(2)
    try:
        probe.connect(path)
        return False
    except OSError:
        return True
    finally:
        probe.close()


# -- the real terminal session ----------------------------------------------


class Session:
    def __init__(self):
        self.dir = Path(tempfile.mkdtemp(prefix="pi-attach-nested-resume-e2e-"))
        self.raw = self.dir / "parent.raw"
        self.provider_log = self.dir / "provider.log"
        self.sessions = self.dir / "sessions"
        self.sessions.mkdir()
        self.guard_report = self.dir / "guard.json"
        self.output = bytearray()
        self.screen_seq = 0
        self.captures = {}

    def start(self, both_nested_stream=False):
        self.server, self.state = fake_provider.start(
            str(self.provider_log), both_nested_stream=both_nested_stream
        )
        port = self.server.server_address[1]
        self.build_agent_dir(port)
        self.config = self.dir / "pi-attach.json"
        self.config.write_text(json.dumps({"transport": "pty", "nesting": {"maxDepth": 2}}, indent=2))
        self.work = self.dir / "work"
        self.work.mkdir()

        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        env = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith(("PI_SUBAGENT_", "PI_ATTACH_"))
        }
        env["TERM"] = "xterm-256color"
        env["PI_CODING_AGENT_DIR"] = str(self.agent)
        env["PI_ATTACH_CONFIG"] = str(self.config)
        env["NESTED_GUARD_REPORT"] = str(self.guard_report)
        env["NESTED_GUARD_MESSAGE"] = GUARD_MESSAGE
        self.master = master
        self.proc = subprocess.Popen(
            ["pi", "--tui-mode", "fullscreen", "--model", "fake/fake-model", "--session-dir", str(self.sessions), "--approve"],
            stdin=slave,
            stdout=slave,
            stderr=slave,
            cwd=self.work,
            env=env,
            start_new_session=True,
        )
        os.close(slave)
        self.wait_ready()

    def wait_ready(self, timeout=45.0):
        # Pi draws its editor and footer last; a screen with several lines and a
        # footer hint means typing will reach the editor. The prompt is retried
        # below anyway, so a slow machine does not fail the test.
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.collect(0.25)
            text = self.raw_text()
            if "esc" in text.lower() and len([line for line in text.splitlines() if line.strip()]) >= 5:
                return True
        return False

    def prompt_until(self, prompt, level, timeout=90.0, attempts=4):
        for _ in range(attempts):
            self.send(prompt + "\r", 1.0)
            if self.wait_for(lambda: self.provider_count(level) >= 1, timeout):
                return True
        return False

    def build_agent_dir(self, port):
        self.agent = self.dir / "agent"
        (self.agent / "extensions").mkdir(parents=True, exist_ok=True)
        os.symlink(ROOT / "index.ts", self.agent / "extensions" / "pi-attach.ts")
        shutil.copy(HERE / "nested-live-refusal-extension.ts", self.agent / "extensions" / "nested-live-refusal.ts")
        (self.agent / "models.json").write_text(
            json.dumps(
                {
                    "$schema": "https://pi.dev/schemas/models.schema.json",
                    "providers": {
                        "fake": {
                            "baseUrl": f"http://127.0.0.1:{port}/v1",
                            "api": "openai-completions",
                            "apiKey": "fake",
                            "models": [
                                {
                                    "id": "fake-model",
                                    "name": "Fake Model",
                                    "reasoning": False,
                                    "input": ["text"],
                                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                                    "contextWindow": 128000,
                                    "maxTokens": 8192,
                                }
                            ],
                        }
                    },
                },
                indent=2,
            )
        )

    def close(self):
        try:
            self.state.stopping = True
        except Exception:
            pass
        try:
            if self.proc.poll() is None:
                os.killpg(self.proc.pid, signal.SIGTERM)
                try:
                    self.proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(self.proc.pid, signal.SIGKILL)
                    self.proc.wait()
        except Exception:
            pass
        try:
            os.close(self.master)
        except Exception:
            pass
        try:
            self.server.shutdown()
        except Exception:
            pass

    # -- terminal ------------------------------------------------------------

    def collect(self, seconds):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            readable, _, _ = select.select([self.master], [], [], 0.05)
            if readable:
                try:
                    chunk = os.read(self.master, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                self.output.extend(chunk)

    def send(self, data, seconds=0.6):
        payload = data.encode() if isinstance(data, str) else data
        os.write(self.master, payload)
        self.collect(seconds)

    def type_text(self, text, delay=0.05):
        for char in text:
            self.send(char, delay)

    def raw_text(self):
        return visible(bytes(self.output))

    def wait_for(self, predicate, timeout):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.collect(0.2)
            try:
                if predicate():
                    return True
            except Exception:
                pass
        return False

    def wait_text(self, needle, timeout, label, quiet=0.4):
        if not self.wait_for(lambda: needle in self.raw_text(), timeout):
            raise AssertionError(f"{label}: never saw {needle!r}")
        self.collect(quiet)

    def screen(self):
        self.raw.write_bytes(bytes(self.output))
        result = subprocess.run(["node", str(SCREEN), str(COLS), str(ROWS), str(self.raw)],
                                capture_output=True, text=True, timeout=120)
        if result.returncode != 0:
            raise RuntimeError(f"screen render failed: {result.stderr}")
        return json.loads(result.stdout)["lines"]

    def capture(self, name):
        self.screen_seq += 1
        lines = self.screen()
        self.captures[name] = [line for line in lines if line.strip()]
        (self.dir / f"screen-{self.screen_seq:02d}-{name}.txt").write_text(
            "\n".join(f"{index:02d}|{line}" for index, line in enumerate(lines)) + "\n"
        )
        return lines

    def selected_line(self, label, needle):
        for line in self.capture(label):
            if "❯" in line and needle in line:
                return line.strip()
        return None

    def wait_screen(self, predicate, timeout, interval=1.5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.collect(0.25)
            if predicate(self.screen()):
                return True
            self.collect(interval)
        return predicate(self.screen())

    # -- artifacts -----------------------------------------------------------

    def ledger_paths(self):
        return sorted((self.sessions / "subagents" / "ledgers").glob("*.json"))

    def ledgers(self):
        out = {}
        for file in self.ledger_paths():
            try:
                out[file.name] = json.loads(file.read_text())
            except Exception:
                continue
        return out

    def nested_task(self, name):
        for ledger in self.ledgers().values():
            for task in ledger.get("tasks", []):
                if task.get("name") == name:
                    return ledger, task
        return None, None

    def provider_lines(self):
        return self.provider_log.read_text().splitlines() if self.provider_log.exists() else []

    def provider_count(self, level):
        return sum(f"level={level}" in line for line in self.provider_lines())

    def select_row(self, name):
        # Down on the empty Parent editor enters the Agent List on `main`; each
        # further press moves one row. Rows are read from the live ledger, so the
        # test walks until the finished nested Task is the selected row.
        self.send("\x1b[B", 0.8)
        for attempt in range(8):
            line = self.selected_line(f"select-{attempt}", name)
            if line:
                RESULT["evidence"].setdefault("selectedRows", []).append(line)
                return line
            self.send("\x1b[B", 0.6)
        return None


def main():
    if not shutil.which("pi"):
        print("nested-resume-e2e: the `pi` binary is not on PATH", flush=True)
        return 2
    if not shutil.which("node"):
        print("nested-resume-e2e: node is required for the screen renderer", flush=True)
        return 2
    renderer = subprocess.run(
        ["node", "-e", "import('@xterm/headless').then(() => process.exit(0), () => process.exit(1))"],
        cwd=str(ROOT),
        capture_output=True,
    )
    if renderer.returncode != 0:
        print("nested-resume-e2e: the optional dependency @xterm/headless is required to read the screen", flush=True)
        return 2

    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", action="store_true", help="keep the run directory (it is always kept)")
    parser.parse_args()

    session = Session()
    run_dir = str(session.dir)
    RESULT["evidence"]["runDir"] = run_dir
    print(f"run: {run_dir}", flush=True)
    try:
        session.start()

        # -- real process tree: Parent -> holder -> two nested Tasks ----------
        if not session.prompt_until("PARENT_PROMPT_E2E", "parent"):
            raise AssertionError("the Parent never reached the provider")
        if not session.wait_for(lambda: session.provider_count("child") >= 1, 90):
            raise AssertionError("the holder child never reached the provider")
        if not session.wait_for(
            lambda: session.provider_count("nested-oneshot") >= 1 and session.provider_count("nested-stream") >= 1,
            120,
        ):
            raise AssertionError("the nested Tasks never reached the provider")

        # Concurrency is 4, so both nested Tasks run at once; neither order is
        # assumed. Watch the one-shot finish while the stream keeps the holder up.
        oneshot_pids = set()
        oneshot_writer_processes = []
        max_oneshot_writers = 0
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            session.collect(0.1)
            _ledger, candidate = session.nested_task(ONESHOT)
            if candidate and candidate.get("state") == "running":
                files = files_for_task(session.sessions, candidate["id"])
                if files:
                    writers = writers_of(files[0])
                    max_oneshot_writers = max(max_oneshot_writers, len(writers))
                    oneshot_pids.update(item["pid"] for item in writers)
                    for item in writers:
                        if item not in oneshot_writer_processes:
                            oneshot_writer_processes.append(item)
            if candidate and candidate.get("state") in ("done", "failed", "stopped"):
                break
        ledger, oneshot = session.nested_task(ONESHOT)
        if oneshot is None:
            raise AssertionError("the one-shot nested Task never appeared in the holder ledger")
        check("nested_task_finished_while_owner_alive", oneshot["state"] == "done", oneshot["state"])
        holder_id = ledger["taskId"]
        stream = session.nested_task(STREAM)[1]
        check("holder_still_alive", (stream or {}).get("state") == "running", (stream or {}).get("state"))
        check(
            "concurrency_allowed_both_nested_tasks",
            session.provider_count("nested-oneshot") >= 1 and session.provider_count("nested-stream") >= 1,
            {"oneshot": session.provider_count("nested-oneshot"), "stream": session.provider_count("nested-stream")},
        )

        oneshot_files = files_for_task(session.sessions, oneshot["id"])
        check("one_session_file_per_nested_task", len(oneshot_files) == 1, [str(file) for file in oneshot_files])
        session_file = oneshot_files[0]
        header_before = session_header(session_file)
        size_before = session_file.stat().st_size
        check("original_nested_writer_observed", max_oneshot_writers == 1, sorted(oneshot_pids))
        RESULT["evidence"]["nestedBefore"] = {
            "taskId": oneshot["id"],
            "sessionFile": str(session_file),
            "sessionId": header_before.get("id"),
            "size": size_before,
            "originalWriters": oneshot_writer_processes,
        }
        check(
            "original_writer_ran_at_depth_two",
            bool(oneshot_writer_processes) and all(item["depth"] == "2" for item in oneshot_writer_processes),
            [item["depth"] for item in oneshot_writer_processes],
        )
        if not session.wait_for(lambda: writers_of(session_file) == [], 45):
            raise AssertionError("the finished nested process never exited")
        check("nested_process_exited_before_resume", writers_of(session_file) == [], [])

        # -- select the finished nested row and give a fresh instruction ------
        selected = session.select_row(ONESHOT)
        session.capture("01-nested-selected")
        check("parent_list_offers_finished_nested_row", selected is not None, selected)

        session.send("\r", 1.2)
        session.wait_text("Resume Explore", 25, "nested resume dialog")
        session.capture("02-resume-dialog")
        dialog = [line.strip() for line in session.captures["02-resume-dialog"]]
        check(
            "dialog_names_the_destination",
            any("Resume Explore" in line for line in dialog) and any("session" in line.lower() for line in dialog),
            [line for line in dialog if "Resume" in line or "session" in line.lower()][:3],
        )
        session.type_text(FRESH)
        session.send("\r", 0.5)

        # -- sample the resumed run from its first moment: writers, state, toast
        max_writers = 0
        seen_pids = set()
        seen_processes = []
        notices = []
        saw_running = False
        saw_resume_request = False
        last_notice_scan = 0.0
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            session.collect(0.1)
            writers = writers_of(session_file)
            max_writers = max(max_writers, len(writers))
            seen_pids.update(item["pid"] for item in writers)
            for item in writers:
                if item not in seen_processes:
                    seen_processes.append(item)
            saw_resume_request = saw_resume_request or session.provider_count("nested-resume") >= 1
            current = session.nested_task(ONESHOT)[1]
            if current and current.get("state") == "running":
                saw_running = True
            # The confirmation is a transient toast; look for it while it lives.
            if not notices and time.monotonic() - last_notice_scan > 0.8:
                last_notice_scan = time.monotonic()
                notices = [
                    line.strip()
                    for line in session.screen()
                    if "Resumed" in line or "Could not resume" in line or "cannot be resumed" in line
                ]
            if current and current.get("state") in ("done", "failed") and saw_running:
                break
            if current and current.get("state") == "failed":
                break
        if not saw_resume_request:
            session.capture("03-resume-not-routed")
            raise AssertionError("the resumed nested Task never reached the provider")
        session.collect(1.0)
        session.capture("03-resume-accepted")
        notice = next(iter(notices), None)
        RESULT["evidence"]["resumeNotice"] = notice
        check(
            "resume_confirmation_names_the_destination",
            notice is not None and "Resumed Explore" in notice and "answer arrives" in notice,
            notice,
        )
        session.capture("04-resumed-finished")

        resumed = session.nested_task(ONESHOT)[1]
        files_after = files_for_task(session.sessions, oneshot["id"])
        header_after = session_header(session_file)
        size_after = session_file.stat().st_size
        provider_text = "\n".join(session.provider_lines())
        resume_request = next((line for line in session.provider_lines() if "level=nested-resume" in line), "")
        users = int((re.search(r"users=(\d+)", resume_request) or [0, "0"])[1])
        RESULT["evidence"]["nestedAfter"] = {
            "taskId": resumed["id"],
            "state": resumed["state"],
            "sessionFile": str(session_file),
            "sessionId": header_after.get("id"),
            "size": size_after,
            "maxConcurrentWriters": max_writers,
            "writerPidsSeen": sorted(seen_pids),
            "writerProcessesSeen": seen_processes,
            "resumeRequest": resume_request,
        }

        check("same_nested_task_id", resumed["id"] == oneshot["id"], resumed["id"])
        check("same_session_file", len(files_after) == 1 and files_after[0] == session_file, [str(f) for f in files_after])
        check("same_session_id", header_after.get("id") == header_before.get("id"), header_after.get("id"))
        check("transcript_grew", size_after > size_before, f"{size_before} -> {size_after}")
        check("nested_finished_again", resumed["state"] == "done", resumed["state"])
        check("single_writer_max_one", max_writers == 1, max_writers)
        check("resumed_writer_observed", bool(seen_pids), sorted(seen_pids))
        check(
            "resumed_writer_kept_depth_and_model",
            bool(seen_processes)
            and all(item["depth"] == "2" for item in seen_processes)
            and "model=fake-model" in resume_request,
            [{key: item[key] for key in ("pid", "depth", "cwd")} for item in seen_processes],
        )
        check("old_writer_gone_after_resume", writers_of(session_file) == [], [])
        check(
            "fresh_instruction_reached_provider",
            "NESTED_RESUME_E2E" in resume_request,
            resume_request,
        )
        check(
            "old_transcript_present_in_resume_request",
            users >= 2,
            {"users": users, "request": resume_request},
        )
        check("holder_still_alive_after_resume", (session.nested_task(STREAM)[1] or {}).get("state") == "running")

        child_files = files_for_task(session.sessions, holder_id)
        delivered = False
        if child_files:
            deadline = time.monotonic() + 30
            while time.monotonic() < deadline:
                text = child_files[0].read_text(encoding="utf-8", errors="replace")
                if "NESTED_RESUME_ANSWER_E2E" in text:
                    delivered = True
                    break
                session.collect(0.2)
        parent_file = parent_session_file(session.sessions)
        parent_text = parent_file.read_text(encoding="utf-8", errors="replace") if parent_file else ""
        check("delivery_landed_in_holder_session", delivered, str(child_files[0]) if child_files else None)
        check(
            "nested_session_not_adopted_by_root",
            "NESTED_RESUME_ANSWER_E2E" not in parent_text and len(files_after) == 1,
            {"parentSession": str(parent_file), "filesForTask": [str(file) for file in files_after]},
        )

        # The holder is still running here; keep its identity for the exit path.
        holder_process = next((item for item in scan_processes() if item["taskId"] == holder_id), None)

        # -- a live nested Task is refused by its owner, in the real process ---
        # The Parent deliberately opens a live nested row instead of offering a
        # resume, so the E2E asks the owner directly with the same nested-control
        # request the PTY bridge emits. The holder answers from its own registry,
        # next to the live nested PTY it owns.
        guard_seen = session.wait_for(lambda: session.guard_report.exists(), 30)
        guard = {}
        if guard_seen:
            try:
                guard = json.loads(session.guard_report.read_text())
            except Exception:
                guard = {}
        reply = guard.get("reply") or {}
        RESULT["evidence"]["liveRefusal"] = guard
        check("live_nested_resume_refused", reply.get("ok") is False, reply)
        check(
            "live_refusal_names_two_writers",
            "already running" in (reply.get("error") or ""),
            reply.get("error"),
        )
        check(
            "live_refusal_spawned_no_process",
            GUARD_MESSAGE not in "\n".join(session.provider_lines())
            and session.provider_count("nested-resume") == 1,
            {"nestedResumeRequests": session.provider_count("nested-resume")},
        )
        check("live_nested_still_running", (session.nested_task(STREAM)[1] or {}).get("state") == "running")

        # -- once the holder exits, the root has no route to the nested session
        selected_live = session.select_row(STREAM)
        check("live_nested_row_selectable", selected_live is not None, selected_live)
        session.send("x", 1.0)
        holder_gone = session.wait_for(
            lambda: not any(item["taskId"] == holder_id for item in scan_processes()),
            90,
        )
        rows_gone = session.wait_screen(lambda lines: not any("└" in line for line in lines), 45)
        session.capture("05-holder-exited")
        list_rows = [
            line.strip()
            for line in session.captures["05-holder-exited"]
            if "●" in line or "❯" in line or "└" in line or "◯" in line
        ]
        RESULT["evidence"]["holderExitedPath"] = {
            "holderProcessGone": holder_gone,
            "nestedRowsRemoved": rows_gone,
            "listRowsAfterExit": list_rows,
            "writersOfNestedSession": [item["pid"] for item in writers_of(session_file)],
        }
        check("holder_process_observed_exiting", holder_gone)
        check("no_nested_row_after_holder_exit", rows_gone, list_rows)
        check(
            "nested_session_not_adopted_after_owner_exit",
            writers_of(session_file) == [] and len(files_for_task(session.sessions, oneshot["id"])) == 1,
            [item["pid"] for item in writers_of(session_file)],
        )
        control_path = (holder_process or {}).get("control")
        check(
            "holder_control_socket_gone",
            bool(control_path) and socket_refuses(control_path),
            control_path,
        )

        RESULT["limitations"].append(
            "The nested Task is resumable only while the holder that owns it is running or queued. "
            "A holder that has finished (including one held open for its own delivery) is not a route: "
            "the nested row disappears with it, and there is no root adoption of its session."
        )
        RESULT["limitations"].append(
            "The fresh instruction is a single-line dialog, and resume requires the PTY transport. "
            "The RPC transport keeps nested rows display-only, as before."
        )
        RESULT["ok"] = all(RESULT["checks"].values())
        return 0 if RESULT["ok"] else 1
    except Exception as error:
        RESULT["error"] = f"{type(error).__name__}: {error}"
        try:
            session.capture("failure")
            RESULT["evidence"]["failureScreen"] = session.captures.get("failure", [])
            RESULT["evidence"]["provider"] = session.provider_lines()
            RESULT["evidence"]["ledgers"] = session.ledgers()
        except Exception:
            pass
        print(f"\nE2E FAILED: {error}", flush=True)
        return 1
    finally:
        session.close()
        (Path(run_dir) / "result.json").write_text(json.dumps(RESULT, indent=2) + "\n")
        print(json.dumps(RESULT["checks"], indent=2), flush=True)
        print(f"result: {Path(run_dir) / 'result.json'}", flush=True)


if __name__ == "__main__":
    sys.exit(main())
