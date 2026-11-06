#!/usr/bin/env python
"""Offline tests for run_baseline.py: no network, no real key.

  python baseline/test_run_baseline.py

The real pydantic-ai Gemini client runs against a mock HTTP transport that answers like the Gemini API (success,
503 overload, 429 per-minute / per-day, invalid key, withdrawn model, rejected request), so pydantic-ai's own error
mapping is part of what is tested. A fake key lives in a temp .env; test runs go to baseline/runs/_selftest*.
"""
import json, os, shutil, sys, tempfile
from pathlib import Path

import httpx2

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run_baseline as RB
from pydantic_ai.models.google import GoogleModel
from pydantic_ai.providers.google import GoogleProvider

FAKE = "AIzaFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123"
RUN = "_selftest"
GOOD = ("title\n1.0\n6.0 0 0\n0 6.0 0\n0 0 6.0\nPb I\n1 4\nDirect\n0 0 0\n0.5 0 0\n0 0.5 0\n0 0 0.5\n0.5 0.5 0\n")
failures = []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        failures.append(msg)


# ------------------------------------------------------------------ Gemini-shaped responses
def ok(text=GOOD, finish="STOP", version="gemini-3.8-flash-001"):
    return 200, {"candidates": [{"content": {"role": "model", "parts": [
        {"text": "thinking about Pb-I octahedra", "thought": True}, {"text": text}]}, "finishReason": finish}],
        "usageMetadata": {"promptTokenCount": 120, "candidatesTokenCount": 900, "thoughtsTokenCount": 3000},
        "modelVersion": version, "responseId": "resp-1"}


def err(code, status, message, details=None):
    e = {"code": code, "message": message, "status": status}
    if details:
        e["details"] = details
    return code, {"error": e}


OVERLOAD = err(503, "UNAVAILABLE", "This model is currently experiencing high demand. Spikes in demand are usually "
                                   "temporary. Please try again later.")
PER_MINUTE = err(429, "RESOURCE_EXHAUSTED", "Quota exceeded for metric: generate_content_free_tier_requests, limit: 10",
                 [{"@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": [
                     {"quotaId": "GenerateRequestsPerMinutePerProjectPerModel-FreeTier"}]}])
PER_DAY = err(429, "RESOURCE_EXHAUSTED", "Quota exceeded for metric: generate_content_free_tier_requests, limit: 250",
              [{"@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": [
                  {"quotaId": "GenerateRequestsPerDayPerProjectPerModel-FreeTier"}]}])
NO_FREE_TIER = err(429, "RESOURCE_EXHAUSTED", "Quota exceeded for metric: generate_content_free_tier_requests, "
                                              "limit: 0, model: gemini-x")
BAD_KEY = err(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.",
              [{"@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "API_KEY_INVALID"}])
WITHDRAWN = err(404, "NOT_FOUND", "This model models/gemini-2.5-flash is no longer available to new users.")
REJECTED = err(400, "INVALID_ARGUMENT", "Request contains an invalid argument.")
CONNECT = ("connect", None)


class Mock:
    """Answers each request with the next scripted response (the last one repeats) and records the request bodies."""

    def __init__(self, *script):
        self.script, self.bodies = list(script), []

    def handler(self, request):
        self.bodies.append(json.loads(request.content))
        code, body = self.script.pop(0) if len(self.script) > 1 else self.script[0]
        if code == "connect":                          # network down: no connection to Google
            raise httpx2.ConnectTimeout("ConnectTimeout", request=request)
        if code == 200 and FAKE in json.dumps(body):
            raise AssertionError("key leaked into a response")
        return httpx2.Response(code, json=body)

    def install(self):
        def make_model(name, keys):
            client = httpx2.AsyncClient(transport=httpx2.MockTransport(self.handler))
            return GoogleModel(name.split(":", 1)[1], provider=GoogleProvider(api_key=keys["GOOGLE_API_KEY"],
                                                                                http_client=client))
        RB.make_model = make_model
        return self


def cli(*argv, run=RUN, fresh=True):
    if fresh:
        shutil.rmtree(HERE / "runs" / run, ignore_errors=True)
    sys.argv = ["run_baseline.py", *argv[:1], "--run", run, *argv[1:]]
    try:
        RB.main()
        return 0
    except SystemExit as e:
        return e.code


def rundir(run=RUN):
    return HERE / "runs" / run


def manifest(run=RUN):
    return RB.read_jsonl(rundir(run) / "manifest.jsonl")


def requests(run=RUN):
    return RB.read_jsonl(rundir(run) / "requests.jsonl")


def no_key_anywhere(run=RUN):
    return all(FAKE not in p.read_text(errors="ignore") for p in rundir(run).rglob("*") if p.is_file())


G = ["--models", "google:gemini-3.8-flash"]


def main():
    tmp = Path(tempfile.mkdtemp())
    (tmp / ".env").write_text(f"GOOGLE_API_KEY={FAKE}\n")
    RB.ENV_FILE = tmp / ".env"
    RB.RETRY_WAITS = (0, 0, 0)
    keys = RB.load_keys()
    real_make_model = RB.make_model
    try:
        # ---------------- redaction and classification (real pydantic-ai mapping of Gemini responses)
        check(FAKE not in RB.redact(f"url?key={FAKE}", keys), "known key value redacted")
        check("AIza" not in RB.redact("AIzaSyABCDEFGHIJKLMNOPQRSTUVWXYZ012345", {}), "Google-shaped key redacted")
        for resp, want, label in ((OVERLOAD, "transient", "503 high demand"), (PER_MINUTE, "transient", "429 per minute"),
                                  (PER_DAY, "daily", "429 per day"), (NO_FREE_TIER, "halt", "429 limit 0"),
                                  (BAD_KEY, "halt", "invalid key"), (WITHDRAWN, "halt", "404 withdrawn model"),
                                  (REJECTED, "fail", "400 rejected request")):
            Mock(resp).install()
            cli("generate", *G, "--limit", "1", "--max-requests", "1")
            m = manifest()
            check(len(m) == 1 and m[0].get("error_kind") == want,
                  f"{label} -> {want} (got {m[0].get('error_kind') if m else None}: {m[0]['error'][:60] if m else ''})")

        # ---------------- paid models, request payload, seed, recorded metadata
        code = cli("generate", "--models", "claude-sonnet-5-5", "--limit", "1")
        check(isinstance(code, str) and "allow-paid" in code, "paid model refused without --allow-paid")
        mk = Mock(ok()).install()
        cli("generate", *G, "--limit", "2", "--n", "2")
        b = mk.bodies
        inputs = RB.load_inputs("validation")
        check(len(b) == 4, f"one request per attempt: {len(b)} for 4 attempts")
        check(b[0]["contents"][0]["parts"][0]["text"] == inputs[0]["prompt"], "prompt sent verbatim")
        check("systemInstruction" not in b[0] and "tools" not in b[0], "no system instruction, no tools")
        gc = b[0]["generationConfig"]
        check(gc.get("maxOutputTokens") == 65536 and gc.get("thinkingConfig", {}).get("thinking_level") == "HIGH",
              "65536 max tokens, thinking HIGH")
        check("temperature" not in gc, "temperature not set (provider default)")
        seeds = [x["generationConfig"].get("seed") for x in b]
        want = [RB.attempt_seed(inputs[i]["input_group"], k) for i in range(2) for k in range(2)]
        check(seeds == want and len(set(seeds)) == 4, f"seed per attempt, all different: {seeds}")
        m = manifest()
        check(all(r["status"] == "ok" and r["model_version"] == "gemini-3.8-flash-001" and r["finish_reason"] == "stop"
                  and r["output_tokens"] and r["seed"] in want and r["answered_at"] for r in m),
              "status, model version, finish reason, tokens, seed, timestamp recorded")
        check((rundir() / m[0]["file"]).read_text() == GOOD, "answer saved verbatim, thinking text not mixed in")
        Mock(ok()).install()
        cli("generate", *G, "--limit", "1", fresh=False)
        check(len(manifest()) == 4, "finished attempts are not sent again")
        code = cli("generate", *G, "--limit", "2", "--n", "3", fresh=False)
        check(isinstance(code, str) and "different" in code, "different settings in the same run refused")

        Mock(ok(finish="MAX_TOKENS")).install()
        cli("generate", *G, "--limit", "1")
        check(manifest()[0]["status"] == "truncated", "MAX_TOKENS -> truncated")

        # ---------------- request limits
        mk = Mock(OVERLOAD).install()
        cli("generate", *G, "--limit", "3", "--max-requests", "5")
        m = manifest()
        check(len(mk.bodies) == 5, f"--max-requests 5: {len(mk.bodies)} sent")
        check(len(m) == 2 and all(r["status"] == "api_error" for r in m), "failures at the cap logged, rest left to do")
        mk = Mock(OVERLOAD).install()
        cli("generate", *G, "--limit", "3")
        check(len(mk.bodies) == 3, f"default cap: {len(mk.bodies)} requests for 3 attempts")
        mk = Mock(OVERLOAD).install()
        cli("generate", *G, "--limit", "3", "--stop-on-overload")
        check(len(mk.bodies) == 1 and len(manifest()) == 1, "--stop-on-overload: 1 request, then stop")
        mk = Mock(ok()).install()
        cli("generate", *G, "--limit", "5", "--daily-max", "2")
        cli("generate", *G, "--limit", "5", "--daily-max", "2", fresh=False)
        check(len(mk.bodies) == 2 and len(requests()) == 2, "daily max holds across invocations")
        mk = Mock(ok()).install()
        cli("generate", *G, "--limit", "5", "--total-max", "3")
        cli("generate", *G, "--limit", "5", "--total-max", "3", fresh=False)
        check(len(mk.bodies) == 3, "total max holds across invocations")
        mk = Mock(ok()).install()
        shutil.rmtree(rundir(), ignore_errors=True)
        rundir().mkdir(parents=True)
        (rundir() / "STOP").write_text("")
        cli("generate", *G, "--limit", "3", fresh=False)
        check(len(mk.bodies) == 0, "STOP file: nothing sent")
        mk = Mock(PER_DAY).install()
        cli("generate", *G, "--limit", "3", "--max-requests", "50")
        check(len(mk.bodies) == 1, "daily quota from Google: stops after 1 request")
        for resp, label in ((BAD_KEY, "invalid key"), (WITHDRAWN, "withdrawn model"), (NO_FREE_TIER, "no free tier")):
            mk = Mock(resp).install()
            cli("generate", *G, "--limit", "3")
            cli("generate", *G, "--limit", "3", "--retry-errors", fresh=False)
            check(len(mk.bodies) == 1 and (rundir() / "HALTED").exists(), f"{label}: halts for good after 1 request")
        mk = Mock(REJECTED).install()
        for i in range(5):
            cli("generate", *G, "--limit", "1", "--retry-errors", fresh=(i == 0))
        check(len(mk.bodies) == RB.MAX_FAILS, f"rejected request given up after {RB.MAX_FAILS} tries ({len(mk.bodies)} sent)")

        # ---------------- network down (e.g. the computer just woke up)
        Mock(CONNECT).install()
        cli("generate", *G, "--limit", "1", "--max-requests", "1")
        m = manifest()
        check(len(m) == 1 and m[0].get("error_kind") == "transient" and m[0]["error"].startswith("ModelTimeoutError"),
              f"connect timeout -> transient (got {m[0].get('error_kind') if m else None}: {m[0]['error'][:40] if m else ''})")
        mk = Mock(CONNECT).install()
        cli("generate", *G, "--limit", "5", "--stop-on-overload")
        check(len(mk.bodies) == 1 and len(manifest()) == 1,
              f"network down with --stop-on-overload: pauses after 1 request ({len(mk.bodies)} sent)")
        # legacy records: connection errors logged as 'fail' by the old classifier do not count toward giving up
        shutil.rmtree(rundir(), ignore_errors=True)
        rundir().mkdir(parents=True)
        legacy = dict(model="google:gemini-3.8-flash", split="validation", input_group=RB.load_inputs("validation")[0]["input_group"],
                      sample=0, status="api_error", error_kind="fail", error="ModelTimeoutError: ConnectTimeout")
        (rundir() / "manifest.jsonl").write_text("".join(json.dumps(legacy) + "\n" for _ in range(RB.MAX_FAILS)))
        mk = Mock(ok()).install()
        cli("generate", *G, "--limit", "1", "--retry-errors", fresh=False)
        check(len(mk.bodies) == 1 and manifest()[-1]["status"] == "ok",
              "old connection-error 'fail' records do not make an attempt given up")

        # ---------------- probe loop
        a_args = ["--interval", "0", "--daily-max", "40", "--total-max", "150"]
        mk = Mock(OVERLOAD, ok(), ok(), ok()).install()
        cli("probe", *G, "--limit", "3", *a_args)
        st = json.loads((rundir() / "state.json").read_text())
        rows = RB.read_jsonl(rundir() / "rows.jsonl")
        check(len(mk.bodies) == 4, f"probe: overload, next tick 3 answers ({len(mk.bodies)} requests)")
        check(st["status"] == "finished" and len(rows) == 3 and (rundir() / "report.md").exists(),
              "probe: finishes, scores and reports when every attempt has an answer")
        # daily quota: the probe sleeps until the reset instead of ticking every --interval
        import datetime as dt, time as _t
        r = RB.next_quota_reset()
        lr = r.astimezone(RB.QUOTA_TZ)
        check(0 < (r - RB.now_utc()).total_seconds() <= 86400 + 300 and (lr.hour, lr.minute) == (0, 2),
              f"next daily reset is the coming 00:02 US Pacific ({lr:%Y-%m-%d %H:%M %Z})")
        real_reset, calls = RB.next_quota_reset, []
        def fake_reset():
            calls.append(1)
            return RB.now_utc() + dt.timedelta(seconds=1)
        RB.next_quota_reset = fake_reset
        try:
            mk = Mock(PER_DAY).install()
            t0 = _t.time()
            cli("probe", *G, "--limit", "3", "--interval", "0", "--total-max", "3")
            check(len(mk.bodies) == 3 and len(calls) >= 2 and _t.time() - t0 >= 2,
                  f"probe after a daily quota: waits for the reset between ticks ({len(calls)} waits)")
            calls.clear()
            mk = Mock(OVERLOAD).install()
            cli("probe", *G, "--limit", "3", "--interval", "0", "--total-max", "2")
            check(len(calls) == 0, "probe after an overload: no wait for the daily reset")
        finally:
            RB.next_quota_reset = real_reset
        mk = Mock(OVERLOAD).install()
        cli("probe", *G, "--limit", "3", "--interval", "0", "--total-max", "5")
        st = json.loads((rundir() / "state.json").read_text())
        rows = RB.read_jsonl(rundir() / "rows.jsonl")
        check(len(mk.bodies) == 5 and st["status"].startswith("halted") and "total" in st["status"],
              f"probe under constant overload: stops at the total limit ({len(mk.bodies)} requests)")
        check(len(rows) == 3 and sum(r["status"] == "not_attempted" for r in rows) == 2 and not any(r["valid"] for r in rows),
              "partial run: attempts never sent are scored as not_attempted (0)")
        mk = Mock(OVERLOAD).install()
        cli("probe", *G, "--limit", "3", *a_args, "--deadline-days", "0")
        check(len(mk.bodies) == 0 and "deadline" in json.loads((rundir() / "state.json").read_text())["status"],
              "probe past its deadline: nothing sent")
        mk = Mock(OVERLOAD).install()
        shutil.rmtree(rundir(), ignore_errors=True)
        rundir().mkdir(parents=True)
        (rundir() / "STOP").write_text("")             # the probe records its state, then stops at once
        cli("probe", *G, "--limit", "3", *a_args, "--deadline-days", "3", fresh=False)
        st1 = json.loads((rundir() / "state.json").read_text())
        cli("probe", *G, "--limit", "3", *a_args, "--deadline-days", "9", fresh=False)
        st2 = json.loads((rundir() / "state.json").read_text())
        check(len(mk.bodies) == 0 and "STOP" in st1["status"], "probe with a STOP file: nothing sent")
        check(st2["deadline"] == st1["deadline"], "restart keeps the original deadline")
        check(no_key_anywhere(), "fake key in no file of the run directory")
    finally:
        RB.make_model = real_make_model
        for p in (HERE / "runs").glob("_selftest*"):
            shutil.rmtree(p, ignore_errors=True)
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{'ALL PASSED' if not failures else f'{len(failures)} FAILED'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
