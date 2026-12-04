#!/usr/bin/env python
"""Re-score the saved holdout structures of the Sonnet 5.5 run with checker.py (offline, no API key).

Run from the repository root: python experiments/perovskite-rsi/reproduce_headline.py
"""
import csv
import os
import sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "sft_data"))
from checker import Checker  # noqa: E402

checker = Checker(os.path.join(ROOT, "sft_data", "checker_calibration.json"))
with open(os.path.join(ROOT, "finalreps", "index.csv"), encoding="utf-8-sig") as fh:
    rows = list(csv.DictReader(fh))

for epoch in ("1", "22"):
    holdout = [r for r in rows if r["epoch"] == epoch and r["split"] == "holdout"]
    rewards, valid, gate_failures = [], 0, 0
    for r in holdout:
        if not r["file"]:  # empty or cut-off reply: no POSCAR, reward 0
            rewards.append(0.0)
            gate_failures += 1
            continue
        path = os.path.join(ROOT, "finalreps", r["file"])
        if not os.path.exists(path):
            sys.exit(f"missing structure file: {path}")
        report = checker.check(path, r["smiles"], r["B"], r["X"])
        rewards.append(report["reward"])
        valid += bool(report["valid"])
        gate_failures += report["reward"] == 0
    n = len(holdout)
    print(f"epoch {epoch:>2}: holdout mean reward {sum(rewards) / n:.3f}   "
          f"valid {valid}/{n}   zero-score {gate_failures}/{n}")
