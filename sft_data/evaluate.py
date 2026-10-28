#!/usr/bin/env python
"""evaluate.py - agreement of generated structures with experiment (never part of the reward or the feedback).

checker.py grades a structure without reading any experimental structure. This module compares it with the
experimental structures of the same input and aggregates over data sets. It reads evaluation_refs.json: the
descriptors of every curated structure (all splits) as checker.py measures them, and the evaluation tolerances.
Build it with `python evaluate.py build-refs` after `python checker.py calibrate`; an Evaluator refuses references made
with another checker calibration.

Per structure: Evaluator.check = the checker report + report["evaluation"] + report["rewards"]["oracle"]
  evaluation  agreement with the closest experimental structure for the same input (all members of its
              input_group), per descriptor as a score and a signed error, grouped by how the reward constrains it
              (fixed a priori, DESCRIPTOR_TIERS):
                bounded   a reward check puts a class-level band on it: mean B-X, angle variance
                indirect  reward checks constrain it only through other quantities: layer spacing, area and volume
                          per B (contacts bound them from below, density and voids from above, B-X geometry in the
                          plane); mean B-X-B, octahedral tilt and rotation, in-plane B...B...B shear (X...X contacts
                          stop folding below ~130 deg, B-X lengths and angle variance)
                free      no reward check constrains it: ammonium depth, N...X contacts, molecular tilt, the offset
                          between adjacent layers, and the heavy-atom structure match (MATCH_WEIGHT of the score)
              The band of a bounded quantity is far wider than the evaluation tolerance (e.g. Pb-I 2.97-3.56 A vs
              +-0.02 A for the mean), so moving towards the experimental value inside the band is not rewarded.
              Tolerances: full credit within the spread of one phase measured more than once (p90 over same-phase
              pairs), zero credit at the spread between different phases of one input (p90, at least 3x the
              full-credit limit); train pairs only. A file that fails the gate scores 0.
  oracle      control reward: (1 - ORACLE_WEIGHT) x structural + ORACLE_WEIGHT x evaluation score (halved if invalid);
              ground-truth geometry as reward, an upper bound. Inputs without references keep the structural reward.

Per data set: rows from flatten(report), one per generated structure (e.g. one JSONL file per RSI iteration)
  summarize(rows)        validity, rewards (every variant), reward-group scores, evaluation scores by descriptor tier
                         and the median signed error per descriptor (a positive layer-spacing / volume bias means
                         inflated cells), over all structures and over valid structures only (agreement with
                         experiment inside the reward bands), and distribution_shift over the valid structures
  distribution_shift(rows)
                         generated vs experimental distribution of each descriptor that does not scale with the spacer
                         (INTENSIVE), over the same inputs: Wasserstein-1 distance in the descriptor's unit and medians.
                         Independent of which phase of an input was meant (no closest-member choice)
  homolog_trends(rows)   homologous spacer series - spacers that are the same apart from the number of CH2 units in
                         their open chains, with the same B and X, >= 3 chain lengths. A descriptor (default: layer
                         spacing) against the number of CH2: slope and intercept, generated vs experimental, Spearman
                         rank correlation (does it grow with the chain at all?) and the error per input against the
                         closest experimental member of its input group. No reward check involves chain length.

CLI
  python evaluate.py build-refs [--nproc N]      # evaluation_refs.json from metadata.csv + every <split>_data/
  python evaluate.py check gen.vasp --smiles 'CCCC[NH3+]' --B Pb --X I [--exclude ID ...] [--json report.json]
  python evaluate.py summary rows.jsonl [--split train|validation|test]
  python evaluate.py trends rows.jsonl [--descriptor layer_spacing] [--split train|validation|test] [--include-invalid]
  python evaluate.py trends --reference          # the experimental structures themselves (generated = experiment)
Python
  from evaluate import Evaluator, flatten
  report = Evaluator().check(poscar_text_or_path, smiles, B, X)          # + report["evaluation"], rewards["oracle"]
  r = Evaluator().reward(poscar_text_or_path, smiles, B, X, variant="oracle")
  row = flatten(report)                                                    # checker.flatten + the evaluation
"""
import argparse, collections, csv, hashlib, json, os, sys

import numpy as np
from pymatgen.analysis.structure_matcher import StructureMatcher
from pymatgen.core import Structure
from rdkit import Chem, RDLogger
from scipy.stats import spearmanr, wasserstein_distance

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import checker as C

RDLogger.DisableLog("rdApp.*")
DEFAULT_REFS = os.path.join(HERE, "evaluation_refs.json")
DESCRIPTORS = {   # name: (weight in the evaluation score, relative error?, tier); the names are checker.DESCRIPTOR_NAMES
    "layer_spacing": (0.15, True, "indirect"), "area_per_B": (0.10, True, "indirect"), "volume_per_B": (0.08, True, "indirect"),
    "mean_BX": (0.07, False, "bounded"), "variance": (0.05, False, "bounded"),
    "mean_BXB": (0.08, False, "indirect"), "oct_tilt": (0.05, False, "indirect"), "oct_rotation": (0.05, False, "indirect"),
    "BB_shear": (0.03, False, "indirect"),
    "ammonium_depth": (0.08, False, "free"), "NX_contacts": (0.07, False, "free"), "tilt": (0.12, False, "free"),
    "layer_offset": (0.07, False, "free"),
}
assert tuple(DESCRIPTORS) == C.DESCRIPTOR_NAMES
DESCRIPTOR_TIERS = ("bounded", "indirect", "free")   # see the module docstring; the structure match is free
UNITS = {"layer_spacing": " A", "area_per_B": " A^2", "volume_per_B": " A^3", "mean_BX": " A", "mean_BXB": " deg",
         "variance": " deg^2", "oct_tilt": " deg", "oct_rotation": " deg", "BB_shear": " deg",
         "ammonium_depth": " A", "NX_contacts": "", "tilt": " deg", "layer_offset": ""}
TOLERANCE_FLOORS = dict(layer_spacing=0.01, area_per_B=0.01, volume_per_B=0.01, mean_BX=0.01, mean_BXB=1.0, variance=2.0,
                        oct_tilt=1.0, oct_rotation=1.0, BB_shear=0.5, ammonium_depth=0.10, NX_contacts=0.5, tilt=3.0,
                        layer_offset=0.05)
MATCH_WEIGHT = 0.30   # share of the evaluation score given to the heavy-atom structure match
ORACLE_WEIGHT = 0.25  # share of the oracle reward given to the evaluation score
REWARD_VARIANTS = C.REWARD_VARIANTS + ("oracle",)
SPLITS = ("train", "validation", "test")
MIN_LENGTHS = 3
INTENSIVE = ("mean_BX", "variance", "mean_BXB", "oct_tilt", "oct_rotation", "BB_shear", "ammonium_depth", "NX_contacts",
             "tilt", "layer_offset")   # descriptors that do not scale with the spacer (layer spacing, area and volume do)


def canonical(smiles):
    m = Chem.MolFromSmiles(smiles)
    return Chem.MolToSmiles(m) if m is not None else smiles


def homolog_key(smiles):
    """(key, number of CH2): every run of open-chain CH2 units is contracted to one '*', stereo removed.
    Spacers with the same key differ only in the length of those runs. (None, 0) without CH2 units."""
    m = Chem.MolFromSmiles(smiles)
    if m is None:
        return None, 0
    Chem.RemoveStereochemistry(m)
    ch2 = {a.GetIdx() for a in m.GetAtoms() if a.GetSymbol() == "C" and not a.IsInRing() and a.GetDegree() == 2
           and a.GetTotalNumHs() == 2 and a.GetFormalCharge() == 0}
    if not ch2:
        return None, 0
    rw, seen = Chem.RWMol(m), set()
    for s in sorted(ch2):
        if s in seen:
            continue
        run, stack = set(), [s]
        while stack:
            u = stack.pop()
            if u not in run:
                run.add(u)
                stack += [n.GetIdx() for n in m.GetAtomWithIdx(u).GetNeighbors() if n.GetIdx() in ch2]
        seen |= run
        d = rw.AddAtom(Chem.Atom(0))
        for u in run:
            for n in m.GetAtomWithIdx(u).GetNeighbors():
                if n.GetIdx() not in run:
                    rw.AddBond(d, n.GetIdx(), Chem.BondType.SINGLE)
    for u in sorted(ch2, reverse=True):
        rw.RemoveAtom(u)
    return Chem.MolToSmiles(rw), len(ch2)


def load_rows(path):
    text = open(path).read().strip()
    return json.loads(text) if text.startswith("[") else [json.loads(line) for line in text.splitlines() if line.strip()]


def _refs(refs_path):
    refs = json.load(open(refs_path))["structures"]
    split_of = {}
    for r in refs.values():
        split_of[(r["iso"], r["B"], r["X"])] = r["split"]
    return refs, split_of


def _select(rows, split, split_of):
    if not split:
        return rows
    return [r for r in rows if split_of.get((canonical(r["input.smiles"]), r["input.B"], r["input.X"])) == split]


def _mean(xs):
    xs = [x for x in xs if x is not None]
    return float(np.mean(xs)) if xs else None


def _median(xs):
    xs = [x for x in xs if x is not None]
    return float(np.median(xs)) if xs else None


# --------------------------------------------------------------------------------------------- per structure
def heavy_structure(s):
    return Structure.from_sites([x for x in s if x.specie.symbol != "H"])


def structure_match(s_gen, s_ref):
    """Normalised RMS between the heavy-atom structures; None if they do not match."""
    sm = StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5, primitive_cell=True, scale=True, attempt_supercell=True)
    try:
        r = sm.get_rms_dist(heavy_structure(s_gen), heavy_structure(s_ref))
    except Exception:
        r = None
    return None if r is None else float(r[0])


class Evaluator:
    """Agreement with the closest experimental structure of the same input (see the module docstring)."""

    def __init__(self, refs_path=DEFAULT_REFS, checker=None):
        with open(refs_path, "rb") as fh:
            raw = fh.read()
        self.refs, self.references_id = json.loads(raw), hashlib.sha256(raw).hexdigest()[:12]
        self.checker = checker or C.Checker()
        if self.refs["calibration_id"] != self.checker.calibration_id:
            raise ValueError(f"{refs_path} was built with another checker calibration ({self.refs['calibration_id']}, "
                             f"now {self.checker.calibration_id}): run python evaluate.py build-refs")
        self.tol = self.refs["tolerances"]
        self._by_input = collections.defaultdict(list)
        for rid, r in self.refs["structures"].items():
            self._by_input[(r["iso"], r["B"], r["X"])].append(rid)
        self._ref_struct = {}

    def references_for(self, smiles, B, X):
        return sorted(self._by_input.get((canonical(smiles), B, X), []), key=int)

    def _ref_structure(self, rid):
        if rid not in self._ref_struct:
            self._ref_struct[rid] = C.load_structure(os.path.join(HERE, self.refs["structures"][rid]["path"]))
        return self._ref_struct[rid]

    def check(self, poscar, smiles, B, X, exclude=(), match_structures=True):
        """The checker report with report["evaluation"] and report["rewards"]["oracle"] added. exclude: reference ids
        left out (e.g. the structure itself)."""
        report = self.checker.check(poscar, smiles, B, X)
        s = C.read_structure(poscar)[0] if report["descriptors"] else None    # analysed: the structure for the match
        ev = self.evaluate(report, s, exclude, match_structures)
        reward = C.structural_reward(report["groups"], report["valid"])
        report.update(references_id=self.references_id, evaluation=ev)
        report["rewards"]["oracle"] = round(reward if ev["score"] is None else (1 - ORACLE_WEIGHT) * reward
                                            + ORACLE_WEIGHT * ev["score"] * (1.0 if report["valid"] else 0.5), 4)
        return report

    def reward(self, poscar, smiles, B, X, variant="oracle"):
        """Scalar reward of one variant (REWARD_VARIANTS)."""
        if variant not in REWARD_VARIANTS:
            raise ValueError(f"reward variant must be one of {REWARD_VARIANTS}")
        if variant != "oracle":
            return self.checker.reward(poscar, smiles, B, X, variant)
        return self.check(poscar, smiles, B, X)["rewards"]["oracle"]

    def evaluate(self, report, structure=None, exclude=(), match_structures=True):
        """report["evaluation"] for a checker report; structure: the generated Structure (heavy-atom match), None if
        it could not be analysed."""
        inp, exclude = report["input"], set(map(str, exclude))
        refs = [r for r in self.references_for(inp["smiles"], inp["B"], inp["X"]) if r not in exclude]
        ev = self._compare(structure, report["descriptors"], refs, match_structures)
        if report["groups"]["file"] != 1.0 and ev["n_references"]:
            ev.update(score=0.0, scores=dict.fromkeys(DESCRIPTOR_TIERS, 0.0))
            ev["summary"].insert(0, "file gate failed: evaluation score 0 (descriptors are for diagnosis only)")
        return json.loads(json.dumps(ev, default=C._json))

    def _compare(self, s, D, refs, match_structures):
        # score: descriptors and structure match; scores[tier]: the descriptors of one tier, without the structure match
        ev = dict(score=None, scores=dict.fromkeys(DESCRIPTOR_TIERS), closest_reference=None, n_references=len(refs),
                  descriptors={}, structure_match=None, summary=[])
        if not refs or s is None:
            return ev
        tol, results = self.tol, []
        for rid in refs:
            R = self.refs["structures"][rid]["descriptors"]
            parts, wsum, tot = {}, 0.0, 0.0
            for name, (w, rel, _) in DESCRIPTORS.items():
                g, r = D.get(name), R.get(name)
                if r is None:
                    continue
                full, zero = tol[name]
                signed = None if g is None else ((g - r) / abs(r) if rel else g - r)
                diff = None if g is None else abs(signed)
                sc = 0.0 if g is None else (1.0 if diff <= full else max(0.0, 1 - (diff - full) / (zero - full)))
                parts[name] = (g, r, signed, sc)
                wsum += w
                tot += w * sc
            results.append([tot / wsum if wsum else 0.0, rid, parts, None])
        results.sort(key=lambda x: -x[0])
        if match_structures:
            for res in results[:3] + [r for r in results[3:] if r[0] >= 0.999]:   # heavy-atom match for the best candidates
                res[3] = structure_match(s, self._ref_structure(res[1]))
        mscore = lambda m: 0.0 if m is None else (1.0 if m <= 0.10 else max(0.0, 1 - (m - 0.10) / 0.20))
        total = lambda res: (1 - MATCH_WEIGHT) * res[0] + MATCH_WEIGHT * mscore(res[3]) if match_structures else res[0]
        # equal scores (e.g. two measurements of one phase, both within full credit): the smaller descriptor distance in
        # units of the full-credit tolerance, then the smaller RMS - not the order of the references
        dist = lambda res: sum(DESCRIPTORS[n][0] * abs(p[2]) / tol[n][0] for n, p in res[2].items() if p[2] is not None)
        best = max(results, key=lambda res: (round(total(res), 9), -round(dist(res), 9), -(res[3] if res[3] is not None else 1e9)))
        rid, parts, rms = best[1], best[2], best[3]
        sub = {k: [0.0, 0.0] for k in DESCRIPTOR_TIERS}
        for name, (g, r, signed, sc) in parts.items():
            w, rel, tier = DESCRIPTORS[name]
            ev["descriptors"][name] = dict(value=g, reference=r, signed=signed, diff=None if signed is None else abs(signed),
                                           score=sc, relative=rel, tier=tier)
            sub[tier][0] += w * sc
            sub[tier][1] += w
            u = UNITS[name]
            ev["summary"].append(f"[{tier}] {name.replace('_', ' ')} " + ("undefined" if g is None else f"{g:.2f}{u}") + f" vs {r:.2f}{u}"
                                 + ("" if g is None else f" ({100 * signed:+.1f}%)" if rel else f" ({signed:+.2f}{u})"))
        if match_structures:
            ev["structure_match"] = dict(rms=rms, score=mscore(rms))
            ev["summary"].append(f"[free] heavy-atom structure matches (normalised RMS {rms:.3f})" if rms is not None and rms <= 0.10 else
                                 f"[free] heavy-atom structure: normalised RMS {rms:.3f}" if rms is not None else
                                 "[free] heavy-atom structure does not match (different packing / phase)")
        ev.update(score=total(best), closest_reference=rid, scores={k: v[0] / v[1] if v[1] else None for k, v in sub.items()})
        ev["summary"] = [f"closest of {len(refs)} reference(s): {rid}"] + ev["summary"]
        return ev


def flatten(report):
    """checker.flatten plus the evaluation: one flat dict per structure, the rows summarize and the trends read."""
    row = C.flatten(report)
    ev = report.get("evaluation")
    if ev is not None:
        row.update({"eval.score": ev["score"], "eval.closest_reference": ev["closest_reference"], "eval.n_references": ev["n_references"]})
        row.update({f"eval.scores.{k}": v for k, v in ev["scores"].items()})
        row.update({f"eval.{k}.score": v["score"] for k, v in ev["descriptors"].items()})
        row.update({f"eval.{k}.signed": v["signed"] for k, v in ev["descriptors"].items()})
        if ev["structure_match"]:
            row.update({"eval.structure_match.score": ev["structure_match"]["score"], "eval.structure_match.rms": ev["structure_match"]["rms"]})
    return row


# --------------------------------------------------------------------------------------------- references
def build_refs(metadata=os.path.join(HERE, "metadata.csv"), out=DEFAULT_REFS, nproc=8):
    """Every curated structure (<split>_data/<id>.vasp, all splits) becomes a reference: its descriptors as checker.py
    measures them with the current checker_calibration.json (its id is stored). Tolerances from train pairs only."""
    from multiprocessing import Pool
    with open(metadata, encoding="utf-8-sig") as fh:
        rows = [r for r in csv.DictReader(fh) if r["train_data"] == "TRUE"]
    jobs = [(os.path.join(HERE, f"{r['split']}_data", f"{r['id']}.vasp"), r["smiles"], r["B_site"], r["X_site"]) for r in rows]
    with Pool(nproc) as pool:
        D = pool.map(_ref_descriptors, jobs, chunksize=4)
    refs = dict(calibration_id=C.Checker().calibration_id,
                structures={r["id"]: dict(path=os.path.relpath(j[0], HERE), iso=canonical(r["smiles"]), B=r["B_site"],
                                          X=r["X_site"], input_group=r["input_group"], split=r["split"], descriptors=d)
                            for r, j, d in zip(rows, jobs, D)})
    refs["tolerances"] = calibrate_tolerances(refs)
    with open(out, "w") as fh:
        json.dump(refs, fh, indent=1)
    return refs


_CHECKER = None


def _ref_descriptors(job):
    global _CHECKER
    _CHECKER = _CHECKER or C.Checker()
    return _CHECKER.check(*job)["descriptors"]


def calibrate_tolerances(refs):
    """Full credit within the spread of one phase measured more than once (p90 over same-phase pairs); zero credit at
    the spread between different phases of one input (p90, at least 3x the full-credit limit). Train split only."""
    sm = StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5, primitive_cell=True, scale=True)
    groups = collections.defaultdict(list)
    for rid, r in refs["structures"].items():
        if r["split"] == "train":
            groups[r["input_group"]].append(rid)
    same, diff = collections.defaultdict(list), collections.defaultdict(list)
    for g, ids in groups.items():
        if len(ids) < 2:
            continue
        st = {i: heavy_structure(C.load_structure(os.path.join(HERE, refs["structures"][i]["path"]))) for i in ids}
        for a, b in [(a, b) for k, a in enumerate(ids) for b in ids[k + 1:]]:
            try:
                matched = sm.fit(st[a], st[b])
            except Exception:
                matched = False
            Da, Db = refs["structures"][a]["descriptors"], refs["structures"][b]["descriptors"]
            for name, (w, rel, _) in DESCRIPTORS.items():
                if Da.get(name) is None or Db.get(name) is None:
                    continue
                d = abs(Da[name] - Db[name]) / abs(Db[name]) if rel else abs(Da[name] - Db[name])
                (same if matched else diff)[name].append(d)
    tol = {}
    for name in DESCRIPTORS:
        fl = TOLERANCE_FLOORS[name]
        full = max(float(np.percentile(same[name], 90)) if same[name] else fl, fl)
        zero = max(float(np.percentile(diff[name], 90)) if diff[name] else 3 * full, 3 * full)
        tol[name] = [full, zero]
    tol["_pairs"] = {name: [len(same[name]), len(diff[name])] for name in DESCRIPTORS}
    return tol


# --------------------------------------------------------------------------------------------- per-iteration summary
def summarize(rows, split=None, refs_path=DEFAULT_REFS):
    """Means over the structures; a reward group that could not be evaluated counts 0, as in the reward."""
    _, split_of = _refs(refs_path)
    rows = _select(rows, split, split_of)
    out = dict(n=len(rows), split=split or "all", valid_rate=_mean([float(r["valid"]) for r in rows]))
    out["rewards"] = {k[len("rewards."):]: _mean([r.get(k) for r in rows]) for k in sorted({k for r in rows for k in r if k.startswith("rewards.")})}
    out["groups"] = {k[len("group."):]: _mean([r.get(k) or 0.0 for r in rows]) for k in sorted({k for r in rows for k in r if k.startswith("group.")})}
    out["distribution_valid"] = distribution_shift(rows, refs_path=refs_path)
    if not any("eval.score" in r for r in rows):
        return out
    names = sorted({k[len("eval."):-len(".signed")] for r in rows for k in r if k.startswith("eval.") and k.endswith(".signed")})
    tiers = sorted({k[len("eval.scores."):] for r in rows for k in r if k.startswith("eval.scores.")})
    for label, sel in (("evaluation_all", rows), ("evaluation_valid", [r for r in rows if r["valid"]])):
        ev = dict(n=len(sel), score=_mean([r.get("eval.score") for r in sel]),
                  by_tier={t: _mean([r.get(f"eval.scores.{t}") for r in sel]) for t in tiers},
                  structure_match=_mean([r.get("eval.structure_match.score") for r in sel]),
                  descriptors={n: dict(score=_mean([r.get(f"eval.{n}.score") for r in sel]),
                                       median_signed=_median([r.get(f"eval.{n}.signed") for r in sel]),
                                       median_abs=_median([abs(r[f"eval.{n}.signed"]) for r in sel if r.get(f"eval.{n}.signed") is not None]))
                               for n in names})
        out[label] = ev
    return out


def distribution_shift(rows, split=None, refs_path=DEFAULT_REFS, include_invalid=False):
    """Per INTENSIVE descriptor: Wasserstein-1 distance between the generated values and the experimental values of the
    same inputs (every member of their input groups), with medians. Each input counts once on each side: its generated
    structures share one unit of weight, and so do the members of its input group. Inputs without a value on either
    side are left out."""
    refs, split_of = _refs(refs_path)
    members = collections.defaultdict(list)
    for r in refs.values():
        members[(r["iso"], r["B"], r["X"])].append(r["descriptors"])
    gen = collections.defaultdict(list)
    for r in _select(rows, split, split_of):
        if r["valid"] or include_invalid:
            gen[(canonical(r["input.smiles"]), r["input.B"], r["input.X"])].append(r)
    out = {}
    for name in INTENSIVE:
        gv, gw, ev, ew, n = [], [], [], [], 0
        for inp, rs in gen.items():
            g = [x for x in (r.get(f"descriptor.{name}") for r in rs) if x is not None]
            e = [x for x in (d.get(name) for d in members.get(inp, [])) if x is not None]
            if g and e:
                n += 1
                gv += g
                gw += [1 / len(g)] * len(g)
                ev += e
                ew += [1 / len(e)] * len(e)
        out[name] = dict(n_inputs=n, w1=float(wasserstein_distance(gv, ev, gw, ew)) if n else None,
                         median_generated=_median(gv), median_experimental=_median(ev))
    return out


# --------------------------------------------------------------------------------------------- homologous series
def experimental_series(refs_path=DEFAULT_REFS, descriptor="layer_spacing"):
    """{(key, B, X): {input: dict(n, values, split, smiles)}} for series with >= MIN_LENGTHS chain lengths."""
    refs, _ = _refs(refs_path)
    ser = collections.defaultdict(dict)
    for r in refs.values():
        key, n = homolog_key(r["iso"])
        v = r["descriptors"].get(descriptor)
        if key is None or v is None:
            continue
        rec = ser[(key, r["B"], r["X"])].setdefault((r["iso"], r["B"], r["X"]), dict(n=n, values=[], split=r["split"], smiles=r["iso"]))
        rec["values"].append(v)
    return {k: v for k, v in ser.items() if len({x["n"] for x in v.values()}) >= MIN_LENGTHS}


def _rank_corr(xs, ys):
    """Spearman correlation; 0 when the values do not vary at all."""
    r = spearmanr(xs, ys)[0]
    return 0.0 if np.isnan(r) else float(r)


def _fit(ns, ys):
    if len(set(ns)) < 2:
        return None, None
    slope, icept = np.polyfit(ns, ys, 1)
    return float(slope), float(icept)


def homolog_trends(rows, descriptor="layer_spacing", refs_path=DEFAULT_REFS, include_invalid=False, split=None):
    """Generated vs experimental descriptor-vs-chain-length trends per homologous series (see the module docstring).
    Several generated structures for one input are reduced to their median; the experimental value of an input is the
    median over its input group (for the fit) and its closest member (for the error), as in checker.py."""
    exp = experimental_series(refs_path, descriptor)
    gen = collections.defaultdict(list)
    for r in rows:
        v = r.get(f"descriptor.{descriptor}")
        if v is None or not (r["valid"] or include_invalid):
            continue
        gen[(canonical(r["input.smiles"]), r["input.B"], r["input.X"])].append(v)
    series = []
    for (key, B, X), members in sorted(exp.items(), key=lambda t: (-len(t[1]), t[0])):
        if split and not any(m["split"] == split for m in members.values()):
            continue
        pts = []
        for inp, m in sorted(members.items(), key=lambda t: t[1]["n"]):
            g = gen.get(inp)
            gv = float(np.median(g)) if g else None
            pts.append(dict(smiles=m["smiles"], n=m["n"], split=m["split"], experimental=sorted(m["values"]),
                            generated=gv, n_generated=len(g or []),
                            error=None if gv is None else gv - min(m["values"], key=lambda e: abs(gv - e))))
        e_ns = [p["n"] for p in pts]
        e_ys = [float(np.median(p["experimental"])) for p in pts]
        g_pts = [p for p in pts if p["generated"] is not None]
        es, ei = _fit(e_ns, e_ys)
        gs, gi = _fit([p["n"] for p in g_pts], [p["generated"] for p in g_pts]) if len({p["n"] for p in g_pts}) >= MIN_LENGTHS else (None, None)
        rho = (_rank_corr([p["n"] for p in g_pts], [p["generated"] for p in g_pts])
               if len({p["n"] for p in g_pts}) >= MIN_LENGTHS else None)
        series.append(dict(key=key, B=B, X=X, n_lengths=len(set(e_ns)), n_covered=len({p["n"] for p in g_pts}),
                           experimental=dict(slope=es, intercept=ei, spearman=_rank_corr(e_ns, e_ys)),
                           generated=dict(slope=gs, intercept=gi, spearman=rho),
                           slope_ratio=None if gs is None or not es else gs / es,
                           mae=_mean([abs(p["error"]) for p in g_pts]),
                           mae_by_split={sp: _mean([abs(p["error"]) for p in g_pts if p["split"] == sp]) for sp in SPLITS},
                           points=pts))
    fitted = [s for s in series if s["slope_ratio"] is not None]
    summary = dict(descriptor=descriptor, n_series=len(series), n_fitted=len(fitted),
                   median_slope_ratio=_median([s["slope_ratio"] for s in fitted]),
                   frac_monotone=_mean([float(s["generated"]["spearman"] >= 0.8) for s in fitted]),
                   median_mae=_median([s["mae"] for s in series]),
                   median_mae_by_split={sp: _median([s["mae_by_split"][sp] for s in series]) for sp in SPLITS})
    return dict(summary=summary, series=series)


def reference_rows(refs_path=DEFAULT_REFS):
    """The experimental structures as if they were generated (sanity check: slope ratio 1, error 0)."""
    refs, _ = _refs(refs_path)
    return [{"input.smiles": r["iso"], "input.B": r["B"], "input.X": r["X"], "valid": True,
             **{f"descriptor.{k}": v for k, v in r["descriptors"].items()}} for r in refs.values()]


# --------------------------------------------------------------------------------------------- CLI
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build-refs", help="rebuild evaluation_refs.json (after python checker.py calibrate)")
    b.add_argument("--nproc", type=int, default=8)
    c = sub.add_parser("check", help="checker report of one POSCAR plus its agreement with experiment")
    c.add_argument("poscar")
    c.add_argument("--smiles", required=True)
    c.add_argument("--B", required=True)
    c.add_argument("--X", required=True)
    c.add_argument("--exclude", nargs="*", default=[], help="reference ids to leave out")
    c.add_argument("--json", help="write the full report here")
    s = sub.add_parser("summary", help="per-iteration summary of flatten() rows")
    s.add_argument("rows")
    s.add_argument("--split", choices=SPLITS)
    t = sub.add_parser("trends", help="homologous-series trends")
    t.add_argument("rows", nargs="?")
    t.add_argument("--reference", action="store_true", help="use the experimental structures as the generated ones")
    t.add_argument("--descriptor", default="layer_spacing")
    t.add_argument("--split", choices=SPLITS, help="only series with members in this split")
    t.add_argument("--include-invalid", action="store_true")
    t.add_argument("--json", help="write the full result here")
    for p in (c, s, t):
        p.add_argument("--refs", default=DEFAULT_REFS)
    a = ap.parse_args()
    if a.cmd == "build-refs":
        r = build_refs(nproc=a.nproc)
        print(f"wrote {DEFAULT_REFS}: {len(r['structures'])} references (checker calibration {r['calibration_id']})")
        return
    if a.cmd == "check":
        rep = Evaluator(a.refs).check(a.poscar, a.smiles, a.B, a.X, exclude=a.exclude)
        ev = rep["evaluation"]
        print(f"valid: {rep['valid']}   rewards: {rep['rewards']}")
        print(f"evaluation (not part of the structural reward): score {ev['score']}, by tier {ev['scores']}")
        for line in ev["summary"]:
            print("  " + line)
        if a.json:
            with open(a.json, "w") as fh:
                json.dump(rep, fh, indent=1)
        return
    if a.cmd == "summary":
        print(json.dumps(summarize(load_rows(a.rows), a.split, a.refs), indent=1))
        return
    rows = reference_rows(a.refs) if a.reference else load_rows(a.rows)
    res = homolog_trends(rows, a.descriptor, a.refs, a.include_invalid, a.split)
    print(json.dumps(res["summary"], indent=1))
    for s_ in res["series"]:
        fmt = lambda x: "-" if x is None else f"{x:.2f}"
        print(f"  {s_['key']:40s} {s_['B']}-{s_['X']:2s} lengths {s_['n_covered']}/{s_['n_lengths']}  slope gen {fmt(s_['generated']['slope'])}"
              f" exp {fmt(s_['experimental']['slope'])}  rho {fmt(s_['generated']['spearman'])}  MAE {fmt(s_['mae'])}"
              + "".join(f"  ({sp} inputs {fmt(s_['mae_by_split'][sp])})" for sp in SPLITS[1:]
                        if any(p['split'] == sp for p in s_['points'])))
    if a.json:
        json.dump(res, open(a.json, "w"), indent=1)


if __name__ == "__main__":
    main()
