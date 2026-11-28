#!/usr/bin/env python
"""Run one AI-written rule program (see programs.js / py-programs.js).

stdin   {"mode": "test"|"call", "code": "...", "tests": "...", "args": {...}}
stdout  {"ok": true, "output": "..."}               mode call: main(args), as text
        {"ok": true}                                mode test: every assert passed
        {"ok": false, "error": "<traceback>"}
        plus "stdout": whatever the program printed (clipped)

The code and tests are written to program.py / tests.py in the working
directory (a fresh temp dir) so tracebacks show the failing source lines.
"""

import contextlib
import io
import json
import sys
import traceback

MAX_OUTPUT_CHARS = 8000
MAX_STDOUT_CHARS = 2000


def clip(text, limit):
    return text if len(text) <= limit else text[:limit] + f"\n... [clipped {len(text) - limit} chars]"


def run_file(path, source, namespace):
    with open(path, "w") as f:
        f.write(source)
    exec(compile(source, path, "exec"), namespace)


def main():
    req = json.load(sys.stdin)
    buf = io.StringIO()
    try:
        ns = {"__name__": "program"}
        with contextlib.redirect_stdout(buf):
            run_file("program.py", req.get("code") or "", ns)
            if not callable(ns.get("main")):
                raise NameError("the program must define main(args)")
            if req.get("mode") == "test":
                run_file("tests.py", req.get("tests") or "", ns)
                out = {"ok": True}
            else:
                result = ns["main"](req.get("args") or {})
                text = result if isinstance(result, str) else json.dumps(result, default=str)
                out = {"ok": True, "output": clip(text, MAX_OUTPUT_CHARS)}
    except BaseException:  # noqa: BLE001 - SystemExit too: report, never crash the harness
        out = {"ok": False, "error": clip(traceback.format_exc(limit=10), MAX_OUTPUT_CHARS)}
    printed = buf.getvalue()
    if printed:
        out["stdout"] = clip(printed, MAX_STDOUT_CHARS)
    sys.stdout.write(json.dumps(out) + "\n")


if __name__ == "__main__":
    main()
