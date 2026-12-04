#!/usr/bin/env python
"""Rebuild the report's tables, statistics and results figure from the saved run databases (offline, no API key).

Every saved answer is re-scored with sft_data/checker.py. Run from the repository root:
    python experiments/perovskite-rsi/reproduce_report.py
Writes repro/results.png. Takes a few minutes.
"""
import json
import os
import re
import sqlite3
import sys
from concurrent.futures import ProcessPoolExecutor

import matplotlib
import numpy as np
from scipy import stats

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
sys.path.insert(0, os.path.join(ROOT, "sft_data"))
from checker import Checker  # noqa: E402

RUNS = {
    "sonnet": "experiments/perovskite-rsi/perovskite-rsi.db",
    "terra-tools": "experiments/perovskite-rsi/terra-tools/perovskite-rsi.db",
    "terra-notools": "experiments/perovskite-rsi/terra-notools/perovskite-rsi.db",
    "qwen": "runs/perovskite-local/perovskite-rsi.db",
    "luna": "runs/perovskite-openai/perovskite-rsi.db",
}
GROUPS = ["Chemistry", "Framework", "Inorganic", "Molecular", "Sterics", "Packing"]
_checker = None


def poscar_of(label):
    """The POSCAR text the grader saw (same steps as extractPoscar in perovskite-grader.js)."""
    text = (label or "").strip()
    fenced = re.search(r"```[a-zA-Z]*\n([\s\S]*?)```", text)
    if fenced:
        text = fenced.group(1).strip()
    if "\n" not in text and "\\n" in text:
        text = text.replace("\\n", "\n")
    return text


def score(job):
    global _checker
    text, smiles, b, x = job
    if not text:
        return 0.0, False
    if _checker is None:
        _checker = Checker(os.path.join(ROOT, "sft_data", "checker_calibration.json"))
    report = _checker.check(text, smiles, b, x)
    return float(report["reward"]), bool(report["valid"])


def load(path, pool):
    db = sqlite3.connect(f"file:{os.path.join(ROOT, path)}?mode=ro", uri=True)
    rows = db.execute(
        "select h.epoch, v.is_candidate, d.split, h.row_id, d.payload_json, h.predicted_label, h.rubric_score, "
        "h.rubric_total, h.rubric_dock_json from row_history h "
        "join taxonomy_version v on v.id = h.taxonomy_version_id join dataset_row d on d.id = h.row_id "
        "order by h.created_at"
    ).fetchall()
    # An interrupted attempt at an epoch leaves earlier answers behind; the later answer is the one that counted.
    rows = list({(r[0], r[1], r[2], r[3]): r for r in rows}.values())
    jobs = []
    for r in rows:
        p = json.loads(r[4])
        jobs.append((poscar_of(r[5]), p["smiles"], p["B"], p["X"]))
    out = []
    for r, job, (reward, valid) in zip(rows, jobs, pool.map(score, jobs, chunksize=4)):
        out.append(dict(epoch=r[0], holdout=bool(r[1]) and r[2] == "holdout", train=not r[1], row=r[3],
                        smiles=job[1], B=job[2], X=job[3], saved=r[6] / r[7], reward=reward, valid=valid,
                        dock=json.loads(r[8] or "[]")))
    epochs = {e: dict(accepted=s == "accepted", gate=json.loads(m or "{}").get("continuousAccuracy"))
              for e, s, m in db.execute("select epoch, status, metrics_json from epoch")}
    calls = {}
    for e, message in db.execute("select epoch, message from run_log"):
        found = re.search(r"(\d+) student tool call", message)
        if found:
            calls[e] = calls.get(e, 0) + int(found.group(1))
    words = {e: (len(json.loads(j)), sum(len(rule["text"].split()) for rule in json.loads(j)))
             for e, j in db.execute("select epoch, rules_json from taxonomy_version where accepted = 1")}
    db.close()
    return dict(rows=out, epochs=epochs, calls=calls, words=words)


def pick(run, epoch, kind):
    return [r for r in run["rows"] if r["epoch"] == epoch and r[kind]]


def mean(rows, key="reward"):
    return float(np.mean([r[key] for r in rows]))


def boot_se(rows):
    """Bootstrap standard error of the mean over rows (closed form of the infinite-resample limit)."""
    v = np.array([r["reward"] for r in rows])
    return float(v.std(ddof=0) / np.sqrt(len(v)))


def zeros(rows):
    return sum(r["reward"] == 0 for r in rows)


def nvalid(rows):
    return sum(r["valid"] for r in rows)


def main():
    with ProcessPoolExecutor() as pool:
        runs = {name: load(path, pool) for name, path in RUNS.items()}

    every = [r for run in runs.values() for r in run["rows"]]
    print(f"re-scored {len(every)} saved answers; largest difference from saved reward: "
          f"{max(abs(r['reward'] - r['saved']) for r in every):.4f}")

    print("\n== No-rules baseline (epoch 1 pool rows)")
    for name, run in runs.items():
        t = pick(run, 1, "train")
        print(f"{name:14} n={len(t)} mean {mean(t):.3f} (bootstrap SE {boot_se(t):.3f})  score 0: {zeros(t)}  valid: {nvalid(t)}")

    s = runs["sonnet"]
    first = {r["row"]: r for r in pick(s, 1, "train")}
    later = {}
    for e in (20, 21, 22, 23):
        later.update({r["row"]: r for r in pick(s, e, "train") if r["row"] in first})
    before = [first[k] for k in later]
    after = list(later.values())
    print(f"Sonnet rows sampled again in epochs 20-23: n={len(later)} mean {mean(before):.3f} -> {mean(after):.3f}, "
          f"score 0: {zeros(before)} -> {zeros(after)}")

    print("\n== Sonnet main result (holdout)")
    for e in (1, 22):
        h = pick(s, e, "holdout")
        n, w = s["words"][e]
        print(f"epoch {e:>2}: mean {mean(h):.3f} (SE {boot_se(h):.3f}) valid {nvalid(h)}/12 "
              f"file-gate failures {zeros(h)}/12 rules {n} ({w} words)")
    print("accepted epochs (holdout): " + ", ".join(
        f"{e}: {mean(pick(s, e, 'holdout')):.3f}" for e in sorted(s["epochs"]) if s["epochs"][e]["accepted"]))

    print("\n== Sonnet outcomes on the 24 training rows")
    for e in (1, 4, 14, 22):
        t = pick(s, e, "train")
        print(f"epoch {e:>2}: score 0 {zeros(t)}  invalid {len(t) - zeros(t) - nvalid(t)}  valid {nvalid(t)}")

    for title, passed_only in (("per holdout row that passed the file gate", True),
                               ("averaged over all 12 holdout rows (file-gate failures count as 0 lost)", False)):
        print(f"\n== Sonnet mean points lost {title}")
        print("epoch " + " ".join(f"{g:>10}" for g in GROUPS))
        for e in (1, 4, 6, 14, 22):
            h = pick(s, e, "holdout")
            if passed_only:
                h = [r for r in h if r["reward"] > 0]
            lost = [np.mean([sum(d["points"] for d in r["dock"] if d["criterion"].startswith(g))
                             if r["reward"] > 0 else 0 for r in h]) for g in GROUPS]
            print(f"{e:>5} " + " ".join(f"{v:>10.1f}" for v in lost))

    print("\n== Sonnet per-input holdout reward (epoch 1 -> 22)")
    end = {r["row"]: r for r in pick(s, 22, "holdout")}
    for r in pick(s, 1, "holdout"):
        print(f"{r['smiles']:40} {r['B']:>2} {r['X']:>2}  {r['reward']:.3f} -> {end[r['row']]['reward']:.3f}")

    print("\n== Terra tools ablation")
    late = {}
    for name in ("terra-tools", "terra-notools"):
        run = runs[name]
        accepted = [e for e in sorted(run["epochs"]) if run["epochs"][e]["accepted"]]
        h = {e: pick(run, e, "holdout") for e in run["epochs"]}
        lr = [mean(h[e]) for e in accepted if e >= 41]
        lv = [nvalid(h[e]) for e in accepted if e >= 41]
        fails = sum(zeros(v) for v in h.values())
        total = sum(len(v) for v in h.values())
        late[name] = (lr, lv, fails, total, mean(h[50]))
        print(f"{name}: accepted {len(accepted)}/{len(run['epochs'])}; first accepted {mean(h[accepted[0]]):.3f}; "
              f"best accepted {max(mean(h[e]) for e in accepted):.3f}; late {np.mean(lr):.3f} +/- {np.std(lr, ddof=1):.3f}; "
              f"late valid {np.mean(lv):.1f} +/- {np.std(lv, ddof=1):.1f}; final {mean(h[50]):.3f}; "
              f"file-gate failures {fails}/{total}; student tool calls {sum(run['calls'].values())}")
    a, b = late["terra-tools"], late["terra-notools"]
    print(f"late valid: Welch p={stats.ttest_ind(a[1], b[1], equal_var=False).pvalue:.3f}  "
          f"Mann-Whitney p={stats.mannwhitneyu(a[1], b[1]).pvalue:.3f}")
    print(f"file-gate failures: Fisher exact p={stats.fisher_exact([[a[2], a[3] - a[2]], [b[2], b[3] - b[2]]]).pvalue:.3f}")
    print(f"late reward: difference {np.mean(b[0]) - np.mean(a[0]):.3f}, Welch p={stats.ttest_ind(a[0], b[0], equal_var=False).pvalue:.4f}")
    print(f"final reward difference: {b[4] - a[4]:.3f}")

    print("\n== Terra by 10-epoch block (accepted epochs; tool calls over all epochs)")
    for lo in range(1, 50, 10):
        cells = []
        for name in ("terra-tools", "terra-notools"):
            run = runs[name]
            es = [e for e in range(lo, lo + 10) if run["epochs"][e]["accepted"]]
            cells.append(f"{name}: holdout {np.mean([mean(pick(run, e, 'holdout')) for e in es]):.3f} "
                         f"valid {np.mean([nvalid(pick(run, e, 'holdout')) for e in es]):.1f}")
        calls = sum(runs["terra-tools"]["calls"].get(e, 0) for e in range(lo, lo + 10))
        print(f"{lo:>2}-{lo + 9:<2} {cells[0]} calls {calls:>3} | {cells[1]}")

    print("\n== Best gate-set score")
    for name, run in runs.items():
        gates = [v["gate"] for v in run["epochs"].values() if v["gate"] is not None]
        print(f"{name:14} {max(gates):.3f} over {len(run['epochs'])} epochs")

    figure(runs)


def figure(runs):
    fig, (left, right) = plt.subplots(1, 2, figsize=(11, 3.6), sharey=True)
    s = runs["sonnet"]
    es = sorted(s["epochs"])
    acc = [e for e in es if s["epochs"][e]["accepted"]]
    rej = [e for e in es if not s["epochs"][e]["accepted"]]
    left.plot(acc, [mean(pick(s, e, "holdout")) for e in acc], "o-", label="accepted")
    left.plot(rej, [mean(pick(s, e, "holdout")) for e in rej], "o", mfc="none", label="rejected")
    left.set(title="(a) Sonnet 5.5", xlabel="epoch", ylabel="holdout reward")
    for name, label in (("terra-tools", "tools"), ("terra-notools", "no tools")):
        run = runs[name]
        es = sorted(run["epochs"])
        current, series = None, []
        for e in es:
            if run["epochs"][e]["accepted"]:
                current = mean(pick(run, e, "holdout"))
            series.append(current)
        trail = [np.mean(series[max(0, i - 4): i + 1]) for i in range(len(series))]
        line, = right.plot(es, trail, label=label)
        right.plot(es, series, ".", color=line.get_color(), alpha=0.5)
    right.set(title="(b) GPT-6.1 Terra", xlabel="epoch")
    left.legend()
    right.legend()
    fig.tight_layout()
    os.makedirs(os.path.join(ROOT, "repro"), exist_ok=True)
    out = os.path.join(ROOT, "repro", "results.png")
    fig.savefig(out, dpi=200)
    print(f"\nwrote {out}")


if __name__ == "__main__":
    main()
