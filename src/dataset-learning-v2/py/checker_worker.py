#!/usr/bin/env python
"""Persistent worker around sft_data/checker.py for the code-rubric grader.

Protocol: one JSON object per stdin line, one JSON object per stdout line.
  request   {"id": <any>, "poscar": "<text>", "smiles": "...", "B": "Pb", "X": "I"}
  response  {"id": <same>, "ok": true, "reward": 0..1, "valid": bool,
             "gate": {"passed": bool, "reason": "..."},
             "groups": {group: 0..1|null}, "reasons": {group: [messages]},
             "penalty": "...", "n_hard_failures": int, "n_severe": int}
            {"id": <same>, "ok": false, "error": "..."}   (checker crashed on this input)

The checker is imported once (pymatgen / rdkit are slow to import); each request
is then about 0.3 s. Anything the checker prints goes to stderr so stdout stays
a clean JSON-lines channel.
"""

import contextlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SFT_DIR = os.environ.get("SFT_DIR") or os.path.abspath(os.path.join(HERE, "..", "..", "..", "sft_data"))
sys.path.insert(0, SFT_DIR)

with contextlib.redirect_stdout(sys.stderr):
    from checker import Checker  # noqa: E402

MAX_MESSAGES_PER_GROUP = 4
MAX_MESSAGE_CHARS = 240


def summarize(report):
    groups = report.get("groups") or {}
    reasons = {}
    for check in report.get("checks") or []:
        score = check.get("score")
        if check.get("passed") and (score is None or score >= 0.999):
            continue
        g = check.get("group")
        msg = (check.get("message") or check.get("name") or "").strip()
        if not g or not msg:
            continue
        tag = "severe" if check.get("severe") else ("hard" if check.get("hard") else "soft")
        reasons.setdefault(g, []).append(f"[{tag}] {msg}"[:MAX_MESSAGE_CHARS])
    reasons = {g: m[:MAX_MESSAGES_PER_GROUP] for g, m in reasons.items()}

    rewards = report.get("rewards") or {}
    gate_passed = (rewards.get("parse_only") or 0) > 0
    out = {
        "ok": True,
        "reward": float(report.get("reward") or 0.0),
        "valid": bool(report.get("valid")),
        "gate": {"passed": gate_passed},
        "groups": {g: (None if v is None else float(v)) for g, v in groups.items()},
        "reasons": reasons,
        "n_hard_failures": int(report.get("n_hard_failures") or 0),
        "n_severe": int(report.get("n_severe") or 0),
    }
    if not gate_passed:
        out["gate"]["reason"] = "; ".join(reasons.get("file", [])) or "file gate failed (not a readable POSCAR)"
    elif not out["valid"]:
        out["penalty"] = (
            f"structure is invalid ({out['n_hard_failures']} hard failure(s), "
            f"{out['n_severe']} severe violation(s)), so the reward is halved"
        )
    return out


def main():
    checker = Checker()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            with contextlib.redirect_stdout(sys.stderr):
                report = checker.check(req.get("poscar") or "", req["smiles"], req["B"], req["X"])
            resp = summarize(report)
        except Exception as exc:  # noqa: BLE001 - report per-request, keep serving
            resp = {"ok": False, "error": f"{type(exc).__name__}: {exc}"[:400]}
        resp["id"] = req_id
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
