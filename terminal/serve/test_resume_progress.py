"""Per-slot prompt_read isolation and immediate RESUME progress updates in batched serving.

    python -m unittest serve.test_resume_progress
"""
from __future__ import annotations

import collections
import json
import queue
import threading
import time
import unittest
import urllib.request
from pathlib import Path
from types import SimpleNamespace

from serve import frontend
from serve.frontend import ChatTemplate, Event
from serve.server import ByteTokenizer, MockEngine, Service, StrataEngine, openai_chunks, prompt_progress, serve

ROOT = Path(__file__).resolve().parents[1]


def _make_batched_engine(slots: int = 2) -> StrataEngine:
    """Minimal StrataEngine instance wired for generate_batched() without spawning a subprocess."""
    e = StrataEngine.__new__(StrataEngine)
    e.batch = slots
    e.slot_groups = 1
    e.slot_order = list(range(slots))
    e.slot_group = [0] * slots
    e.slot_busy = [False] * slots
    e.slot_claims = set()
    e.slot_releasing = set()
    e._orphan_seen = {}
    e.slot_gs = 0
    e.slot_held = [[] for _ in range(slots)]
    e.slot_prompt = [[] for _ in range(slots)]
    e.slot_used = [0.0] * slots
    e.slot_live = [None] * slots
    e.slot_q = [queue.Queue() for _ in range(slots)]
    e.slot_cv = threading.Condition()
    e.ctl = threading.Lock()
    e.ctl_epoch = 0
    e.waiting = 0
    e.admitting = 0
    e.par_counters = {"queued": 0, "queue_wait_s": 0.0}
    e.wait_lens = []
    e.arrivals = collections.deque(maxlen=64)
    e.lines = queue.Queue()
    e.gen = 1
    e.last = {}
    e._last_done = None
    e._ctl_mode = None
    e._ctl_result = None
    e._ctl_erred = False
    e._yielded = None
    e.progress = None
    e.progress_ms = 0
    e.prefill_tok_s_mean = None
    e.reused = 0
    e.info = {}
    e.can_stop = False
    e.closing = False
    e.sent: list[str] = []
    e.sent_ev = threading.Event()
    e.alive = lambda: True
    e.drafter_in_slot_zero = lambda: False
    e.inkling_keep_chats = lambda: False
    e.pen_from_key = lambda orig, cur: ""
    e._turn_in_slot = lambda prompt: False
    e._may_go_solo = lambda left, solo_again, embeddings: False

    def _send(line: str):
        e.sent.append(line)
        e.sent_ev.set()

    e._send = _send
    e._send_for = lambda born, line: _send(line) if born == e.gen else None
    return e


def _wait_until(pred, timeout: float = 5.0) -> bool:
    deadline = threading.Event()
    import time
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        deadline.wait(0.005)
    return pred()


class ResumeProgressDisplay(unittest.TestCase):
    def test_control_resume_invokes_on_progress_immediately_before_pp(self):
        e = _make_batched_engine(2)
        e._ctl_mode = "batch"
        seen: list[tuple[int, int | None]] = []
        resume_seen = threading.Event()

        def on_progress(done: int, total: int | None):
            seen.append((done, total))
            if total is None and done == 24576:
                resume_seen.set()

        out: list[int] = []
        done_ev = threading.Event()

        def run():
            for _ in e._control(threading.Event(), out.append, on_progress=on_progress):
                pass
            done_ev.set()

        t = threading.Thread(target=run, daemon=True)
        t.start()
        e.lines.put("RESUME 24576")
        self.assertTrue(resume_seen.wait(2.0), "on_progress was not called on RESUME before PP")
        self.assertEqual(e.reused, 24576)
        self.assertEqual(seen, [(24576, None)])

        e.lines.put("PP 28672 30000 1200 3413.0")
        e.lines.put("YIELDED 0 29000")
        e.lines.put("DONE 0 30000 1200.0 0.0 stop 0 0 24576")
        e.lines.put("BADM 0 0")
        self.assertTrue(done_ev.wait(2.0))
        t.join(2.0)
        self.assertEqual(seen, [(24576, None), (28672, 30000), (29000, None)])
        self.assertEqual(e.progress, (28672, 30000))

    def test_bgen_resume_updates_slot_prompt_read_before_first_pp(self):
        e = _make_batched_engine(2)
        e.slot_busy[1] = True  # force batch admission into slot 0 instead of solo
        prompt = list(range(1, 30001))
        tokens: list[int] = []
        finished = threading.Event()

        def worker():
            for x in e.generate_batched(prompt, 4, {}, threading.Event()):
                if x is not None:
                    tokens.append(x)
            finished.set()

        t = threading.Thread(target=worker, daemon=True)
        t.start()
        self.assertTrue(_wait_until(lambda: any(s.startswith("BGEN 0 ") for s in e.sent)))

        e.lines.put("RESUME 20480")
        self.assertTrue(_wait_until(lambda: e.slot_live[0] is not None and e.slot_live[0]["prompt_read"] == 20480),
                        "RESUME must update slot prompt_read before the first PP chunk finishes")
        view = e.slots_view()
        self.assertEqual(set(view[0].keys()),
                         {"slot", "state", "prompt_tokens", "prompt_read", "generated", "elapsed_s", "tok_s"})
        self.assertEqual(view[0]["state"], "reading")
        self.assertEqual(view[0]["prompt_tokens"], 30000)
        self.assertEqual(view[0]["prompt_read"], 20480)
        self.assertEqual(e.progress, (20480, 30000))
        self.assertEqual(e.reused, 20480)

        e.lines.put("PP 24576 30000 900 4551.0")
        self.assertTrue(_wait_until(lambda: e.slot_live[0]["prompt_read"] == 24576))
        self.assertEqual(e.slots_view()[0]["prompt_read"], 24576)
        self.assertEqual(e.progress, (24576, 30000))

        e.lines.put("T 42")
        e.lines.put("DONE 1 30000 1000.0 10.0 stop 0 0 20480")
        e.lines.put("BADM 0 0")
        self.assertTrue(finished.wait(2.0))
        t.join(2.0)
        self.assertEqual(tokens, [42])

    def test_concurrent_generate_batched_entry_does_not_clobber_active_progress(self):
        e = _make_batched_engine(2)
        e.slot_busy[1] = True  # request A enters BGEN on slot 0
        prompt_a = list(range(1, 30001))
        prompt_b = list(range(1, 501))
        done_a, done_b = threading.Event(), threading.Event()

        def run_a():
            list(e.generate_batched(prompt_a, 4, {}, threading.Event()))
            done_a.set()

        def run_b():
            list(e.generate_batched(prompt_b, 4, {}, threading.Event()))
            done_b.set()

        ta = threading.Thread(target=run_a, daemon=True)
        ta.start()
        self.assertTrue(_wait_until(lambda: any(s.startswith("BGEN 0 ") for s in e.sent)))

        e.lines.put("RESUME 16384")
        e.lines.put("PP 20480 30000 1000 4096.0")
        self.assertTrue(_wait_until(lambda: e.slot_live[0] is not None and e.slot_live[0]["prompt_read"] == 20480))

        # Request B enters generate_batched() while Request A is still reading on ctl.
        e.slot_busy[1] = False
        tb = threading.Thread(target=run_b, daemon=True)
        tb.start()
        self.assertTrue(_wait_until(lambda: e.waiting >= 1))

        # Request A's progress and reused count must remain intact while B waits for ctl.
        self.assertEqual(e.progress, (20480, 30000))
        self.assertEqual(e.reused, 16384)
        self.assertEqual(e.slots_view()[0]["prompt_read"], 20480)

        # Finish Request A's admission so it moves to decoding and releases ctl to Request B.
        e.lines.put("T 7")
        e.lines.put("DONE 1 30000 1200.0 10.0 length 0 0 16384")
        e.lines.put("BADM 0 1")
        self.assertTrue(_wait_until(lambda: any(s.startswith("BGEN 1 ") for s in e.sent)))

        # Request B must start fresh (0, None) rather than inheriting Request A's 20480.
        self.assertEqual(e.slots_view()[1]["state"], "reading")
        self.assertEqual(e.slots_view()[1]["prompt_read"], 0)
        self.assertIsNone(e.progress)
        self.assertEqual(e.reused, 0)

        # Finish Request B and Request A cleanly.
        e.lines.put("RESUME 100")
        self.assertTrue(_wait_until(lambda: e.slots_view()[1]["prompt_read"] == 100))
        e.lines.put("T 8")
        e.lines.put("DONE 1 500 50.0 5.0 stop 0 0 100")
        e.lines.put("BADM 1 0")
        e.slot_q[0].put("BDONE 0 1 stop 10.0")
        self.assertTrue(done_a.wait(2.0))
        self.assertTrue(done_b.wait(2.0))
        ta.join(2.0)
        tb.join(2.0)

    def test_yielded_slot_preserves_prompt_read_across_shorter_request_and_reentry(self):
        e = _make_batched_engine(2)
        e.slot_busy[1] = True  # force A into BGEN on slot 0 first
        prompt_a = list(range(1, 30001))
        prompt_b = list(range(1, 201))
        done_a, done_b = threading.Event(), threading.Event()

        ta = threading.Thread(target=lambda: (list(e.generate_batched(prompt_a, 4, {}, threading.Event())), done_a.set()),
                              daemon=True)
        ta.start()
        self.assertTrue(_wait_until(lambda: any(s.startswith("BGEN 0 ") for s in e.sent)))

        e.lines.put("RESUME 12000")
        e.lines.put("PP 24576 30000 900 4500.0")
        self.assertTrue(_wait_until(lambda: e.slots_view()[0]["prompt_read"] == 24576))

        # Free slot 1 and submit short Request B so Request A triggers BYIELD 0 on the next PP.
        e.slot_busy[1] = False
        tb = threading.Thread(target=lambda: (list(e.generate_batched(prompt_b, 4, {}, threading.Event())), done_b.set()),
                              daemon=True)
        tb.start()
        self.assertTrue(_wait_until(lambda: e.waiting >= 1))
        e.lines.put("PP 25524 30000 1000 4500.0")
        self.assertTrue(_wait_until(lambda: "BYIELD 0" in e.sent))

        # Engine honors BYIELD 0 at 25524 tokens; A releases ctl and B acquires ctl for slot 1.
        e.lines.put("YIELDED 0 25524")
        e.lines.put("DONE 0 30000 1000.0 0.0 cancel 0 0 12000")
        e.lines.put("BADM 0 0")
        self.assertTrue(_wait_until(lambda: any(s.startswith("BGEN 1 ") for s in e.sent)))

        # While B reads in slot 1, yielded slot 0 keeps 25524 and slot 1 tracks only its own progress.
        e.lines.put("PP 100 200 10 1000.0")
        self.assertTrue(_wait_until(lambda: e.slots_view()[1]["prompt_read"] == 100))
        view = e.slots_view()
        self.assertEqual(view[0]["state"], "reading")
        self.assertEqual(view[0]["prompt_read"], 25524)
        self.assertEqual(view[1]["state"], "reading")
        self.assertEqual(view[1]["prompt_read"], 100)

        # Finish B -> A re-acquires ctl and sends its second BGEN 0.
        e.lines.put("T 9")
        e.lines.put("DONE 1 200 20.0 5.0 stop 0 0 0")
        e.lines.put("BADM 1 0")
        self.assertTrue(done_b.wait(2.0))
        self.assertTrue(_wait_until(lambda: sum(s.startswith("BGEN 0 ") for s in e.sent) == 2))

        # Before the second BGEN 0 receives RESUME or PP, slot 0 must keep 25524 (never reset to 0)
        # and must not inherit B's progress.
        self.assertEqual(e.slots_view()[0]["prompt_read"], 25524)
        self.assertIsNone(e.progress)

        e.lines.put("RESUME 25524")
        e.lines.put("PP 29620 30000 1100 3723.0")
        self.assertTrue(_wait_until(lambda: e.slots_view()[0]["prompt_read"] == 29620))
        e.lines.put("T 10")
        e.lines.put("DONE 1 30000 1200.0 10.0 stop 0 0 25524")
        e.lines.put("BADM 0 0")
        self.assertTrue(done_a.wait(2.0))
        ta.join(2.0)
        tb.join(2.0)

    def test_solo_resume_and_yield_populate_progress_and_slot_live(self):
        e = _make_batched_engine(2)
        prompt_a = list(range(1, 30001))
        prompt_b = list(range(1, 201))
        done_a, done_b = threading.Event(), threading.Event()

        ta = threading.Thread(target=lambda: (list(e.generate_batched(prompt_a, 4, {}, threading.Event())), done_a.set()),
                              daemon=True)
        ta.start()
        self.assertTrue(_wait_until(lambda: any(s.startswith("GEN ") for s in e.sent)))

        e.lines.put("RESUME 18000")
        self.assertTrue(_wait_until(lambda: e.progress == (18000, 30000)),
                        "solo GEN RESUME must update engine.progress before first PP")

        # Short Request B arrives; solo Request A yields into slot 0 at 22000 tokens.
        tb = threading.Thread(target=lambda: (list(e.generate_batched(prompt_b, 4, {}, threading.Event())), done_b.set()),
                              daemon=True)
        tb.start()
        self.assertTrue(_wait_until(lambda: e.waiting >= 1))
        e.lines.put("PP 22000 30000 800 5000.0")
        self.assertTrue(_wait_until(lambda: any(s.startswith("BYIELD ") for s in e.sent)))
        yielded_slot = int([s for s in e.sent if s.startswith("BYIELD ")][0].split()[1])
        other_slot = 1 - yielded_slot

        e.lines.put(f"YIELDED {yielded_slot} 22000")
        e.lines.put("DONE 0 30000 800.0 0.0 cancel 0 0 18000")
        self.assertTrue(_wait_until(lambda: any(s.startswith(f"BGEN {other_slot} ") for s in e.sent)))

        # Yielded slot reports reading 22000 while B runs in the other slot.
        view = e.slots_view()
        self.assertEqual(view[yielded_slot]["state"], "reading")
        self.assertEqual(view[yielded_slot]["prompt_read"], 22000)

        # Finish B -> A re-enters BGEN on yielded_slot with prompt_read starting at 22000.
        e.lines.put("T 11")
        e.lines.put("DONE 1 200 10.0 5.0 stop 0 0 0")
        e.lines.put(f"BADM {other_slot} 0")
        self.assertTrue(done_b.wait(2.0))
        self.assertTrue(_wait_until(lambda: any(s.startswith(f"BGEN {yielded_slot} ") for s in e.sent)))
        self.assertEqual(e.slots_view()[yielded_slot]["prompt_read"], 22000)

        e.lines.put("T 12")
        e.lines.put("DONE 1 30000 1000.0 10.0 stop 0 0 22000")
        e.lines.put(f"BADM {yielded_slot} 0")
        self.assertTrue(done_a.wait(2.0))
        ta.join(2.0)
        tb.join(2.0)


class RequestProgress(unittest.TestCase):
    """`return_progress` with slots: each request reports its own prompt read, on its own stream."""

    def start(self, e, prompt, req):
        svc = SimpleNamespace(engine=e, model_for=lambda req: "m")
        cancel, chunks, done = threading.Event(), [], threading.Event()

        def events():
            text = 0
            for x in e.generate_batched(prompt, 4, {}, cancel):
                if x is None:
                    yield "ping", None
                else:
                    text += 1
                    yield "event", Event("content", str(x))
            yield "done", {"finish": "stop", "completion_tokens": text, "prompt_tokens": len(prompt)}

        def work():
            for c in openai_chunks(svc, req, prompt, False, None, 4, cancel, run=events()):
                chunks.append(c)
            done.set()

        threading.Thread(target=work, daemon=True).start()
        return chunks, done, cancel, svc

    @staticmethod
    def progress(chunks):
        return [c["prompt_progress"] for c in list(chunks) if c is not None and "prompt_progress" in c]

    def steps(self, chunks):
        return [(p["total"], p["cache"], p["processed"]) for p in self.progress(chunks)]

    def sent(self, e, start, n=1):
        self.assertTrue(_wait_until(lambda: sum(s.startswith(start) for s in e.sent) == n), (start, e.sent))

    def test_a_slot_reports_its_own_read_and_only_when_asked(self):
        for req in ({"return_progress": True}, {}):
            with self.subTest(req=req):
                e = _make_batched_engine(2)
                e.slot_busy[1] = True
                chunks, done, cancel, svc = self.start(e, list(range(1, 30001)), req)
                self.sent(e, "BGEN 0 ")
                e.lines.put("RESUME 16384")
                e.lines.put("PP 20480 30000 1000 4096.0")
                e.lines.put("PP 28672 30000 2000 4096.0")
                e.lines.put("PP 29990 30000 2300 4096.0")      # says the prompt is read: dropped, as with one slot
                e.lines.put("T 7")
                e.lines.put("DONE 1 30000 2300.0 10.0 stop 0 0 16384")
                e.lines.put("BADM 0 0")
                self.assertTrue(done.wait(5.0))
                self.assertEqual(self.steps(chunks), [(30000, 16384, 20480), (30000, 16384, 28672)] if req else [])
                self.assertEqual(sum(c is None for c in chunks), 1 if req else 3)
                times = [p["time_ms"] for p in self.progress(chunks)]
                self.assertEqual(times, sorted(times))
                self.assertIsNone(prompt_progress(svc, cancel), "nothing once the answer began")

    def test_the_solo_path_of_a_batched_engine(self):
        e = _make_batched_engine(2)
        chunks, done, _, _ = self.start(e, list(range(1, 30001)), {"return_progress": True})
        self.sent(e, "GEN ")
        e.lines.put("PP 8192 30000 1000 8192.0")              # no RESUME: nothing was reused
        e.lines.put("T 7")
        e.lines.put("DONE 1 30000 2300.0 10.0 stop 0 0 0")
        self.assertTrue(done.wait(5.0))
        self.assertEqual(self.steps(chunks), [(30000, 0, 8192)])

    def test_a_queued_request_says_nothing_and_a_read_that_gave_way_keeps_its_numbers(self):
        e = _make_batched_engine(2)
        e.slot_busy[1] = True
        a, a_done, a_cancel, svc = self.start(e, list(range(1, 30001)), {"return_progress": True})
        self.sent(e, "BGEN 0 ")
        e.lines.put("PP 20480 30000 1000 4096.0")             # the first leg reused nothing
        self.assertTrue(_wait_until(lambda: len(self.steps(a)) == 1))
        e.slot_busy[1] = False
        b, b_done, b_cancel, _ = self.start(e, list(range(1, 201)), {"return_progress": True})
        self.assertTrue(_wait_until(lambda: e.waiting >= 1))
        self.assertIsNone(prompt_progress(svc, b_cancel), "A's read is not B's")
        time.sleep(0.2)                                       # B's queue time is not part of its read
        e.lines.put("PP 24576 30000 1200 4096.0")
        self.sent(e, "BYIELD 0")
        e.lines.put("YIELDED 0 24576")
        e.lines.put("DONE 0 30000 1200.0 0.0 cancel 0 0 0")
        e.lines.put("BADM 0 0")
        self.sent(e, "BGEN 1 ")
        e.lines.put("RESUME 20")
        e.lines.put("PP 100 200 10 1000.0")
        self.assertTrue(_wait_until(lambda: len(self.steps(b)) == 1))
        self.assertEqual(prompt_progress(svc, a_cancel)["processed"], 24576)
        e.lines.put("T 9")
        e.lines.put("DONE 1 200 20.0 5.0 stop 0 0 20")
        e.lines.put("BADM 1 0")
        self.assertTrue(b_done.wait(5.0))
        self.sent(e, "BGEN 0 ", 2)
        e.lines.put("RESUME 24576")                           # its own work of the first leg, not a kept prefix
        e.lines.put("PP 28672 30000 300 4096.0")
        e.lines.put("T 10")
        e.lines.put("DONE 1 30000 400.0 10.0 stop 0 0 24576")
        e.lines.put("BADM 0 0")
        self.assertTrue(a_done.wait(5.0))
        self.assertEqual(self.steps(b), [(200, 20, 100)])
        self.assertLess(self.progress(b)[0]["time_ms"], 200)
        self.assertEqual(self.steps(a), [(30000, 0, 20480), (30000, 0, 24576), (30000, 0, 28672)])
        self.assertGreaterEqual(self.progress(a)[-1]["time_ms"], 200, "from the start of its read, over both legs")


class CanDisableThinking(unittest.TestCase):
    """GET /v1/models `reasoning.can_disable`, over HTTP: does `reasoning_effort: "none"` really turn thinking off?"""

    def ask(self, family, source=None):
        tok = ByteTokenizer()
        svc = Service(MockEngine(tok, "x"), tok, ChatTemplate(ROOT / "serve/chat_template.jinja"))
        svc.aliases = ["other"]
        if source is not None:
            svc.template.source = source
        httpd = serve(svc, port=0)
        try:
            svc.set_family(family)
            base = f"http://127.0.0.1:{httpd.server_address[1]}"
            with urllib.request.urlopen(base + "/v1/models", timeout=10) as r:
                rows = json.loads(r.read())["data"]
            with urllib.request.urlopen(base + "/v1/models/other", timeout=10) as r:
                alias = json.loads(r.read())
            with urllib.request.urlopen(base + "/metrics", timeout=10) as r:
                engine = json.loads(r.read())["engine"]
        finally:
            frontend.use_family(None)
            httpd.shutdown()
            httpd.server_close()
        self.assertEqual([r["id"] for r in rows], [svc.model, "other"])
        self.assertEqual(rows[0].get("reasoning"), rows[1].get("reasoning"))
        self.assertEqual(rows[0].get("reasoning"), engine.get("reasoning"), "the app reads it from /metrics")
        for row in (rows[1], alias, engine):
            self.assertEqual(rows[0].get("reasoning_options"), row.get("reasoning_options"))
        return rows[0].get("reasoning"), rows[0].get("reasoning_options")

    def test_families(self):
        self.assertEqual(self.ask(None), ({"can_disable": True}, [
            {"type": "effort", "values": ["none", "low", "medium", "high"]},
        ]))
        self.assertEqual(self.ask("qwen4"), ({"can_disable": True}, [
            {"type": "effort", "values": ["none", "low", "high", "xhigh"]},
        ]))
        self.assertEqual(self.ask("muse"), ({"can_disable": False}, [
            {"type": "effort", "values": ["low", "medium", "high", "xhigh"]},
        ]))
        self.assertEqual(self.ask("ling32"), ({"can_disable": True}, [{"type": "toggle"}]))

    def test_a_template_without_the_switch_is_not_known(self):
        self.assertEqual(self.ask(None, source="{{ messages }}"), (None, None))
        self.assertEqual(self.ask(None, source="{{ enable_thinking }}"), ({"can_disable": True}, None))


if __name__ == "__main__":
    unittest.main()
