#!/usr/bin/env python
"""Offline tests for the paid models (gpt-5.6-sol, claude-sonnet-5-5) in run_baseline.py: no network, fake keys.

  python baseline/test_paid.py

The real openai / anthropic SDK clients, built by run_baseline.make_model (max_retries=0), run against a mock HTTP
transport that streams answers the way each API does, or fails (rate limit, overload, server error, out of credit,
invalid key, a connection that drops mid-answer, no connection). Checks: the exact request body (thinking, max
tokens, streaming, no temperature), one HTTP request per attempt (no hidden SDK resends), which failures are resent,
--allow-paid and --total-max, and that the key appears in no file. Test runs go to baseline/runs/_selftest_paid*.
"""
import json, shutil, sys, tempfile
from pathlib import Path

import httpx2
import anthropic, openai

REAL_OAI, REAL_ANT = openai.AsyncOpenAI, anthropic.AsyncAnthropic

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import run_baseline as RB

OAI_KEY, ANT_KEY = "sk-proj-FAKEOPENAIFAKEOPENAI000000", "sk-ant-api03-FAKEANTHROPICFAKE000000"
RUN = "_selftest_paid"
GOOD = ("title\n1.0\n6.0 0 0\n0 6.0 0\n0 0 6.0\nPb I\n1 4\nDirect\n0 0 0\n0.5 0 0\n0 0.5 0\n0 0 0.5\n0.5 0.5 0\n")
GPT, CLAUDE = ["--models", "gpt-5.6-sol"], ["--models", "claude-sonnet-5-5"]
PAID_ARGS = ["--allow-paid", "--total-max", "40", "--max-cost", "100"]
failures = []


def check(cond, msg):
    print(("PASS " if cond else "FAIL ") + msg)
    if not cond:
        failures.append(msg)


def sse(events):
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events).encode()


# ------------------------------------------------------------------ OpenAI Responses API (streamed)
def gpt_ok(text=GOOD, status="completed", reason=None):
    resp = {"id": "resp_1", "object": "response", "created_at": 0, "model": "gpt-5.6-sol-2026-09-01", "status": status,
            "output": [], "incomplete_details": {"reason": reason} if reason else None}
    item = {"type": "message", "id": "msg_1", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}
    done = dict(resp, output=[item], usage={"input_tokens": 110, "output_tokens": 21000, "total_tokens": 21110,
                "input_tokens_details": {"cached_tokens": 0}, "output_tokens_details": {"reasoning_tokens": 20000}})
    return 200, sse([
        {"type": "response.created", "sequence_number": 0, "response": resp},
        {"type": "response.output_item.added", "sequence_number": 1, "output_index": 0,
         "item": dict(item, status="in_progress", content=[])},
        {"type": "response.content_part.added", "sequence_number": 2, "output_index": 0, "item_id": "msg_1",
         "content_index": 0, "part": {"type": "output_text", "text": "", "annotations": []}},
        {"type": "response.output_text.delta", "sequence_number": 3, "output_index": 0, "item_id": "msg_1",
         "content_index": 0, "delta": text, "logprobs": []},
        {"type": "response.output_text.done", "sequence_number": 4, "output_index": 0, "item_id": "msg_1",
         "content_index": 0, "text": text, "logprobs": []},
        {"type": "response.output_item.done", "sequence_number": 5, "output_index": 0, "item": item},
        {"type": "response.completed" if status == "completed" else "response.incomplete", "sequence_number": 6,
         "response": done}])


def oai_err(code, type_, message, err_code=None):
    return code, {"error": {"message": message, "type": type_, "param": None, "code": err_code}}


# ------------------------------------------------------------------ Anthropic Messages API (streamed)
def claude_ok(text=GOOD, stop="end_turn"):
    return 200, sse([
        {"type": "message_start", "message": {"id": "msg_1", "type": "message", "role": "assistant",
         "model": "claude-sonnet-5-5", "content": [], "stop_reason": None, "stop_sequence": None,
         "usage": {"input_tokens": 120, "output_tokens": 1}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Pb-I octahedra"}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "signature_delta", "signature": "sig"}},
        {"type": "content_block_stop", "index": 0},
        {"type": "content_block_start", "index": 1, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 1},
        {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None},
         "usage": {"output_tokens": 18000}},
        {"type": "message_stop"}])


def ant_err(code, type_, message):
    return code, {"type": "error", "error": {"type": type_, "message": message}}


CONNECT = ("connect", None)          # no connection: the request never left the machine
DROP = ("drop", None)                # the answer starts streaming, then the connection times out
# the provider accepts the request, streams part of the answer, then sends an error event (billed tokens, no answer)
CLAUDE_MID_ERROR = (200, claude_ok()[1].split(b"event: content_block_start")[0] + sse([
    {"type": "content_block_start", "index": 0, "content_block": {"type": "thinking", "thinking": "", "signature": ""}},
    {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Pb-I"}},
    {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}]))
GPT_MID_ERROR = (200, gpt_ok()[1].split(b"event: response.output_text.delta")[0] + sse([
    {"type": "error", "sequence_number": 3, "code": "server_error", "message": "The server had an error", "param": None}]))


class Mock:
    """Answers each HTTP request with the next scripted response (the last repeats); records URL, headers, body."""

    def __init__(self, *script):
        self.script, self.calls = list(script), []

    @property
    def bodies(self):
        return [c[2] for c in self.calls]

    def handler(self, request):
        self.calls.append((str(request.url), dict(request.headers), json.loads(request.content)))
        code, body = self.script.pop(0) if len(self.script) > 1 else self.script[0]
        if code == "connect":
            raise httpx2.ConnectError("connection refused", request=request)
        if code == "drop":
            async def partial():
                yield b'event: message_start\ndata: {"type": "message_start"'
                raise httpx2.ReadTimeout("read timed out", request=request)
            return httpx2.Response(200, headers={"content-type": "text/event-stream"}, content=partial())
        if isinstance(body, bytes):
            return httpx2.Response(code, headers={"content-type": "text/event-stream"}, content=body)
        return httpx2.Response(code, json=body)

    def install(self):
        """Keep run_baseline's own make_model (max_retries=0, timeout); only route its SDK clients to this mock."""
        mock = self

        class OAI(REAL_OAI):
            def __init__(self, **kw):
                # keep run_baseline's own HTTP client (timeout, keepalive, response hook); only swap its transport
                kw["http_client"]._transport = httpx2.MockTransport(mock.handler)
                mock.http = kw["http_client"]
                super().__init__(**kw)
                mock.client = self

        class ANT(REAL_ANT):
            def __init__(self, **kw):
                # keep run_baseline's own HTTP client (timeout, keepalive, response hook); only swap its transport
                kw["http_client"]._transport = httpx2.MockTransport(mock.handler)
                mock.http = kw["http_client"]
                super().__init__(**kw)
                mock.client = self

        openai.AsyncOpenAI, anthropic.AsyncAnthropic = OAI, ANT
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
    return all(k not in p.read_text(errors="ignore") for k in (OAI_KEY, ANT_KEY)
               for p in rundir(run).rglob("*") if p.is_file())


def main():
    tmp = Path(tempfile.mkdtemp())
    (tmp / ".env").write_text(f"OPENAI_API_KEY={OAI_KEY}\nANTHROPIC_API_KEY={ANT_KEY}\n")
    RB.ENV_FILE = tmp / ".env"
    RB.RETRY_WAITS = (0, 0, 0)
    try:
        # ---------------- guard rails before any request
        mk = Mock(gpt_ok()).install()
        code = cli("generate", *GPT, "--limit", "1")
        check(code not in (0, None) and not mk.calls, "gpt without --allow-paid: refused, no request")
        code = cli("generate", *CLAUDE, "--limit", "1")
        check(code not in (0, None) and not mk.calls, "claude without --allow-paid: refused, no request")

        # ---------------- GPT-5.6-sol: request shape and a streamed answer
        mk = Mock(gpt_ok()).install()
        cli("generate", *GPT, *PAID_ARGS, "--limit", "1")
        url, hdr, body = mk.calls[0]
        check(len(mk.calls) == 1 and url.endswith("/v1/responses"), "gpt: one request to /v1/responses")
        check(mk.client.max_retries == 0, "gpt: SDK client max_retries=0")
        check(RB._mark_started in mk.http.event_hooks["response"] and mk.http.timeout.read == RB.PAID_TIMEOUT,
              "gpt: HTTP client has the answer-started hook and the long read timeout")
        check(body.get("stream") is True, "gpt: answer is streamed")
        check(body.get("reasoning", {}).get("effort") == "high", "gpt: reasoning effort high")
        check(body.get("max_output_tokens") == RB.MAX_TOKENS, "gpt: max_output_tokens 65536")
        check(body.get("model") == "gpt-5.6-sol", "gpt: model gpt-5.6-sol")
        check(not {"temperature", "top_p", "instructions", "tools"} & body.keys(),
              f"gpt: no temperature/top_p/system prompt/tools (keys: {sorted(body)})")
        check(body["input"] == [{"role": "user", "content": RB.load_inputs("validation")[0]["prompt"]}],
              "gpt: input is exactly the SFT user message")
        check(hdr.get("authorization") == f"Bearer {OAI_KEY}" and "x-stainless-retry-count" in hdr,
              "gpt: key sent only in the Authorization header")
        r = manifest()[0]
        check(r["status"] == "ok" and r["output_tokens"] == 21000 and r["input_tokens"] == 110,
              f"gpt: answer recorded with tokens ({r['status']}, {r.get('output_tokens')})")
        check((rundir() / r["file"]).read_text() == GOOD, "gpt: raw answer saved verbatim")
        check(no_key_anywhere(), "gpt: key in no file of the run directory")

        mk = Mock(gpt_ok(status="incomplete", reason="max_output_tokens")).install()
        cli("generate", *GPT, *PAID_ARGS, "--limit", "1")
        check(manifest()[0]["status"] == "truncated", "gpt: answer cut at max_output_tokens -> truncated (final)")

        # ---------------- Claude Sonnet 5.5: request shape and a streamed answer
        mk = Mock(claude_ok()).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
        url, hdr, body = mk.calls[0]
        check(len(mk.calls) == 1 and url.endswith("/v1/messages"), "claude: one request to /v1/messages")
        check(mk.client.max_retries == 0, "claude: SDK client max_retries=0")
        check(RB._mark_started in mk.http.event_hooks["response"] and mk.http.timeout.read == RB.PAID_TIMEOUT
              and mk.http.timeout.connect == RB.PAID_CONNECT_TIMEOUT and mk.client.timeout.connect == RB.PAID_CONNECT_TIMEOUT,
              "claude: HTTP client has the answer-started hook, 30 min read / 15 s connect timeouts")
        check(body.get("stream") is True, "claude: answer is streamed")
        check(body.get("thinking") == {"type": "adaptive"} and body.get("output_config") == {"effort": "high"},
              f"claude: adaptive thinking, effort high ({body.get('thinking')}, {body.get('output_config')})")
        check(body.get("max_tokens") == RB.MAX_TOKENS, "claude: max_tokens 65536 (Sonnet 5.5 allows 128K)")
        check(body.get("model") == "claude-sonnet-5-5", "claude: model claude-sonnet-5-5")
        check(not {"temperature", "top_p", "top_k", "system", "tools"} & body.keys(),
              f"claude: no temperature/top_p/top_k/system prompt/tools (keys: {sorted(body)})")
        check(body["messages"][0]["content"][0]["text"] == RB.load_inputs("validation")[0]["prompt"]
              and len(body["messages"]) == 1, "claude: input is exactly the SFT user message")
        check(hdr.get("authorization") == f"Bearer {ANT_KEY}" and url.startswith("https://api.anthropic.com/"),
              "claude: key sent only in the Authorization header, to api.anthropic.com")
        r = manifest()[0]
        check(r["status"] == "ok" and r["output_tokens"] == 18000, f"claude: answer recorded ({r['status']}, "
                                                                     f"{r.get('output_tokens')} output tokens)")
        check((rundir() / r["file"]).read_text() == GOOD, "claude: raw answer saved verbatim (thinking not included)")
        check(no_key_anywhere(), "claude: key in no file of the run directory")

        mk = Mock(claude_ok(stop="max_tokens")).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
        check(manifest()[0]["status"] == "truncated", "claude: answer cut at max_tokens -> truncated (final)")

        # ---------------- caps
        mk = Mock(claude_ok()).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "5", "--total-max", "2")
        check(len(mk.calls) == 2 and len(requests()) == 2, f"--total-max 2: exactly 2 HTTP requests ({len(mk.calls)})")
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "5", "--total-max", "2", fresh=False)
        check(len(mk.calls) == 2, "--total-max holds across invocations")
        mk = Mock(gpt_ok()).install()
        cli("generate", *GPT, *PAID_ARGS, "--max-requests", "1")
        check(len(mk.calls) == 1, "--max-requests 1: exactly 1 HTTP request")

        # ---------------- failures: one HTTP request per attempt, the SDK never resends on its own
        cases = [  # (label, models, script, expected status, expected error_kind, expected HTTP calls)
            ("gpt answer dropped mid-stream (read timeout)", GPT, [DROP], "api_error", "fail", 1),
            ("claude answer dropped mid-stream (read timeout)", CLAUDE, [DROP], "api_error", "fail", 1),
        ]
        for label, models, script, st, kind, n in cases:
            mk = Mock(*script).install()
            cli("generate", *models, *PAID_ARGS, "--limit", "1")
            r = manifest()[-1]
            check(len(mk.calls) == n and r["status"] == st and r.get("error_kind") == kind,
                  f"{label}: {kind}, {len(mk.calls)} HTTP request(s), not resent")

        # transient: never billed (no answer started), resent after a wait, still one attempt
        for label, models, err, ok in (
                ("gpt 429 rate limit", GPT, oai_err(429, "requests", "Rate limit reached for gpt-5.6-sol", "rate_limit_exceeded"), gpt_ok()),
                ("claude 429 rate limit", CLAUDE, ant_err(429, "rate_limit_error", "Number of request tokens has exceeded your per-minute rate limit"), claude_ok()),
                ("claude 529 overloaded", CLAUDE, ant_err(529, "overloaded_error", "Overloaded"), claude_ok()),
                ("gpt no connection", GPT, CONNECT, gpt_ok()),
                ("gpt 500 before the answer starts", GPT, oai_err(500, "server_error", "The server had an error"), gpt_ok()),
                ("gpt 502 before the answer starts", GPT, oai_err(502, "server_error", "Bad gateway"), gpt_ok()),
                ("claude 500 before the answer starts", CLAUDE, ant_err(500, "api_error", "Internal server error"), claude_ok()),
                ("claude 504 before the answer starts", CLAUDE, ant_err(504, "api_error", "Gateway timeout"), claude_ok()),
                ("claude no connection", CLAUDE, CONNECT, claude_ok())):
            mk = Mock(err, ok).install()
            cli("generate", *models, *PAID_ARGS, "--limit", "1", "--max-requests", "2")
            ms = manifest()
            answer = RB.request_cost(models[1], ms[0]["input_tokens"], ms[0]["output_tokens"]) if ms else -1
            check(len(mk.calls) == 2 and len(ms) == 1 and ms[0]["status"] == "ok"
                  and abs(RB.spent(rundir()) - answer) < 1e-9,
                  f"{label}: transient, resent once, then answered; the refused request costs $0 "
                  f"({len(mk.calls)} requests, ${RB.spent(rundir()) if ms else 0:.4f})")
            mk = Mock(err).install()
            cli("generate", *models, *PAID_ARGS, "--limit", "1", "--stop-on-overload")
            check(len(mk.calls) == 1, f"{label} with --stop-on-overload: 1 request, then pause")

        # halt: waiting will not fix it; the run stops for good after one request
        for label, models, err in (
                ("claude out of credit (400)", CLAUDE, ant_err(400, "invalid_request_error",
                    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.")),
                ("gpt out of credit (429 insufficient_quota)", GPT, oai_err(429, "insufficient_quota",
                    "You exceeded your current quota, please check your plan and billing details.", "insufficient_quota")),
                ("gpt spend limit reached", GPT, oai_err(429, "insufficient_quota", "Project spend limit exceeded",
                                                         "project_spend_limit_exceeded")),
                ("claude invalid key (401)", CLAUDE, ant_err(401, "authentication_error", "invalid x-api-key")),
                ("gpt invalid key (401)", GPT, oai_err(401, "invalid_request_error", "Incorrect API key provided: sk-proj-***", "invalid_api_key")),
                ("gpt model not found (404)", GPT, oai_err(404, "invalid_request_error", "The model does not exist", "model_not_found")),
                ("claude model not found (404)", CLAUDE, ant_err(404, "not_found_error", "model: claude-sonnet-5-5"))):
            mk = Mock(err).install()
            cli("generate", *models, *PAID_ARGS, "--limit", "3")
            check(len(mk.calls) == 1 and (rundir() / "HALTED").exists(), f"{label}: halt after 1 request ({len(mk.calls)})")
            cli("generate", *models, *PAID_ARGS, "--limit", "3", fresh=False)
            check(len(mk.calls) == 1, f"{label}: a HALTED run sends nothing more")
            check(no_key_anywhere(), f"{label}: key in no file")

        # a rejected request (400 for another reason) is not resent in this invocation, and given up after MAX_FAILS
        mk = Mock(ant_err(400, "invalid_request_error", "max_tokens: too large")).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
        for _ in range(4):
            cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1", "--retry-errors", fresh=False)
        check(len(mk.calls) == 1, f"paid, failed request (maybe billed): never resent, even with --retry-errors ({len(mk.calls)})")

        # ---------------- required limits for paid runs
        for label, argv in (("generate without --max-cost", ["generate", *CLAUDE, "--allow-paid", "--total-max", "5"]),
                            ("generate without --total-max", ["generate", *CLAUDE, "--allow-paid", "--max-cost", "5"]),
                            ("probe without --total-max", ["probe", *GPT, "--allow-paid", "--max-cost", "5"]),
                            ("probe without --max-cost", ["probe", *GPT, "--allow-paid", "--total-max", "5"]),
                            ("probe without --allow-paid", ["probe", *GPT, "--total-max", "5", "--max-cost", "5"])):
            mk = Mock(claude_ok()).install()
            code = cli(*argv)
            check(code not in (0, None) and not mk.calls, f"paid {label}: refused, no request")

        # ---------------- dollar budget (--max-cost)
        worst = RB.worst_request_cost("claude-sonnet-5-5")
        check(abs(worst - (2000 * 2 + 65536 * 10) / 1e6) < 1e-9 and
              abs(RB.worst_request_cost("gpt-5.6-sol") - (2000 * 5 + 65536 * 30) / 1e6) < 1e-9,
              f"worst case per request: Sonnet ${worst:.2f}, GPT ${RB.worst_request_cost('gpt-5.6-sol'):.2f}")
        mk = Mock(claude_ok()).install()      # each answer costs (120*2 + 18000*10)/1e6 = $0.18
        cli("generate", *CLAUDE, "--allow-paid", "--total-max", "40", "--max-cost", "1.0", "--limit", "5")
        sp = RB.spent(rundir())
        check(len(mk.calls) == 2 and abs(sp - 2 * 0.18024) < 1e-6,
              f"--max-cost 1.00: stops when spent + worst case of the next request would pass it "
              f"({len(mk.calls)} requests, ${sp:.4f} spent)")
        check(no_key_anywhere(), "budget run: key in no file")
        mk = Mock(DROP).install()
        cli("generate", *CLAUDE, "--allow-paid", "--total-max", "40", "--max-cost", "1.0", "--limit", "3")
        check(len(mk.calls) == 1 and abs(RB.spent(rundir()) - worst) < 1e-9,
              "an answer dropped mid-stream is counted at the worst case, so the budget stops the next one")
        mk = Mock(ant_err(429, "rate_limit_error", "per-minute rate limit"), claude_ok()).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1", "--max-requests", "2")
        check(len(mk.calls) == 2 and abs(RB.spent(rundir()) - 0.18024) < 1e-6,
              "a request refused with a rate limit costs $0 in the budget; the answer that followed is counted")
        mk = Mock(claude_ok()).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
        with (rundir() / "requests.jsonl").open("a") as fh:          # a request whose process was killed mid-answer
            fh.write(json.dumps(dict(t="x", day_pt="x", model="claude-sonnet-5-5", input_group="110", sample=0)) + "\n")
        check(abs(RB.spent(rundir()) - (0.18024 + worst)) < 1e-6,
              "a request with no recorded outcome (process killed) is counted at the worst case")

        # answered but the usage is missing or 0: counted at the worst case, never as free
        mk = Mock(claude_ok()).install()
        cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
        ms = [dict(r, output_tokens=0) for r in manifest()]
        (rundir() / "manifest.jsonl").write_text("".join(json.dumps(r) + "\n" for r in ms))
        check(abs(RB.spent(rundir()) - worst) < 1e-9, "an answer recorded with 0 output tokens counts at the worst case")

        # ---------------- errors after the answer started streaming: billed, never resent
        for label, models, mid in (("claude overloaded mid-stream", CLAUDE, CLAUDE_MID_ERROR),
                                   ("gpt error event mid-stream", GPT, GPT_MID_ERROR),
                                   ("claude connection dropped mid-stream", CLAUDE, DROP),
                                   ("gpt connection dropped mid-stream", GPT, DROP)):
            mk = Mock(mid, claude_ok() if models is CLAUDE else gpt_ok()).install()
            cli("generate", *models, *PAID_ARGS, "--limit", "1")
            r = manifest()[-1]
            w = RB.worst_request_cost(models[1])
            check(len(mk.calls) == 1 and r.get("error_kind") == "fail" and r.get("stream_started")
                  and abs(RB.spent(rundir()) - w) < 1e-9,
                  f"{label}: 'fail', 1 request, counted at worst case ${w:.2f} ({len(mk.calls)}, {r.get('error_kind')})")
            for argv in (["generate", *models, *PAID_ARGS, "--limit", "1", "--retry-errors"],
                         ["probe", *models, *PAID_ARGS, "--limit", "1", "--interval", "0", "--deadline-days", "0.00001"]):
                cli(*argv, fresh=False)
            check(len(mk.calls) == 1, f"{label}: not resent by --retry-errors or probe ({len(mk.calls)} requests)")

        # ---------------- limits that would never stop are refused
        for bad in (["--max-cost", "nan"], ["--max-cost", "inf"], ["--max-cost", "0"], ["--max-cost", "-5"],
                    ["--max-cost", "5000"], ["--total-max", "0"], ["--total-max", "-1"]):
            mk = Mock(claude_ok()).install()
            code = cli("generate", *CLAUDE, *PAID_ARGS, *bad, "--limit", "1")
            check(code not in (0, None) and not mk.calls, f"paid with {' '.join(bad)}: refused, no request")

        # ---------------- SDK environment variables that could redirect or re-authenticate requests
        import os
        for var in RB.SDK_ENV:
            os.environ[var] = "https://example.invalid"
            mk = Mock(claude_ok(), gpt_ok()).install()
            c1 = cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1")
            c2 = cli("generate", *GPT, *PAID_ARGS, "--limit", "1")
            del os.environ[var]
            check(c1 not in (0, None) and c2 not in (0, None) and not mk.calls, f"{var} set: paid run refused")

        # ---------------- one process per run (OS file lock, tested with a real second process); stop kills it
        import subprocess, time
        for fh in RB._LOCKS.values():                       # this test process lets go of its run locks
            fh.close()
        RB._LOCKS.clear()
        shutil.rmtree(rundir(), ignore_errors=True)
        holder = ("import sys, time; sys.path.insert(0, sys.argv[1]); import run_baseline as RB; "
                  "RB.lock(RB.run_dir(sys.argv[3])); print('locked', flush=True); time.sleep(120)")
        fake = subprocess.Popen([sys.executable, "-c", holder, str(HERE), str(HERE / "run_baseline.py"), RUN, "generate"],
                                stdout=subprocess.PIPE, text=True)
        try:
            check(fake.stdout.readline().strip() == "locked", "second process holds the run lock")
            (rundir() / "run.pid").unlink()                 # even without run.pid, the OS lock refuses a second process
            mk = Mock(claude_ok()).install()
            code = cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1", fresh=False)
            check(code not in (0, None) and not mk.calls, "a second process on the same run is refused (OS lock)")
            (rundir() / "run.pid").write_text(str(fake.pid))
            code = cli("stop", run=RUN, fresh=False)
            check(fake.wait(timeout=15) is not None and (rundir() / "STOP").exists(),
                  f"stop --run: process ended (exit {fake.returncode}) and STOP written")
            mk = Mock(claude_ok()).install()
            code = cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1", fresh=False)
            check(code == 2 and not mk.calls, f"after stop the lock is free (exit {code!r}: halted by STOP, not refused by "
                                              f"the lock), and nothing is sent while STOP exists")
            (rundir() / "STOP").unlink()
            cli("generate", *CLAUDE, *PAID_ARGS, "--limit", "1", fresh=False)
            check(len(mk.calls) == 1, "after removing STOP, the run continues")
        finally:
            fake.kill()
        unrelated = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
        try:
            (rundir() / "run.pid").write_text(str(unrelated.pid))   # a stale pid now used by another program
            cli("stop", run=RUN, fresh=False)
            check(unrelated.poll() is None, "stop never kills a process that is not run_baseline.py")
        finally:
            unrelated.kill()

        # Gemini keeps its behaviour: a dropped connection there is transient (free tier, nothing billed)
        from pydantic_ai.exceptions import ModelConnectionError
        e = ModelConnectionError("x", "dropped")
        e.phase = "read"
        check(RB.error_kind(e) == "transient" and RB.error_kind(e, paid=True) == "fail",
              "dropped connection: transient for free Gemini, fail (not resent) for paid models")
        e.phase = "connect"
        check(RB.error_kind(e, paid=True) == "transient", "paid: no connection at all (never sent) -> transient")
        check(OAI_KEY not in RB.redact(f"x {OAI_KEY} y", RB.load_keys())
              and ANT_KEY not in RB.redact(f"x {ANT_KEY} y", RB.load_keys()), "paid keys redacted from printed errors")
    finally:
        openai.AsyncOpenAI, anthropic.AsyncAnthropic = REAL_OAI, REAL_ANT
        for p in (HERE / "runs").glob("_selftest_paid*"):
            shutil.rmtree(p, ignore_errors=True)
        shutil.rmtree(tmp, ignore_errors=True)
    print(f"\n{'ALL PASSED' if not failures else f'{len(failures)} FAILED'}")
    sys.exit(1 if failures else 0)


if __name__ == "__main__":
    main()
