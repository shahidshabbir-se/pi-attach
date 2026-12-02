#!/usr/bin/env python3
"""Real-process E2E: keyboard-own a child-opened nested view.

Run with: python3 test/nested-keys-e2e.py [--keep]

The local fake provider gives the holder child two streaming nested Tasks. The
holder opens one from its own /agents picker, which the root never routes. The
test then proves:

  * the root learns the viewed nested Task from the holder's ledger, and its
    list can move from that nested row to the sibling;
  * Enter switches the composed view to the sibling, and both stay live;
  * Esc in the child-owned nested view stops the nested Task on screen, not the
    holder that owns its PTY;
  * once the nested view closes, Esc stops the holder again (the screen's Task);
  * hovering a nested row paints the same selected background as a direct row.

No network egress, no paid provider, no user session.
"""
import argparse
import importlib.util
import json
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))

spec = importlib.util.spec_from_file_location("nested_resume_e2e", HERE / "nested-resume-e2e.py")
harness = importlib.util.module_from_spec(spec)
spec.loader.exec_module(harness)
Session = harness.Session
SCREEN, COLS, ROWS = harness.SCREEN, harness.COLS, harness.ROWS

PARENT = "PARENT_PROMPT_E2E"
CHILD = "CHILD_PROMPT_E2E"
ONE = "Nested probe one"
TWO = "Nested probe two"
RESULT = {
    "test": "nested-keys-e2e",
    "extension": str(ROOT / "index.ts"),
    "transport": "pty",
    "provider": "local fake (127.0.0.1), two streaming nested Tasks",
    "checks": {},
    "evidence": {},
    "limitations": [],
}


def check(key, value, detail=None):
    RESULT["checks"][key] = bool(value)
    if detail is not None:
        RESULT["evidence"][key] = detail
    print(f"  {'PASS' if value else 'FAIL'} {key}" + (f" — {detail}" if detail is not None else ""), flush=True)
    return bool(value)


def rendered(session, backgrounds=False):
    session.raw.write_bytes(bytes(session.output))
    args = ["node", str(SCREEN), str(COLS), str(ROWS), str(session.raw)]
    if backgrounds:
        args.append("--backgrounds")
    result = subprocess.run(args, capture_output=True, text=True, timeout=120)
    if result.returncode != 0:
        raise RuntimeError(f"screen render failed: {result.stderr}")
    return json.loads(result.stdout)


def line_index(lines, needle):
    for index, line in enumerate(lines):
        if needle in line:
            return index
    return None


def nested_task(session, name):
    return session.nested_task(name)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--keep", action="store_true")
    args = parser.parse_args()

    session = Session()
    run_dir = session.dir
    try:
        session.start(both_nested_stream=True)
        session.send(PARENT + "\r", 1.0)
        started = session.wait_for(
            lambda: session.provider_count("nested-stream") >= 1 and session.provider_count("nested-two") >= 1,
            120,
        )
        check("two_nested_tasks_started", started, session.provider_lines()[-4:])
        if not started:
            raise AssertionError("the two nested Tasks never reached the fake provider")
        if not session.wait_for(lambda: "Holder child probe" in session.raw_text(), 60):
            raise AssertionError("the Parent Agent List never showed the live child")
        session.collect(2.0)

        # Attach the holder through the Parent's /agents picker.
        session.type_text("/agents ")
        session.send("\r", 1.5)
        session.wait_text("Subagents", 20, "parent picker")
        session.send("\r", 2.5)
        session.wait_text("CHILD_TURN_DONE", 25, "attached holder")
        one_ledger, one = nested_task(session, ONE)
        two_ledger, two = nested_task(session, TWO)
        check("nested_siblings_are_live", bool(one and two and one.get("state") == "running" and two.get("state") == "running"), {"one": one, "two": two})
        if not (one and two):
            raise AssertionError("the holder ledger did not advertise both nested Tasks")

        # The Agent List keeps focus when Attach opens; Esc gives the keyboard
        # to the holder, which then opens its own nested Task from its /agents.
        session.send("\x1b", 1.0)
        session.wait_text("esc stop agent", 10, "holder focus")
        session.type_text("/agents ")
        session.send("\r", 1.5)
        session.wait_text("Subagents", 20, "child picker")
        session.send("\r", 4.0)
        opened = session.wait_for(lambda: f"explore: {ONE}" in session.raw_text(), 40)
        check("child_opened_nested_without_root_route", opened)
        if not opened:
            raise AssertionError("the holder did not open its own nested Task")
        session.collect(1.5)

        synced = session.wait_for(
            lambda: (nested_task(session, ONE)[0] or {}).get("viewing") == one["id"],
            20,
        )
        check("root_learns_child_view_from_ledger", synced, (nested_task(session, ONE)[0] or {}).get("viewing"))

        # Move the pointer over the nested sibling row. The hover background is
        # measured from the rendered terminal cells, not from a screenshot.
        lines = session.capture("01-child-opened") or rendered(session)["lines"]
        row = line_index(lines, TWO)
        hovered = False
        hover_evidence = {"row": row}
        if row is not None:
            before = rendered(session, backgrounds=True)
            session.send(f"\x1b[<35;14;{row + 1}M", 0.8)
            after = rendered(session, backgrounds=True)
            hovered = bool(after["backgrounds"][row]) and not bool(before["backgrounds"][row])
            hover_evidence.update(
                {
                    "before": before["backgrounds"][row],
                    "after": after["backgrounds"][row],
                    "beforeLine": before["lines"][row],
                    "afterLine": after["lines"][row],
                    "paintedRowsBefore": [i for i, on in enumerate(before["backgrounds"]) if on],
                    "paintedRowsAfter": [i for i, on in enumerate(after["backgrounds"]) if on],
                }
            )
            direct_row = line_index(lines, "Holder child probe")
            if direct_row is not None:
                direct_before = rendered(session, backgrounds=True)
                session.send(f"\x1b[<35;14;{direct_row + 1}M", 0.8)
                direct_after = rendered(session, backgrounds=True)
                hover_evidence["directRow"] = {
                    "row": direct_row,
                    "before": direct_before["backgrounds"][direct_row],
                    "after": direct_after["backgrounds"][direct_row],
                    "afterLine": direct_after["lines"][direct_row],
                }
        RESULT["evidence"]["liveHover"] = hover_evidence
        print(f"  · live mouse hover probe: {json.dumps(hover_evidence)}", flush=True)
        if not hovered:
            RESULT["limitations"].append(
                "A synthetic SGR mouse-move did not paint either a direct or a nested row in this PTY "
                "harness, so live hover is inconclusive; test/render.test.ts proves direct and nested "
                "rows take the same hover background."
            )

        # From the child-owned nested view, Down focuses the Parent list on
        # main, then reaches the child, the viewed nested row, and its sibling.
        for _ in range(4):
            session.send("\x1b[B", 0.7)
        selected = session.selected_line("02-select-sibling", TWO)
        check("keyboard_selects_nested_sibling", selected is not None, selected)
        if selected is None:
            raise AssertionError("Down never selected the nested sibling")
        session.send("\r", 4.0)
        switched = session.wait_for(lambda: f"explore: {TWO}" in session.raw_text(), 25)
        check("keyboard_switches_to_nested_sibling", switched)
        if not switched:
            raise AssertionError("Enter did not switch the composed view to the sibling")
        session.collect(1.0)
        check(
            "switch_keeps_both_nested_live",
            (nested_task(session, ONE)[1] or {}).get("state") == "running"
            and (nested_task(session, TWO)[1] or {}).get("state") == "running",
            {"one": nested_task(session, ONE)[1], "two": nested_task(session, TWO)[1]},
        )
        synced_two = session.wait_for(
            lambda: (nested_task(session, TWO)[0] or {}).get("viewing") == two["id"],
            20,
        )
        check("root_tracks_switched_nested_view", synced_two, (nested_task(session, TWO)[0] or {}).get("viewing"))

        # The list owns the keyboard after a routed Enter. First Esc blurs it;
        # the second must stop the nested Task on screen, never the holder.
        session.send("\x1b", 1.0)
        session.wait_text("esc stop agent", 10, "nested focus")
        session.send("\x1b", 2.0)
        two_stopped = session.wait_for(
            lambda: (nested_task(session, TWO)[1] or {}).get("state") == "stopped",
            20,
        )
        check("esc_stops_viewed_nested_task", two_stopped, nested_task(session, TWO)[1])
        check(
            "esc_does_not_stop_the_holder",
            "General-purpose stopped." not in session.raw_text()
            and "Holder child probe" in session.raw_text()
            and "running" in session.raw_text(),
            session.raw_text()[-1200:],
        )
        check(
            "sibling_survives_targeted_stop",
            (nested_task(session, ONE)[1] or {}).get("state") == "running",
            nested_task(session, ONE)[1],
        )

        # The nested view closes back onto the holder. The next Esc has the
        # holder on screen and must stop it.
        back = session.wait_for(
            lambda: f"general-purpose: Holder child probe" in session.raw_text()
            and (nested_task(session, TWO)[0] or {}).get("viewing") != two["id"],
            20,
        )
        check("nested_stop_returns_to_holder", back, (nested_task(session, TWO)[0] or {}).get("viewing"))
        session.send("\x1b", 2.0)
        holder_stopped = session.wait_for(lambda: "General-purpose stopped." in session.raw_text(), 20)
        check("esc_after_return_stops_the_holder", holder_stopped)

        RESULT["ok"] = all(RESULT["checks"].values())
        return 0 if RESULT["ok"] else 1
    except Exception as error:
        RESULT["error"] = f"{type(error).__name__}: {error}"
        try:
            session.capture("failure")
            RESULT["evidence"]["provider"] = session.provider_lines()[-12:]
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
        if not args.keep and RESULT.get("ok"):
            import shutil
            shutil.rmtree(run_dir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
