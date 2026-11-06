#!/usr/bin/env python
"""run_baseline.py - one-shot (zero-shot) baseline: frontier LLMs scored by sft_data/checker.py.

What it does
  Each model gets the exact user prompt from the split file (the same prompt the SFT and RSI models get). It gets one
  request per input, with no system prompt, no feedback and no second try. The answer is saved, then scored by
  evaluate.Evaluator (checker.py plus agreement with experiment). Requests that fail and attempts that were never
  sent are kept in the results and score 0.

Two views of each answer
  strict     the answer text as returned (whitespace trimmed). This is what the checker sees in RSI.
  extracted  the first ``` fenced block if there is one, otherwise the same text. This separates "wrapped the POSCAR
             in markdown" from a real structural failure. Headline numbers use extracted, and strict is shown next to it.
  Nothing else is repaired. A baseline that fixes the model's output is no longer a baseline.

Models
  google:<model id>   any Gemini model through AI Studio (GOOGLE_API_KEY). Free while the key's project has no billing.
  gpt-5.6-sol         OpenAI (OPENAI_API_KEY), billed per token.
  claude-sonnet-5-5   Anthropic (ANTHROPIC_API_KEY), billed per token.
  Keys are read only from procept-foundry/.env and are removed from every saved or printed error.

Settings
  Provider-default temperature, thinking level "high" and 65536 max output tokens (thinking included). Each attempt
  has a fixed seed derived from (input_group, sample). Every answer records its seed, the model version that served
  it, timestamps, finish reason and token counts.

Safety limits (every request is written to <run>/requests.jsonl before it is sent, so the limits survive restarts)
  --max-requests   requests in this invocation (default: one per attempt)
  --daily-max      requests per day (US Pacific, when Google's daily quota resets)
  --total-max      requests for the whole run
  --deadline-days  no request after this many days from the run's first probe
  --max-cost       paid models only: USD budget for the whole run
  <run>/STOP       if this file exists, nothing is sent
  Paid models also need --allow-paid and an explicit --total-max and --max-cost. Before each paid request, the money
  already spent plus the worst case of the next request must fit in --max-cost. A paid request that may have been
  billed without giving an answer is never resent automatically. Only one process can work on a run at a time.

Commands (run from anywhere)
  python baseline/run_baseline.py generate --run R --models google:<id> [--limit N] [--max-requests N] [--retry-errors]
  python baseline/run_baseline.py generate --run R --models claude-sonnet-5-5 --allow-paid --total-max 60 --max-cost 12
  python baseline/run_baseline.py probe    --run R --models google:<id> [--interval 5400 --daily-max 40 --deadline-days 3]
  python baseline/run_baseline.py status   --run R
  python baseline/run_baseline.py stop     --run R | --all
  python baseline/run_baseline.py score    --run R [--nproc 8] [--match-structures]
  python baseline/run_baseline.py report   --run R

  probe is for free tiers that are often overloaded. Every --interval seconds it sends one request. If the provider is
  busy it waits for the next tick, and if it answers it keeps going. It scores the run when every attempt has an
  answer, and stops on a halt, the total limit, the deadline or a STOP file.

Outputs in baseline/runs/<run>/
  config.json      what the run is (split, models, settings, checker version, library versions)
  requests.jsonl   one line per request sent
  manifest.jsonl   one line per attempt outcome
  raw/<model>/<input_group>_<sample>.txt   the answer text
  rows.jsonl, summary.json, report.md      scores
"""
import argparse, asyncio, atexit, collections, contextvars, datetime as dt, hashlib, json, math, os, re, signal, sys, time
from multiprocessing import Pool
from pathlib import Path
from zoneinfo import ZoneInfo

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
SFT = ROOT / "sft_data"
sys.path.insert(0, str(SFT))                     # checker.py and evaluate.py live there

# =============================================================================================== settings
SPLIT_FILES = {"validation": SFT / "validation.jsonl", "test": SFT / "test_prompts.jsonl"}
MAX_TOKENS = 65536      # thinking counts against this: at 32000 a "high" thinking Gemini answer was cut off
THINKING = "high"
SETTINGS = {"max_tokens": MAX_TOKENS, "thinking": THINKING}
ENV_FILE = ROOT / ".env"                         # the only place keys are read from (never the shell environment)
QUOTA_TZ = ZoneInfo("America/Los_Angeles")       # Google resets daily quotas at midnight Pacific

ANSWERED = ("ok", "truncated", "empty")          # attempt statuses that are final: the model answered
RETRY_WAITS = (60, 120, 240)                     # seconds before resending a rate-limited or overloaded request
MAX_FAILS = 3                                    # other failures before a free-model attempt is given up

# Paid models: name -> the .env variable holding its key
PAID = {"gpt-5.6-sol": "OPENAI_API_KEY", "claude-sonnet-5-5": "ANTHROPIC_API_KEY"}
API_BASE = {"gpt-5.6-sol": "https://api.openai.com/v1", "claude-sonnet-5-5": "https://api.anthropic.com"}
PAID_TIMEOUT = 1800.0                            # seconds to wait for the next streamed chunk
PAID_CONNECT_TIMEOUT = 15.0                      # seconds to open the connection (nothing is sent before that)
# USD per million tokens (input, output) used by --max-cost. Where published prices disagree we use the highest:
# GPT-5.6-sol is $4/$20 on OpenAI's page since a Sept 2026 cut and $5/$30 on older listings, so the budget uses $5/$30.
PRICES = {"gpt-5.6-sol": (5.00, 30.00), "claude-sonnet-5-5": (2.00, 10.00)}
assert set(PRICES) == set(PAID), "every paid model needs a price for the budget"
PROMPT_TOKENS_MAX = 2000                         # generous bound on prompt tokens (the prompts are ~100-200 tokens)
# Environment variables the OpenAI and Anthropic SDKs would read on their own (another endpoint, org, project, auth or
# extra headers). A paid run refuses to start while one is set, so only the key from .env reaches the real API.
SDK_ENV = ("OPENAI_BASE_URL", "OPENAI_ORG_ID", "OPENAI_PROJECT_ID", "OPENAI_WEBHOOK_SECRET", "ANTHROPIC_BASE_URL",
           "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_PROFILE", "ANTHROPIC_CONFIG_DIR")


# =============================================================================================== small helpers
def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def read_jsonl(path):
    return [json.loads(line) for line in open(path) if line.strip()] if path.exists() else []


def run_dir(run):
    path = HERE / "runs" / run
    path.mkdir(parents=True, exist_ok=True)
    return path


def attempt_key(record):
    return record["model"], record["input_group"], record["sample"]


def latest_attempts(records):
    """The last manifest record per (model, input, sample). A retried attempt replaces its failed record."""
    return list({attempt_key(r): r for r in records}.values())


def attempt_seed(input_group, sample):
    """Fixed per attempt: the same (input, sample) always sends the same seed, and different samples differ."""
    return int.from_bytes(hashlib.sha256(f"{input_group}:{sample}".encode()).digest()[:4], "big") & 0x7FFFFFFF


def load_inputs(split):
    """One entry per input_group (polymorphs share a prompt, so they count as one input)."""
    seen, inputs = set(), []
    for line in open(SPLIT_FILES[split]):
        row = json.loads(line)
        if row["input_group"] in seen:
            continue
        seen.add(row["input_group"])
        prompt = next(m["content"] for m in row["messages"] if m["role"] == "user")
        inputs.append(dict(input_group=row["input_group"], smiles=row["smiles"], B=row["B"], X=row["X"], prompt=prompt))
    return inputs


# =============================================================================================== cost
def request_cost(model, input_tokens, output_tokens):
    price_in, price_out = PRICES[model]
    return (input_tokens * price_in + output_tokens * price_out) / 1e6


def worst_request_cost(model):
    """The most one request can cost: a long prompt and every output token up to MAX_TOKENS (thinking included)."""
    return request_cost(model, PROMPT_TOKENS_MAX, MAX_TOKENS)


UNBILLED = ("transient", "daily", "halt")        # error kinds the provider refused before generating anything


def spent(run_path, refused_now=None):
    """USD spent on paid models in a run, erring high.
      answered requests                         their recorded token counts
      requests refused up front (rate limit, overload, no connection, invalid key, no credit)   0
      every other request in requests.jsonl     the worst case (dropped mid-answer, killed, crashed, no token count)
    refused_now: {model: n} requests of the attempt in progress that were refused up front (not yet in the manifest)."""
    total = 0.0
    unpriced = collections.Counter(e["model"] for e in read_jsonl(run_path / "requests.jsonl") if e["model"] in PAID)
    unpriced.subtract(refused_now or {})
    for record in read_jsonl(run_path / "manifest.jsonl"):
        model = record["model"]
        if model not in PAID:
            continue
        requests_used = 1 + record.get("resends", 0)       # resends happen only after a refusal, so they are free
        has_tokens = (record.get("input_tokens") or 0) > 0 and (record.get("output_tokens") or 0) > 0
        if record["status"] in ANSWERED and has_tokens:
            total += request_cost(model, record["input_tokens"], record["output_tokens"])
            unpriced[model] -= requests_used
        elif record["status"] == "api_error" and record.get("error_kind") in UNBILLED:
            unpriced[model] -= requests_used
    return total + sum(max(0, n) * worst_request_cost(model) for model, n in unpriced.items())


# =============================================================================================== models and keys
def load_keys():
    from dotenv import dotenv_values
    if not ENV_FILE.exists():
        sys.exit(f"no {ENV_FILE}: put the API key(s) there")
    return {name: value for name, value in dotenv_values(ENV_FILE).items() if value}


def redact(text, keys):
    """Remove every key value (and anything shaped like a Google key) from text that is printed or saved."""
    for value in keys.values():
        if len(value) >= 8:
            text = text.replace(value, "<redacted>")
    return re.sub(r"AIza[0-9A-Za-z_\-]{20,}", "<redacted>", text)


# {"started": bool} for the paid request in flight. Set to True once the provider accepts it (HTTP 200).
_ATTEMPT = contextvars.ContextVar("attempt", default=None)


async def _mark_started(response):
    """httpx response hook. A 200 means the provider accepted the request and is generating (and billing) the answer,
    so an error after this point must not be resent."""
    flag = _ATTEMPT.get()
    if flag is not None and response.status_code == 200:
        flag["started"] = True


def _paid_timeout():
    import httpx2
    return httpx2.Timeout(PAID_TIMEOUT, connect=PAID_CONNECT_TIMEOUT)


def make_model(name, keys):
    """The pydantic-ai model for a name, with its key passed explicitly from .env. A key exported in the shell, or
    Google Cloud credentials, can never be picked up instead. pydantic-ai maps the unified `thinking` level onto each
    provider's own reasoning setting."""
    def key(var):
        if var not in keys:
            sys.exit(f"{name} needs {var} in {ENV_FILE}")
        return keys[var]

    if name.startswith("google:"):
        from pydantic_ai.models.google import GoogleModel
        from pydantic_ai.providers.google import GoogleProvider
        return GoogleModel(name.split(":", 1)[1], provider=GoogleProvider(api_key=key("GOOGLE_API_KEY")))

    # Paid models. The SDK clients are built here with max_retries=0. Otherwise the OpenAI and Anthropic SDKs resend a
    # failed request up to 2 more times on their own, which --total-max cannot see and which can be billed again.
    # Answers are streamed (see generate), so a long thinking answer never sits on one silent connection.
    if name in PAID and (set_vars := [v for v in SDK_ENV if os.environ.get(v)]):
        sys.exit(f"{name}: unset {', '.join(set_vars)} first (the SDK would use it instead of the defaults)")
    if name == "gpt-5.6-sol":
        from openai import AsyncOpenAI, DefaultAsyncHttpxClient
        from pydantic_ai.models.openai import OpenAIResponsesModel
        from pydantic_ai.providers.openai import OpenAIProvider
        http = DefaultAsyncHttpxClient(timeout=_paid_timeout(), event_hooks={"response": [_mark_started]})
        client = AsyncOpenAI(api_key=key(PAID[name]), base_url=API_BASE[name], max_retries=0, timeout=_paid_timeout(),
                             http_client=http)
        return OpenAIResponsesModel(name, provider=OpenAIProvider(openai_client=client))
    if name == "claude-sonnet-5-5":
        from anthropic import AsyncAnthropic, DefaultAsyncHttpxClient
        from pydantic_ai.models.anthropic import AnthropicModel
        from pydantic_ai.providers.anthropic import AnthropicProvider
        http = DefaultAsyncHttpxClient(timeout=_paid_timeout(), event_hooks={"response": [_mark_started]})
        client = AsyncAnthropic(api_key=key(PAID[name]), base_url=API_BASE[name], max_retries=0,
                                timeout=_paid_timeout(), http_client=http)
        return AnthropicModel(name, provider=AnthropicProvider(anthropic_client=client))
    sys.exit(f"unknown model {name!r}: use google:<model id>, or gpt-5.6-sol / claude-sonnet-5-5 with --allow-paid")


def error_kind(e, paid=False, started=False):
    """How to treat a failed request. pydantic-ai maps provider errors onto typed exceptions.
      'halt'       waiting will not fix it (invalid key, unknown or withdrawn model, a free-tier limit of 0, no credit).
                   The run stops for good.
      'daily'      a daily quota. Gemini sends every 429 the same way and only the body says "per day". Pause until
                   the next day.
      'transient'  per-minute rate limit, overload, or no connection. No answer was produced, so sending the request
                   again later keeps the attempt one-shot.
      'fail'       anything else. Logged as an api_error and not resent in this invocation.
    For a paid model (paid=True) we are stricter, because a resend could be billed twice:
      - any error after the answer started streaming (started=True) is 'fail'
      - a lost connection is 'fail' unless the request never left the machine (phase 'pool' or 'connect')
      - a 5xx that came back instead of the 200 is 'transient', since nothing was generated"""
    from pydantic_ai.exceptions import (ModelAuthenticationError, ModelConnectionError, ModelHTTPError,
                                        ModelNotFoundError, ModelQuotaExceededError, ModelRateLimitError,
                                        ModelUnavailableError)
    if paid and started:
        return "fail"
    if isinstance(e, ModelConnectionError):             # includes ModelTimeoutError
        if paid and getattr(e, "phase", None) not in ("pool", "connect"):
            return "fail"
        return "transient"

    text = f"{e} {getattr(e, 'body', '')}"
    status = getattr(e, "status_code", None)            # ModelServerError is not a ModelHTTPError, but has status_code
    if paid and re.search(r"credit balance|billing|spend limit|insufficient_quota", text, re.I):
        return "halt"                                   # out of credit (Anthropic sends this as a 400)
    rate_limited = isinstance(e, ModelRateLimitError) or (isinstance(e, ModelHTTPError) and status == 429)
    if isinstance(e, (ModelAuthenticationError, ModelNotFoundError, ModelQuotaExceededError)):
        return "halt"
    if rate_limited and re.search(r"limit: 0\b", text):
        return "halt"                                   # this model has no free tier
    if rate_limited and re.search(r"PerDay|per day|daily", text, re.I):
        return "daily"
    unavailable = isinstance(e, ModelUnavailableError) or (isinstance(e, ModelHTTPError) and status == 503)
    server_error_before_start = paid and isinstance(status, int) and 500 <= status < 600
    return "transient" if rate_limited or unavailable or server_error_before_start else "fail"


# =============================================================================================== run bookkeeping
def lib_versions():
    import importlib.metadata as md
    versions = {}
    for package in ("pydantic-ai-slim", "google-genai", "openai", "anthropic"):
        try:
            versions[package] = md.version(package)
        except md.PackageNotFoundError:
            pass
    return versions


def write_config(run_path, args, inputs):
    """config.json fixes what a run is. A later invocation with different settings would mix two experiments in one
    run, so it is refused."""
    import checker as C
    config = dict(split=args.split, n=args.n, models=args.models, input_groups=[i["input_group"] for i in inputs],
                  settings=SETTINGS, temperature="provider default (not set)",
                  seed="attempt_seed(input_group, sample): sha256 -> 31-bit int", checker_version=C.CHECKER_VERSION)
    path = run_path / "config.json"
    if path.exists():
        old = json.loads(path.read_text())
        changed = sorted(k for k in config if old.get(k) != config[k])
        if changed:
            sys.exit(f"{path} has different {', '.join(changed)}: use a new --run for different settings")
        return
    path.write_text(json.dumps(dict(config, created=now_utc().isoformat(), libraries=lib_versions()), indent=1))


class Ledger:
    """requests.jsonl: one line per request, written before the request is sent."""

    def __init__(self, run_path):
        self.path = run_path / "requests.jsonl"

    def counts(self):
        """(requests in total, requests today in US Pacific time)"""
        today = now_utc().astimezone(QUOTA_TZ).date().isoformat()
        entries = read_jsonl(self.path)
        return len(entries), sum(e["day_pt"] == today for e in entries)

    def record(self, model, input_group, sample):
        t = now_utc()
        with self.path.open("a") as fh:
            fh.write(json.dumps(dict(t=t.isoformat(), day_pt=t.astimezone(QUOTA_TZ).date().isoformat(), model=model,
                                     input_group=input_group, sample=sample)) + "\n")


# =============================================================================================== limits
def check_paid_limits(args):
    """Paid runs need --allow-paid and an explicit, sane --total-max and --max-cost (a NaN budget would never stop)."""
    max_cost, total_max = getattr(args, "max_cost", None), args.total_max
    if not getattr(args, "allow_paid", False):
        sys.exit("paid models are billed per token: pass --allow-paid to run them")
    if total_max is None or max_cost is None:
        sys.exit("paid models are billed per token: pass an explicit --total-max and --max-cost (USD)")
    if not (math.isfinite(max_cost) and 0 < max_cost <= 1000) or not 0 < total_max <= 1000:
        sys.exit(f"--max-cost must be a number in (0, 1000] and --total-max in 1..1000 (got {max_cost}, {total_max})")


def limit_reached(args, run_path, ledger, sent, max_requests, refused_now=None):
    """None if another request is allowed, else (kind, reason) for the first limit that forbids it.
    kind: 'halt' ends the run, 'pause' waits for the next tick or day, 'cap' ends this invocation."""
    if (run_path / "STOP").exists():
        return "halt", "STOP file present"
    deadline = getattr(args, "deadline", None)
    if deadline and now_utc() >= deadline:
        return "halt", f"deadline {deadline.isoformat()} passed"
    total, today = ledger.counts()
    if args.total_max is not None and total >= args.total_max:
        return "halt", f"total request limit ({args.total_max}) reached"
    paid = [m for m in args.models if m in PAID]
    if paid:
        cost, worst = spent(run_path, refused_now), max(worst_request_cost(m) for m in paid)
        if cost + worst > args.max_cost:
            return "halt", (f"budget: ${cost:.2f} spent (counting unknowns at worst case) + ${worst:.2f} worst case "
                            f"for the next request would exceed --max-cost ${args.max_cost:.2f}")
    if args.daily_max is not None and today >= args.daily_max:
        return "pause", f"daily request limit ({args.daily_max}) reached for today (US Pacific)"
    if sent >= max_requests:
        return "cap", f"per-invocation request cap ({max_requests}) reached"
    return None


# =============================================================================================== generate
async def _drain(ctx, events):
    """Passing an event stream handler makes pydantic-ai stream the response. Chunks keep arriving while a paid model
    thinks for many minutes, instead of one silent connection that a timeout or the network could cut."""
    async for _ in events:
        pass


def attempts_to_do(args, inputs, records):
    """(jobs, given_up). jobs are the (model, input, sample) attempts to send in this pass."""
    latest = {attempt_key(r): r for r in latest_attempts(records)}
    # An attempt that keeps failing with an error other than overload or rate limit is given up, since resending it
    # would only spend quota. Free models get MAX_FAILS tries. A paid attempt gets one, because it may have been billed.
    # (Old free-model connection errors, logged as 'fail' before they were classed transient, do not count.)
    fails = collections.Counter(
        attempt_key(r) for r in records
        if r["status"] == "api_error" and r.get("error_kind") == "fail"
        and (r["model"] in PAID or not (r.get("error") or "").startswith(("ModelTimeoutError", "ModelConnectionError"))))
    given_up = {job for job, count in fails.items()
                if count >= (1 if job[0] in PAID else MAX_FAILS) and latest[job]["status"] == "api_error"}

    def wanted(job):
        if job in given_up:
            return False
        if job not in latest:
            return True
        return args.retry_errors and latest[job]["status"] == "api_error"

    jobs = [(model, item, sample) for model in args.models for item in inputs for sample in range(args.n)
            if wanted((model, item["input_group"], sample))]
    return jobs, given_up


async def generate(args):
    """One pass over the attempts still to do. Returns dict(sent, outcome, reason). outcome is 'done' (every attempt
    has an answer), 'halt', 'pause' (try again later) or 'incomplete' (some attempts failed or were not reached)."""
    from pydantic_ai import Agent, UsageLimits
    if any(m in PAID for m in args.models):
        check_paid_limits(args)
    keys = load_keys()
    try:
        agents = {m: Agent(model=make_model(m, keys), output_type=str, retries=0, model_settings=dict(SETTINGS))
                  for m in args.models}
    except Exception as e:
        sys.exit(redact(f"cannot set up the models: {type(e).__name__}: {e}", keys))

    run_path = run_dir(args.run)
    if (run_path / "HALTED").exists():
        return dict(sent=0, outcome="halt", reason=(run_path / "HALTED").read_text().strip())
    manifest, ledger = run_path / "manifest.jsonl", Ledger(run_path)
    inputs = load_inputs(args.split)[:args.limit]
    write_config(run_path, args, inputs)
    jobs, given_up = attempts_to_do(args, inputs, read_jsonl(manifest))
    max_requests = len(jobs) if args.max_requests is None else args.max_requests
    total, today = ledger.counts()
    print(f"[{now_utc():%Y-%m-%d %H:%M}Z] {len(jobs)} attempts to do; requests so far: {total} total, {today} today; "
          f"this invocation at most {max_requests}", flush=True)

    sent = 0
    stop = None              # (kind, reason) once a limit or an error says to stop
    halt_error = False       # the stop came from the provider (invalid key, no credit, ...) and is permanent

    async def one_attempt(model, item, sample):
        nonlocal sent, stop, halt_error
        paid = model in PAID
        raw_path = run_path / "raw" / model.replace(":", "_") / f"{item['input_group']}_{sample}.txt"
        seed = attempt_seed(item["input_group"], sample)
        record = dict(model=model, split=args.split, input_group=item["input_group"], smiles=item["smiles"],
                      B=item["B"], X=item["X"], sample=sample, seed=seed, file=str(raw_path.relative_to(run_path)),
                      status=None, error=None)
        t0 = time.time()
        waits = (() if args.stop_on_overload else RETRY_WAITS) + (None,)    # None: the last try, no more resends
        for wait in waits:
            limit = stop or limit_reached(args, run_path, ledger, sent, max_requests,
                                          {model: record.get("resends", 0)})
            if limit:
                stop = limit
                if record["status"] is None:
                    return           # never sent: not logged, and the attempt stays to do
                break

            ledger.record(model, item["input_group"], sample)
            sent += 1
            record["requested_at"] = now_utc().isoformat()
            flag = {"started": False}
            _ATTEMPT.set(flag)
            try:
                result = await agents[model].run(item["prompt"], usage_limits=UsageLimits(request_limit=1),
                                                 model_settings={"seed": seed},
                                                 event_stream_handler=_drain if paid else None)
            except Exception as e:
                kind = error_kind(e, paid=paid, started=flag["started"])
                record.update(status="api_error", error_kind=kind, stream_started=flag["started"],
                              error=redact(f"{type(e).__name__}: {str(e)[:300]}", keys))
                if kind == "halt":
                    stop = ("halt", f"{type(e).__name__}: waiting will not fix it (invalid key, withdrawn model, "
                                    f"no free tier or no credit)")
                    halt_error = True
                    break
                if kind == "daily":
                    stop = ("pause", "daily quota exhausted (Google): wait for the reset at midnight US Pacific")
                    break
                if kind == "transient" and args.stop_on_overload:
                    stop = ("pause", f"{type(e).__name__}: provider overloaded or rate limited, try at the next tick")
                    break
                if wait is None or kind != "transient":
                    break            # logged as api_error, and --retry-errors can run it again
                record["resends"] = record.get("resends", 0) + 1    # refused up front, so not billed
                print(f"[{type(e).__name__}] {model} {item['input_group']}#{sample}: resending in {wait}s", flush=True)
                await asyncio.sleep(wait)
                continue

            # The model answered. Nothing below can turn the answer into an api_error.
            text = result.output or ""
            raw_path.parent.mkdir(parents=True, exist_ok=True)
            raw_path.write_text(text)
            usage, response = result.usage, result.response
            if response.finish_reason == "length":
                status = "truncated"
            else:
                status = "ok" if text.strip() else "empty"
            record.update(status=status, error=None, finish_reason=response.finish_reason,
                          model_version=response.model_name,
                          provider_response_id=getattr(response, "provider_response_id", None),
                          answered_at=now_utc().isoformat(), input_tokens=getattr(usage, "input_tokens", None),
                          output_tokens=getattr(usage, "output_tokens", None))
            break

        record["latency_s"] = round(time.time() - t0, 1)
        with manifest.open("a") as fh:
            fh.write(json.dumps(record) + "\n")
        print(f"[{record['status']:9s}] {model} {item['input_group']}#{sample} {record['latency_s']}s"
              + (f"  {record['error'][:120]}" if record["error"] else ""), flush=True)

    for job in jobs:                                       # one request at a time
        await one_attempt(*job)
        if stop and stop[0] in ("halt", "pause"):
            break
    if halt_error:
        (run_path / "HALTED").write_text(stop[1] + "\n")

    latest = {attempt_key(r): r for r in latest_attempts(read_jsonl(manifest))}
    all_jobs = [(m, item["input_group"], s) for m in args.models for item in inputs for s in range(args.n)]
    if all(job in latest and latest[job]["status"] in ANSWERED for job in all_jobs):
        outcome, reason = "done", "every attempt has an answer"
    elif stop and stop[0] in ("halt", "pause"):
        outcome, reason = stop
    elif not jobs:
        outcome, reason = "halt", (f"nothing left to send: {len(given_up)} attempt(s) given up (failed {MAX_FAILS} "
                                   f"times; a paid attempt that may have been billed: once)")
    else:
        outcome, reason = "incomplete", stop[1] if stop else "some attempts ended in an api_error"
    print(f"sent {sent} request(s); {outcome}: {reason}", flush=True)
    return dict(sent=sent, outcome=outcome, reason=reason)


# =============================================================================================== probe and status
def next_quota_reset():
    """Next midnight US Pacific (when Gemini daily quotas and our daily count reset), plus 2 minutes, in UTC."""
    local = dt.datetime.now(QUOTA_TZ)
    midnight = dt.datetime.combine(local.date() + dt.timedelta(days=1), dt.time(0, 2), tzinfo=QUOTA_TZ)
    return midnight.astimezone(dt.timezone.utc)


def probe(args):
    """Run generate every --interval seconds until every attempt has an answer, then score."""
    if any(m in PAID for m in args.models):
        check_paid_limits(args)
    elif args.total_max is None:
        args.total_max = 150
    run_path = run_dir(args.run)
    state_path = run_path / "state.json"
    state = json.loads(state_path.read_text()) if state_path.exists() else {}
    if "deadline" not in state:                            # fixed at the first probe, so restarts do not move it
        start = now_utc()
        state.update(started=start.isoformat(), deadline=(start + dt.timedelta(days=args.deadline_days)).isoformat())
    args.deadline = dt.datetime.fromisoformat(state["deadline"])
    args.retry_errors, args.stop_on_overload, args.max_requests = True, True, None
    state.update(pid=os.getpid(), status="running",
                 limits=dict(interval_s=args.interval, daily_max=args.daily_max, total_max=args.total_max))
    state_path.write_text(json.dumps(state, indent=1))
    print(f"probe {args.run}: every {args.interval}s, at most {args.daily_max}/day and {args.total_max} in total, "
          f"until {args.deadline.isoformat()}", flush=True)

    while True:
        result = asyncio.run(generate(args))
        state.update(last_tick=now_utc().isoformat(), last_outcome=result["outcome"], last_reason=result["reason"])
        if result["outcome"] in ("done", "halt"):
            state["status"] = "finished" if result["outcome"] == "done" else f"halted: {result['reason']}"
            state_path.write_text(json.dumps(state, indent=1))
            break
        state_path.write_text(json.dumps(state, indent=1))
        wake = time.time() + args.interval
        if result["reason"].startswith("daily"):           # every request before the reset would be refused
            wake = max(wake, next_quota_reset().timestamp())
            print(f"sleeping until the daily reset ({next_quota_reset():%Y-%m-%d %H:%M}Z)", flush=True)
        while time.time() < wake:                         # a STOP file or the deadline ends the wait early
            if (run_path / "STOP").exists() or now_utc() >= args.deadline:
                break
            time.sleep(min(30, max(0.0, wake - time.time())))

    if read_jsonl(run_path / "manifest.jsonl"):
        score(args)       # also when it ended early: unanswered attempts score 0 and the report shows them
    print(f"probe finished: {state['status']}", flush=True)


def status(args):
    run_path = run_dir(args.run)
    state = json.loads((run_path / "state.json").read_text()) if (run_path / "state.json").exists() else {}
    config = json.loads((run_path / "config.json").read_text()) if (run_path / "config.json").exists() else {}
    total, today = Ledger(run_path).counts()
    by_status = collections.Counter(r["status"] for r in latest_attempts(read_jsonl(run_path / "manifest.jsonl")))
    expected = len(config.get("input_groups", [])) * config.get("n", 1) * len(config.get("models", []))
    alive = False
    if state.get("pid"):
        try:
            os.kill(state["pid"], 0)
            alive = state.get("status") == "running"
        except OSError:
            pass
    print(f"run {args.run}: {state.get('status', 'no probe state')}{' (process alive)' if alive else ''}")
    if state:
        print(f"  started {state.get('started')}  deadline {state.get('deadline')}")
        print(f"  last tick {state.get('last_tick')}: {state.get('last_outcome')} - {state.get('last_reason')}")
        limits = state.get("limits", {})
        print(f"  requests: {total}/{limits.get('total_max')} total, {today}/{limits.get('daily_max')} today (US Pacific)")
    else:
        print(f"  requests: {total} total, {today} today")
    answered = sum(by_status[s] for s in ANSWERED)
    print(f"  attempts answered: {answered}/{expected}  ({dict(by_status)})")
    for name in ("STOP", "HALTED"):
        if (run_path / name).exists():
            print(f"  {name}: {(run_path / name).read_text().strip() or 'present'}")


# =============================================================================================== lock and stop
def _cmdline(pid):
    """A process's command line, None if it is not running, or ["<unknown>"] if it cannot be read."""
    try:
        import psutil
        try:
            return psutil.Process(pid).cmdline()
        except (psutil.NoSuchProcess, psutil.ZombieProcess):
            return None
        except psutil.AccessDenied:
            return ["<unknown>"]
    except ImportError:
        pass
    try:                                                   # Linux / WSL without psutil
        return [c.decode(errors="replace") for c in Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0") if c]
    except FileNotFoundError:
        return None
    except OSError:
        return ["<unknown>"]


def _is_ours(pid):
    """Whether pid is a live run_baseline.py generate/probe process other than this one. A process we cannot read is
    assumed ours, so a lock is never skipped (stop still refuses to kill it)."""
    if not pid or pid == os.getpid():
        return False
    cmd = _cmdline(pid)
    if cmd is None:
        return False
    if cmd == ["<unknown>"]:
        return True
    return any(c.endswith("run_baseline.py") for c in cmd) and ("generate" in cmd or "probe" in cmd)


_LOCKS = {}                                                # run.lock files held for the life of the process


def lock(run_path):
    """One process per run, because two would each pass the request and budget checks before the other records.
    Uses an OS file lock on <run>/run.lock (released by the OS however the process dies) and writes <run>/run.pid for
    stop. A process started before run.lock existed is caught by the pid in state.json."""
    run_path.mkdir(parents=True, exist_ok=True)
    if str(run_path) in _LOCKS:                            # this process already holds it
        return
    in_use = (f"run {run_path.name} is already in use (python baseline/run_baseline.py stop --run {run_path.name} "
              f"to end it)")
    fh = open(run_path / "run.lock", "a+")
    try:
        if os.name == "nt":
            import msvcrt
            fh.seek(0)
            msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        fh.close()
        sys.exit(in_use)
    state_path = run_path / "state.json"
    old_pid = json.loads(state_path.read_text()).get("pid") if state_path.exists() else None
    if _is_ours(old_pid):
        fh.close()
        sys.exit(f"{in_use}: process {old_pid}")
    _LOCKS[str(run_path)] = fh
    pid_path = run_path / "run.pid"
    pid_path.write_text(str(os.getpid()))
    atexit.register(lambda: pid_path.exists() and pid_path.read_text().strip() == str(os.getpid())
                    and pid_path.unlink())
    if hasattr(signal, "SIGTERM"):
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(143))   # so atexit runs on kill / stop


def _run_pids(run_path):
    """Process ids recorded in a run (run.pid, and state.json for probe)."""
    pids = []
    for name in ("run.pid", "state.json"):
        path = run_path / name
        if not path.exists():
            continue
        text = path.read_text()
        try:
            pids.append(int(json.loads(text).get("pid") or 0) if name == "state.json" else int(text.strip() or 0))
        except ValueError:
            continue
    return pids


def stop(args):
    """Write STOP in the run(s) and end their processes: SIGTERM, then SIGKILL after 10 s. An answer being streamed is
    cut off. What the provider generated so far may be billed, and the budget counts it at the worst case."""
    runs = [run_dir(args.run)] if args.run else [p for p in (HERE / "runs").iterdir() if p.is_dir()]
    stop_note = lambda: f"stop command {now_utc().isoformat()}\n"
    identifiable = lambda pid: _is_ours(pid) and _cmdline(pid) != ["<unknown>"]   # never kill what we cannot identify
    pids = set()
    for run_path in runs:
        for pid in _run_pids(run_path):
            if pid and identifiable(pid):
                pids.add(pid)
                (run_path / "STOP").write_text(stop_note())
        if args.run:
            (run_path / "STOP").write_text(stop_note())
    if args.all:
        try:
            import psutil
            every = psutil.pids()
        except ImportError:
            every = [int(p) for p in os.listdir("/proc") if p.isdigit()] if os.path.isdir("/proc") else []
        pids |= {p for p in every if identifiable(p)}

    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass
    t0 = time.time()
    while time.time() - t0 < 10 and any(_is_ours(p) for p in pids):
        time.sleep(0.2)
    for pid in [p for p in pids if _is_ours(p)]:
        try:
            os.kill(pid, getattr(signal, "SIGKILL", signal.SIGTERM))
        except OSError:
            pass
    time.sleep(0.2)
    left = [p for p in pids if _is_ours(p)]
    print(f"stopped {len(pids) - len(left)} process(es){': ' + str(sorted(pids)) if pids else ''}"
          + (f"; STILL ALIVE: {left}" if left else "") + ". STOP written: remove <run>/STOP before restarting.")
    return not left


# =============================================================================================== score
FENCE = re.compile(r"```[^\n]*\n(.*?)```", re.S)


def extract(text):
    """Returns (the first fenced block, or the whole text if there is none) and whether a fence was found."""
    match = FENCE.search(text)
    return (match.group(1) if match else text).strip("\n").rstrip() + "\n", bool(match)


_EVALUATOR = None                                          # one per worker process


def _score(job):
    global _EVALUATOR
    import evaluate as E
    if _EVALUATOR is None:
        _EVALUATOR = E.Evaluator()
    record, text, match_structures = job
    row = dict(record)
    if record["status"] != "ok":
        row.update(valid=False, reward=0.0, strict_reward=0.0, strict_parse=0.0, fenced=False,
                   fail_checks=[record["status"]])
        return row
    strict = text.strip() + "\n"
    body, fenced = extract(text)
    strict_report = _EVALUATOR.checker.check(strict, record["smiles"], record["B"], record["X"])
    full_report = _EVALUATOR.check(body, record["smiles"], record["B"], record["X"], match_structures=match_structures)
    row.update(E.flatten(full_report))
    row.update(fenced=fenced, strict_reward=strict_report["reward"],
               strict_parse=strict_report["rewards"]["parse_only"],
               fail_checks=[f"{c['group']}.{c['name']}" for c in full_report["checks"]
                            if (c["hard"] and not c["passed"]) or c["severe"]],
               feedback=[f for f in full_report["feedback"] if not f.startswith("OK")])
    return row


def score(args):
    """Score every attempt the run's config.json defines. Attempts never sent are scored as 'not_attempted' (0), so a
    partial run cannot look better than it is."""
    run_path = run_dir(args.run)
    records = {attempt_key(r): r for r in latest_attempts(read_jsonl(run_path / "manifest.jsonl"))}
    if (run_path / "config.json").exists():
        config = json.loads((run_path / "config.json").read_text())
        meta = {i["input_group"]: i for i in load_inputs(config["split"])}
        for model in config["models"]:
            for group in config["input_groups"]:
                for sample in range(config["n"]):
                    if (model, group, sample) not in records:
                        i = meta[group]
                        records[(model, group, sample)] = dict(
                            model=model, split=config["split"], input_group=group, smiles=i["smiles"], B=i["B"],
                            X=i["X"], sample=sample, status="not_attempted", error=None)
    records = list(records.values())
    if not records:
        sys.exit(f"nothing to score: {run_path / 'manifest.jsonl'} is empty")
    jobs = [(r, (run_path / r["file"]).read_text() if r["status"] == "ok" else "",
             getattr(args, "match_structures", False)) for r in records]
    with Pool(getattr(args, "nproc", 8)) as pool:
        rows = pool.map(_score, jobs, chunksize=1)
    with open(run_path / "rows.jsonl", "w") as fh:
        for row in rows:
            fh.write(json.dumps(row) + "\n")
    print(f"scored {len(rows)} attempts -> {run_path / 'rows.jsonl'}")
    report(args)


# =============================================================================================== report
def mean(xs):
    return sum(xs) / len(xs) if xs else None


def median(xs):
    xs = sorted(x for x in xs if x is not None)
    if not xs:
        return None
    half = len(xs) // 2
    return xs[half] if len(xs) % 2 else (xs[half - 1] + xs[half]) / 2


def wilson(k, n, z=1.96):
    """95% Wilson confidence interval for k successes out of n."""
    if not n:
        return (None, None)
    p, denom = k / n, 1 + z * z / n
    center = (p + z * z / (2 * n)) / denom
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return (max(0.0, center - half), min(1.0, center + half))


GROUPS = ("file", "chemistry", "framework", "inorganic", "molecular", "sterics", "packing")


def model_stats(rows):
    import evaluate as E
    n = len(rows)
    n_valid = sum(bool(r["valid"]) for r in rows)
    valid_by_input = collections.defaultdict(list)
    for r in rows:
        valid_by_input[r["input_group"]].append(bool(r["valid"]))
    failures = collections.Counter(c for r in rows if not r["valid"] for c in r.get("fail_checks", []))
    ok_rows = [r for r in rows if r["status"] == "ok"]
    answered = [r for r in rows if r["status"] in ANSWERED]
    times = sorted(r["answered_at"] for r in answered if r.get("answered_at"))
    stats = dict(
        n_attempts=n, n_inputs=len(valid_by_input), n_answered=len(answered),
        statuses=dict(collections.Counter(r["status"] for r in rows)),
        api_error_rate=mean([r["status"] in ("api_error", "not_attempted") for r in rows]),
        truncated_rate=mean([r["status"] == "truncated" for r in rows]),
        fenced_rate=mean([r["fenced"] for r in ok_rows]),
        parse_rate_strict=mean([r["strict_parse"] for r in rows]),
        parse_rate=mean([r.get("rewards.parse_only", 0.0) or 0.0 for r in rows]),
        valid_rate=n_valid / n if n else None, n_valid=n_valid, valid_ci95=wilson(n_valid, n),
        pass_at_k=mean([any(v) for v in valid_by_input.values()]),
        mean_reward=mean([r["reward"] for r in rows]),
        mean_reward_strict=mean([r["strict_reward"] for r in rows]),
        groups={g: mean([r.get(f"group.{g}") or 0.0 for r in rows]) for g in GROUPS},
        top_failures=failures.most_common(10),
        model_versions=dict(collections.Counter(r.get("model_version") for r in answered)),
        answered_between=[times[0], times[-1]] if times else None,
        output_tokens_median=median([r.get("output_tokens") for r in answered]),
    )
    # evaluate.summarize: agreement with experiment and distribution shift (needs at least one parsed answer)
    scored = [r for r in rows if "input.smiles" in r]
    if scored:
        stats["evaluate_summary"] = E.summarize(scored)
    return stats


def fmt(x, pct=False):
    if x is None:
        return "-"
    return f"{100 * x:.1f}%" if pct else f"{x:.3f}"


def report(args):
    run_path = run_dir(args.run)
    rows = read_jsonl(run_path / "rows.jsonl")
    if not rows:
        sys.exit(f"no scored rows: run `score --run {args.run}` first")
    config = json.loads((run_path / "config.json").read_text()) if (run_path / "config.json").exists() else {}
    rows_by_model = collections.defaultdict(list)
    for r in rows:
        rows_by_model[r["model"]].append(r)
    stats = {model: model_stats(model_rows) for model, model_rows in rows_by_model.items()}
    (run_path / "summary.json").write_text(json.dumps(stats, indent=1, default=str))

    lines = [f"# One-shot baseline: run `{args.run}`", ""]
    if config:
        lines += [f"Split `{config['split']}`: {len(config['input_groups'])} inputs x {config['n']} sample(s). "
                  f"Settings: {config['settings']}, temperature {config['temperature']}, seed per attempt. "
                  f"Checker {config['checker_version']}.",
                  "Attempts with no answer (API error, never sent) count as invalid with reward 0.", ""]

    cols = ["attempts", "answered", "no answer", "truncated", "fenced", "parse (strict)", "parse", "valid",
            "valid [95% CI]", "pass@k", "reward", "reward (strict)"]
    lines += ["| model | " + " | ".join(cols) + " |", "|" + "---|" * (len(cols) + 1)]
    for model, s in stats.items():
        lo, hi = s["valid_ci95"]
        cells = [s["n_attempts"], s["n_answered"], fmt(s["api_error_rate"], 1), fmt(s["truncated_rate"], 1),
                 fmt(s["fenced_rate"], 1), fmt(s["parse_rate_strict"], 1), fmt(s["parse_rate"], 1),
                 f"{s['n_valid']}/{s['n_attempts']}", f"{fmt(s['valid_rate'], 1)} [{fmt(lo, 1)}, {fmt(hi, 1)}]",
                 fmt(s["pass_at_k"], 1), fmt(s["mean_reward"]), fmt(s["mean_reward_strict"])]
        lines.append(f"| {model} | " + " | ".join(str(c) for c in cells) + " |")

    lines += ["", "## Mean reward-group scores (unevaluated = 0)", "", "| model | " + " | ".join(GROUPS) + " |",
              "|" + "---|" * (len(GROUPS) + 1)]
    for model, s in stats.items():
        lines.append(f"| {model} | " + " | ".join(fmt(s["groups"][g]) for g in GROUPS) + " |")

    lines += ["", "## Most common hard / severe failures (invalid attempts)", ""]
    for model, s in stats.items():
        lines.append(f"**{model}**: " + (", ".join(f"`{c}` x{k}" for c, k in s["top_failures"]) or "none"))
        lines.append("")

    lines += ["## Provenance", ""]
    for model, s in stats.items():
        lines.append(f"**{model}**: statuses {s['statuses']}; model versions {s['model_versions']}; answers between "
                     f"{s['answered_between']}; median output tokens (incl. thinking) {s['output_tokens_median']}")
    (run_path / "report.md").write_text("\n".join(lines) + "\n")
    print("\n".join(lines))


# =============================================================================================== command line
def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    gen = sub.add_parser("generate")
    prb = sub.add_parser("probe")
    for p in (gen, prb):
        p.add_argument("--models", nargs="+", required=True,
                       help="google:<model id>, or gpt-5.6-sol / claude-sonnet-5-5 with --allow-paid")
        p.add_argument("--allow-paid", action="store_true", help="allow models billed per token")
        p.add_argument("--split", choices=list(SPLIT_FILES), default="validation")
        p.add_argument("--n", type=int, default=1, help="samples per input")
        p.add_argument("--limit", type=int, help="only the first N inputs (smoke tests)")
        p.add_argument("--daily-max", type=int, help="requests per day (US Pacific), across invocations")
        p.add_argument("--total-max", type=int, help="requests for the whole run, across invocations (probe: 150 "
                                                      "for free models, and paid models must set it)")
        p.add_argument("--max-cost", type=float, help="USD budget for the whole run (required for paid models)")
    gen.add_argument("--max-requests", type=int, help="hard cap on requests sent by this invocation (default: one "
                                                      "per attempt). Resends use the same budget")
    gen.add_argument("--retry-errors", action="store_true",
                     help="run attempts that ended in an API error again (e.g. after a daily quota reset)")
    gen.add_argument("--stop-on-overload", action="store_true", help="stop at the first overload / rate limit")
    prb.add_argument("--interval", type=float, default=5400, help="seconds between ticks")
    prb.add_argument("--deadline-days", type=float, default=3, help="no requests after this many days from the "
                                                                    "first probe")
    prb.set_defaults(daily_max=40)
    scr = sub.add_parser("score")
    scr.add_argument("--nproc", type=int, default=8)
    scr.add_argument("--match-structures", action="store_true",
                     help="heavy-atom match against the reference POSCARs (needs sft_data/<split>_data/)")
    rep = sub.add_parser("report")
    sts = sub.add_parser("status")
    stp = sub.add_parser("stop", help="write STOP and kill the run's process (--all: every run_baseline process)")
    for p in (gen, prb, scr, rep, sts):
        p.add_argument("--run", required=True)
    stp.add_argument("--run")
    stp.add_argument("--all", action="store_true")
    args = parser.parse_args()

    if args.cmd == "stop":
        if not (args.run or args.all):
            sys.exit("stop needs --run R or --all")
        sys.exit(0 if stop(args) else 1)
    if args.cmd in ("generate", "probe"):
        lock(run_dir(args.run))
    if args.cmd == "generate":
        result = asyncio.run(generate(args))
        sys.exit(0 if result["outcome"] in ("done", "incomplete", "pause") else 2)
    commands = {"probe": probe, "score": score, "status": status, "report": report}
    commands[args.cmd](args)


if __name__ == "__main__":
    main()
