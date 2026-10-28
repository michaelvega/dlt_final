#!/usr/bin/env python
"""checker.py - verifier for generated n = 1 <100> 2D hybrid perovskites.

The model is given an input (spacer SMILES, B-site element, X-site element) and returns a POSCAR. The checker returns
a verifier vector (a score in [0, 1] per group and per check, plus the raw measurements), a scalar RSI reward built
from the reward groups only, and structure descriptors of the generated structure (measurements, logged). It reads one
data file, checker_calibration.json: class-level limits calibrated on the train split. It never reads an experimental
structure or its descriptors; the comparison with the experimental structures (evaluation, oracle reward) is in
evaluate.py, with its own reference file.

Reward groups (no per-input experimental data; calibrated limits come from the train split only)
  file        one VASP 5 POSCAR (element line, counts, one block of atom lines and nothing after);
              pymatgen and ASE read the same atoms                                                 (gate)
  chemistry   every organic molecule is the input cation (graph + H count), charge-neutral cell,
              stereo as specified by the SMILES                                                    (hard)
  framework   only the input B and X; octahedral B; corner-sharing 2D layer; terminal X trans
              (<100>); X/B = 4                                                                     (hard)
  inorganic   B-X lengths, bond-valence sums, octahedral angle variance                            (soft)
  molecular   organic bond lengths and angles against the isolated input cation optimised with MMFF94,
              computed once from the SMILES; tolerances calibrated on the train split              (soft)
  sterics     non-bonded contacts: overlaps, van der Waals clashes, too-short H bonds, organic atoms
              too close to a B-site metal                                                          (soft)
  packing     empty voids (largest probe sphere that fits between van der Waals spheres); density: the
              packing coefficient (fraction of the cell inside van der Waals spheres) is not far below
              the value expected from the size of the input cation                                 (soft)
  A soft check can be severe (far outside the limits); a severe violation makes the structure invalid.
Descriptors (DESCRIPTOR_NAMES, report["descriptors"]; never part of the reward): layer spacing, area and volume per
B, mean B-X, angle variance, mean B-X-B, octahedral tilt and rotation, in-plane B...B...B shear, ammonium depth,
N...X contacts, molecular tilt, offset between adjacent layers. evaluate.py compares them with experiment.

valid  = every hard check passes and no severe violation.
reward = weighted mean of the reward-group scores (a group that cannot be evaluated counts 0); 0 if the file gate
         fails; halved if invalid.
Reward variants for controls (report["rewards"]; report["reward"] is always the structural one)
  structural  the RSI reward above
  parse_only  file gate only: separates format learning and extra training from the structural signal
  (oracle     evaluate.py: the structural reward mixed with the agreement with experiment, an upper bound)
Calibrated limits are robust quantiles over the train-split structures - the 1st / 99th percentile, always leaving
out at least the single most extreme structure - plus a fixed margin. B-X lengths and angle variance are per B-X
class when the class has >= 20 training structures; below that, B-X lengths use the class extremes and the angle
variance the pooled limit. Bond-valence deviations and voids are pooled over all classes. The expected packing
coefficient is a + b ln(organic van der Waals volume per B), from the input alone ((2 / charge) x the volume of the
MMFF94-optimised cation), fitted on train; its lower limit is the robust quantile of the residuals. Organic bond-length and
angle deviations from the reference values are pooled per GEOM_CLASSES (heavy-atom bonds, X-H bonds, heavy-atom angles,
angles with an H). The closest non-bonded contacts (van der Waals ratio with / without an H or halogen bond, B-site
metal to organic atom) are pooled. A B-X distance counts as a bond up to the end of the graded B-X range of its class.
Radii: covalent from Cordero et al. 2008; van der Waals from Bondi 1964 / Mantina 2009 for organic elements and halides
and from Alvarez 2013 for metals (ase.data). Set by hand: HB_MIN (too few H bonds per acceptor element to calibrate),
NX_CUT (an evaluation descriptor), the +0.30 A covalent-bond allowance, and XCUT, which only finds the B-X bonds before a
calibration exists (any value in the empty gap between the first and second halide shell gives the same result).

CLI
  python checker.py check gen.vasp --smiles 'CCCC[NH3+]' --B Pb --X I [--json report.json]
  python checker.py calibrate [--nproc N]    # (re)build checker_calibration.json from metadata.csv + train_data/ only
Python
  from checker import Checker, flatten
  report = Checker().check(poscar_text_or_path, smiles, B, X)                 # RSI: report["reward"], report["groups"]
  r = Checker().reward(poscar_text_or_path, smiles, B, X, variant="parse_only")
  row = flatten(report)                                                        # one flat dict per structure, for logging
  text = to_poscar(structure_or_atoms)                                         # POSCAR in the reference format
Evaluation against experiment (per structure and per data set): evaluate.py
"""
import argparse, collections, contextlib, csv, functools, hashlib, io, json, math, os, re, warnings

import numpy as np
import networkx as nx

from pymatgen.core import Element, Structure
from pymatgen.io.vasp import Poscar
from pymatgen.analysis.bond_valence import BV_PARAMS
from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem, rdDistGeom, rdForceFieldHelpers
from rdkit.Geometry import Point3D
from scipy.spatial import cKDTree
from ase.data import atomic_numbers, chemical_symbols, covalent_radii, vdw_radii
from ase.data.vdw_alvarez import vdw_radii as vdw_alvarez

RDLogger.DisableLog("rdApp.*")

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CALIBRATION = os.path.join(HERE, "checker_calibration.json")

# --------------------------------------------------------------------------------------------- constants
ORG = {"H", "B", "C", "N", "O", "F", "Si", "P", "S", "Cl", "Se", "Br", "I"}
HALO = ("F", "Cl", "Br", "I")
RCOV = {e: float(covalent_radii[atomic_numbers[e]]) for e in ORG}   # Cordero et al. 2008 (ase.data.covalent_radii)
# van der Waals radii: Bondi 1964 / Mantina 2009 (ase.data.vdw_radii) for the organic elements and halides, Alvarez 2013
# (ase.data.vdw_alvarez) for every metal (Bondi has no Fe or Mn and unreliable metal values); metals enter the void check only
VDW = {e: float(vdw_radii[atomic_numbers[e]]) for e in ORG}
VDW.update({e: float(vdw_alvarez[z]) for z, e in enumerate(chemical_symbols[:len(vdw_alvarez)])
            if z and e not in ORG and not np.isnan(vdw_alvarez[z])})
# B-X bond cut-off used to find the bonds before any calibration exists (calibrate) and for B-X pairs without training
# structures. Its exact value does not matter: the train data have no halide between 3.73 A (longest bond) and 4.71 A (Cl)
# / 5.38 A (Br) / 5.58 A (I) (second shell). Checks use the calibrated cut-off of the class (Checker.bond_cutoff).
XCUT = {"F": 2.70, "Cl": 3.40, "Br": 3.55, "I": 3.75}
HB_MIN = {"O": 1.45, "N": 1.55, "F": 1.45, "Cl": 1.95, "Br": 2.10, "I": 2.30}   # D-H...A shorter than this is a clash
NX_CUT = {"Cl": 3.5, "Br": 3.7, "I": 3.9, "F": 3.2}            # ammonium N...X contact distance
GEOM_CLASSES = ("bond_heavy", "bond_H", "angle_heavy", "angle_H")   # organic geometry, calibrated separately (X-ray X-H are short)
CHECKER_VERSION = "4.1"
REWARD_WEIGHTS = {"chemistry": 0.30, "framework": 0.25, "inorganic": 0.15, "molecular": 0.10, "sterics": 0.10, "packing": 0.10}
DESCRIPTOR_NAMES = ("layer_spacing", "area_per_B", "volume_per_B", "mean_BX", "variance", "mean_BXB", "oct_tilt",
                    "oct_rotation", "BB_shear", "ammonium_depth", "NX_contacts", "tilt", "layer_offset")
REWARD_VARIANTS = ("structural", "parse_only")
CALIB = dict(quantile=0.01, n_class_min=20,                      # see the module docstring
             margin=dict(BX=0.05, BVS=0.05, variance=10.0, cavity=0.10, density=0.01, bond=0.03, angle=3.0, contact=0.03, metal=0.10),
             severe=dict(BX=0.30, cavity=1.0, density=0.10, bond=0.20, bond_H=0.25, angle=15.0, metal=0.80,   # beyond limit + margin by more: invalid
                         contact=0.60))   # absolute: a contact (or too-short H bond) below 0.60 x the vdW sum is invalid


# --------------------------------------------------------------------------------------------- report
class Report:
    def __init__(self):
        self.checks = []

    def add(self, group, name, passed, score=None, msg="", hard=False, severe=False, weight=1.0, values=None):
        score = (1.0 if passed else 0.0) if score is None else float(max(0.0, min(1.0, score)))
        self.checks.append(dict(group=group, name=name, passed=bool(passed), score=score, hard=hard, severe=bool(severe),
                                weight=weight, message=msg, values=values or {}))

    def group_score(self, group):
        cs = [c for c in self.checks if c["group"] == group]
        w = sum(c["weight"] for c in cs)
        return sum(c["score"] * c["weight"] for c in cs) / w if w else None


def _json(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return float(o)
    if isinstance(o, np.ndarray):
        return o.tolist()
    if isinstance(o, (set, tuple)):
        return list(o)
    return str(o)


# --------------------------------------------------------------------------------------------- structure graph
def periodic_components(nodes, edges):
    """Connected components of a periodic quotient graph; rank = periodic dimensionality (0 molecule, 2 layer)."""
    adj = collections.defaultdict(list)
    for u, v, g in edges:
        g = np.asarray(g, int)
        adj[u].append((v, g))
        adj[v].append((u, -g))
    seen, comps = set(), []
    for n0 in nodes:
        if n0 in seen:
            continue
        off, stack, cyc = {n0: np.zeros(3, int)}, [n0], []
        while stack:
            u = stack.pop()
            for v, g in adj[u]:
                o = off[u] + g
                if v not in off:
                    off[v] = o
                    stack.append(v)
                elif (o != off[v]).any():
                    cyc.append(o - off[v])
        seen.update(off)
        comps.append({"nodes": list(off), "off": off, "cycles": cyc,
                      "rank": int(np.linalg.matrix_rank(np.array(cyc))) if cyc else 0})
    return comps


def topology(s, xcut):
    """Neighbour pairs, B-X bonds and organic covalent bonds of a pymatgen Structure. xcut: {(B, X): B-X bond cut-off},
    XCUT[X] for pairs not in it."""
    els = [x.specie.symbol for x in s]
    N = len(els)
    ci, pj, im, dd = s.get_neighbor_list(5.0)
    im = np.rint(im).astype(int)
    pos = (im[:, 0] > 0) | ((im[:, 0] == 0) & (im[:, 1] > 0)) | ((im[:, 0] == 0) & (im[:, 1] == 0) & (im[:, 2] > 0))
    keep = (ci < pj) | ((ci == pj) & pos)
    pairs = [(int(i), int(j), g, float(d)) for i, j, g, d in zip(ci[keep], pj[keep], im[keep], dd[keep])]
    is_metal = [e not in ORG for e in els]
    cov = lambda a, b, d: d < RCOV[a] + RCOV[b] + 0.30           # organic elements only
    c_halo = {a for i, j, g, d in pairs for a, b in ((i, j), (j, i))
              if els[a] in HALO and els[b] in ("B", "C", "N", "O", "Si", "P", "S", "Se") and cov(els[a], els[b], d)}
    mx, xmetal, allx = collections.defaultdict(list), collections.defaultdict(list), collections.defaultdict(list)
    for i, j, g, d in pairs:
        for a, b, gg in ((i, j, g), (j, i, -g)):
            if is_metal[a] and els[b] in HALO and b not in c_halo:
                allx[a].append(d)
                if d < xcut.get((els[a], els[b]), XCUT[els[b]]):
                    mx[a].append((b, gg, d))
                    xmetal[b].append((a, -gg))
    free = [k for k in range(N) if els[k] in HALO and k not in c_halo and k not in xmetal]
    org = [k for k in range(N) if not is_metal[k] and k not in xmetal and k not in free]
    oset = set(org)
    bonds = [(i, j, g, d) for i, j, g, d in pairs if i in oset and j in oset and not (els[i] == "H" and els[j] == "H")
             and not (els[i] in HALO and els[j] in HALO) and cov(els[i], els[j], d)]
    hb = collections.defaultdict(list)                      # an H bonded to two atoms keeps its shortest bond only
    for n, (i, j, g, d) in enumerate(bonds):
        for h in (i, j):
            if els[h] == "H":
                hb[h].append((d, n))
    multi_h = {h for h, v in hb.items() if len(v) > 1}
    drop = {n for v in hb.values() for d, n in sorted(v)[1:]}
    bonds = [b for n, b in enumerate(bonds) if n not in drop]
    return dict(els=els, pairs=pairs, is_metal=is_metal, mx=mx, xmetal=xmetal, allx=allx, free=free, org=org,
                bonds=bonds, multi_h=multi_h)


def bv_r0(b, x):
    p1, p2 = BV_PARAMS[Element(b)], BV_PARAMS[Element(x)]
    r1, r2, c1, c2 = p1["r"], p2["r"], p1["c"], p2["c"]
    return r1 + r2 - r1 * r2 * (math.sqrt(c1) - math.sqrt(c2)) ** 2 / (c1 * r1 + c2 * r2)


def cavity_and_packing(L, F, els, spacing=0.4):
    """(largest probe-sphere radius (A) that fits between van der Waals spheres, packing coefficient = fraction of the
    cell inside van der Waals spheres), both on one grid."""
    V = abs(np.linalg.det(L))
    h = [V / np.linalg.norm(np.cross(L[(k + 1) % 3], L[(k + 2) % 3])) for k in range(3)]
    reps = [int(math.ceil(6.0 / hk)) for hk in h]
    imgs = np.array([(a, b, c) for a in range(-reps[0], reps[0] + 1) for b in range(-reps[1], reps[1] + 1)
                     for c in range(-reps[2], reps[2] + 1)])
    rad = np.array([VDW.get(e, 2.0) for e in els])
    P = (F[None, :, :] + imgs[:, None, :]).reshape(-1, 3) @ L
    n = [max(1, int(math.ceil(np.linalg.norm(L[k]) / spacing))) for k in range(3)]
    g = np.stack(np.meshgrid(*[np.arange(nk) / nk for nk in n], indexing="ij"), -1).reshape(-1, 3) @ L
    dist, idx = cKDTree(P).query(g, k=min(16, len(P)))
    v = (dist - np.tile(rad, len(imgs))[idx]).min(axis=1)    # distance to the nearest van der Waals surface
    return float(v.max()), float((v <= 0).mean())


# --------------------------------------------------------------------------------------------- template molecule
class Template:
    def __init__(self, smiles):
        m = Chem.MolFromSmiles(smiles)
        if m is None:
            raise ValueError(f"input SMILES cannot be parsed: {smiles}")
        self.smiles = smiles
        self.molH = Chem.AddHs(m)
        self.charge = Chem.GetFormalCharge(m)
        if self.charge < 1:
            raise ValueError(f"the input spacer {smiles} is not a cation (formal charge {self.charge:+d})")
        self.iso = Chem.MolToSmiles(m)
        self.has_stereo = any(a.GetChiralTag() != Chem.ChiralType.CHI_UNSPECIFIED for a in m.GetAtoms()) or \
            any(b.GetStereo() != Chem.BondStereo.STEREONONE for b in m.GetBonds())
        self.racemic_group = any(g.GetGroupType() == Chem.StereoGroupType.STEREO_AND for g in m.GetStereoGroups())
        self.elements = collections.Counter(a.GetSymbol() for a in self.molH.GetAtoms())
        self.heavy = nx.Graph()
        for a in m.GetAtoms():
            self.heavy.add_node(a.GetIdx(), lab=f"{a.GetSymbol()}{a.GetTotalNumHs()}", el=a.GetSymbol())
        self.heavy.add_edges_from((b.GetBeginAtomIdx(), b.GetEndAtomIdx()) for b in m.GetBonds())
        self.formula = formula(self.elements)
        self.cationic_N = [a.GetIdx() for a in m.GetAtoms() if a.GetSymbol() == "N" and a.GetFormalCharge() > 0]
        # the matcher cannot tell a cationic N from an N that a graph symmetry maps onto it (both N-H of benzimidazolium,
        # the NH2 of an amidinium): the descriptors use all of them, so they do not depend on the atom order
        self.ammonium_N = sorted({n for c in self.cationic_N for n in self.heavy if self._equivalent(c, n)})
        self.symbols = [a.GetSymbol() for a in self.molH.GetAtoms()]
        self.h_of = collections.defaultdict(list)          # heavy atom -> its H atoms (indices in molH)
        for a in self.molH.GetAtoms():
            if a.GetSymbol() == "H":
                self.h_of[a.GetNeighbors()[0].GetIdx()].append(a.GetIdx())
        self.ref_bonds, self.ref_angles, self.volume = reference_geometry(smiles)
        self.organic_volume = 2 / self.charge * self.volume      # van der Waals volume of the cations per B (A^3)

    def _equivalent(self, a, b):
        """True if an automorphism of the heavy-atom graph (element + H count) maps atom a onto atom b."""
        if a == b:
            return True
        if self.heavy.nodes[a]["lab"] != self.heavy.nodes[b]["lab"]:
            return False
        G1, G2 = self.heavy.copy(), self.heavy.copy()
        G1.nodes[a]["pin"] = G2.nodes[b]["pin"] = True
        return nx.algorithms.isomorphism.GraphMatcher(
            G1, G2, node_match=lambda x, y: x["lab"] == y["lab"] and x.get("pin") == y.get("pin")).is_isomorphic()


@functools.lru_cache(maxsize=4096)
def reference_geometry(smiles):
    """({(i, j): length}, {(i, j, k): angle} with j the centre, van der Waals volume in A^3) of the isolated input
    cation, atoms indexed as in Template.molH: the lowest-energy of 5 ETKDG conformers optimised with MMFF94. The
    optimised geometry, not the raw MMFF94 parameters, because the parameters can be far off where MMFF94 falls back on
    its empirical rules (e.g. C-S-C 119 deg in fused thiophenes, 90 deg observed). Computed once per input from the
    SMILES alone; the energy of a generated structure is never computed. ValueError (an input error) if MMFF94 has no
    parameters or embedding fails."""
    m = Chem.AddHs(Chem.MolFromSmiles(smiles))
    if not rdForceFieldHelpers.MMFFHasAllMoleculeParams(m):
        raise ValueError(f"MMFF94 has no parameters for the input cation {smiles}")
    ps = rdDistGeom.ETKDGv3()
    ps.randomSeed = 20261027
    cids = list(rdDistGeom.EmbedMultipleConfs(m, 5, ps))
    if not cids:
        raise ValueError(f"the input cation {smiles} cannot be embedded in 3D")
    energies = [e for _, e in rdForceFieldHelpers.MMFFOptimizeMoleculeConfs(m, maxIters=5000)]
    best = cids[int(np.argmin(energies))]
    xyz = m.GetConformer(best).GetPositions()
    bonds = {(b.GetBeginAtomIdx(), b.GetEndAtomIdx()): float(np.linalg.norm(xyz[b.GetBeginAtomIdx()] - xyz[b.GetEndAtomIdx()]))
             for b in m.GetBonds()}
    angles = {}
    for a in m.GetAtoms():
        n = [x.GetIdx() for x in a.GetNeighbors()]
        for p in range(len(n)):
            for q in range(p + 1, len(n)):
                u, v = xyz[n[p]] - xyz[a.GetIdx()], xyz[n[q]] - xyz[a.GetIdx()]
                angles[(n[p], a.GetIdx(), n[q])] = math.degrees(math.acos(np.clip(u @ v / (np.linalg.norm(u) * np.linalg.norm(v)), -1, 1)))
    return bonds, angles, float(AllChem.ComputeMolVolume(m, confId=best, gridSpacing=0.2))


def formula(counter):
    return "".join(f"{e}{n if n > 1 else ''}" for e, n in sorted(counter.items(), key=lambda t: (t[0] != "C", t[0] != "H", t[0])))


# --------------------------------------------------------------------------------------------- analysis
class Analysis:
    """Everything the checks need, computed once per structure."""

    def __init__(self, s, tmpl, xcut=None):
        # wrap first: the neighbour images from topology() must refer to the same coordinates as self.F (a POSCAR may
        # hold fractional coordinates outside [0, 1))
        F = s.frac_coords % 1.0
        F[F >= 1.0] = 0.0                                   # (-1e-17) % 1.0 == 1.0
        s = Structure(s.lattice, s.species, F)
        self.s, self.t = s, tmpl
        self.L, self.F = s.lattice.matrix, F
        self.xcut = xcut or {}
        T = topology(s, self.xcut)
        self.T = T
        self.els = T["els"]
        self.metal = [k for k in range(len(self.els)) if T["is_metal"][k]]
        self.nB = len(self.metal)
        self._framework()
        self._molecules()

    # ---- inorganic layer
    def _framework(self):
        T, F, L, els = self.T, self.F, self.L, self.els
        self.oct = []
        for a in self.metal:
            nb = sorted(T["mx"][a], key=lambda t: t[2])
            rec = dict(idx=a, el=els[a], cn=len(nb), dists=sorted(T["allx"][a]))
            if len(nb) == 6:
                V = np.array([(F[b] + g - F[a]) @ L for b, g, _ in nb])
                d = np.linalg.norm(V, axis=1)
                U = V / d[:, None]
                A = np.degrees(np.arccos(np.clip(U @ U.T, -1, 1)))
                cis = np.sort(A[np.triu_indices(6, 1)])[:12]
                share = [len(T["xmetal"][b]) for b, g, _ in nb]
                term = [q for q, c in enumerate(share) if c == 1]
                bneigh, bxb = set(), []
                for b, g, _ in nb:
                    for m, gm in T["xmetal"][b]:
                        key = (m, tuple(g + gm))
                        if key == (a, (0, 0, 0)):
                            continue
                        bneigh.add(key)
                        xa = (F[a] - F[b] - g) @ L
                        xm = (F[m] + gm - F[b]) @ L
                        bxb.append(math.degrees(math.acos(np.clip(xa @ xm / np.linalg.norm(xa) / np.linalg.norm(xm), -1, 1))))
                rec.update(d=d.tolist(), X=[els[b] for b, g, _ in nb], variance=float(((cis - 90) ** 2).sum() / 11),
                           n_bridge=sum(c >= 2 for c in share), n_term=len(term), max_share=max(share),
                           n_Bneigh=len(bneigh), bxb=bxb,
                           term_angle=float(A[term[0], term[1]]) if len(term) == 2 else None,
                           bvs=float(sum(math.exp((bv_r0(els[a], els[b]) - dq) / 0.37) for (b, g, _), dq in zip(nb, d))))
            self.oct.append(rec)
        fw_nodes = self.metal + list(T["xmetal"])
        self.layers = periodic_components(fw_nodes, [(a, b, g) for a in self.metal for b, g, _ in T["mx"][a]])
        # layer normal from the in-layer lattice translations of the first 2D component
        self.normal = None
        for c in self.layers:
            if c["rank"] == 2:
                cyc = np.array(c["cycles"], float) @ L
                best = None
                for i in range(len(cyc)):
                    for j in range(i + 1, len(cyc)):
                        n = np.cross(cyc[i], cyc[j])
                        if np.linalg.norm(n) > 1e-3 and (best is None or np.linalg.norm(n) < np.linalg.norm(best)):
                            best = n
                if best is not None:
                    self.normal = best / np.linalg.norm(best)
                    break
        self.layer_spacing = self.layer_heights = None
        if self.normal is not None and self.metal:
            imgs = np.array([(a, b, c) for a in range(-2, 3) for b in range(-2, 3) for c in range(-2, 3)])
            P = (F[self.metal][None] + imgs[:, None]).reshape(-1, 3) @ L
            h = np.sort(P @ self.normal)
            clusters, cur = [], [h[0]]
            for x in h[1:]:
                if x - cur[-1] < 2.0:
                    cur.append(x)
                else:
                    clusters.append(np.mean(cur))
                    cur = [x]
            clusters.append(np.mean(cur))
            gaps = np.diff(clusters)
            if len(gaps) >= 3:
                self.layer_spacing = float(np.median(gaps[1:-1] if len(gaps) > 4 else gaps))
                self.layer_heights = np.array(clusters)

    # ---- organic molecules
    def _molecules(self):
        T, F, L, els = self.T, self.F, self.L, self.els
        comps = periodic_components(T["org"], [(i, j, g) for i, j, g, _ in T["bonds"]])
        self.mols = []
        for c in comps:
            atoms = c["nodes"]
            loc = {k: n for n, k in enumerate(atoms)}
            xyz = np.array([(F[k] + c["off"][k]) @ L for k in atoms])
            G = nx.Graph()
            for k in atoms:
                G.add_node(loc[k], el=els[k])
            for i, j, g, d in T["bonds"]:
                if i in loc and j in loc:
                    G.add_edge(loc[i], loc[j])
            rec = dict(atoms=atoms, off=c["off"], xyz=xyz, G=G, rank=c["rank"],
                       elements=collections.Counter(els[k] for k in atoms))
            rec["mapping"], rec["diagnosis"] = self._match(rec)
            self.mols.append(rec)

    def _match(self, rec):
        """Map a structure molecule onto the template (heavy graph labelled with element + H count)."""
        t, G = self.t, rec["G"]
        if rec["rank"] > 0:
            return None, "polymeric organic network (bonded to its own periodic image)"
        heavy = [n for n in G if G.nodes[n]["el"] != "H"]
        hc = {n: sum(1 for x in G[n] if G.nodes[x]["el"] == "H") for n in heavy}
        free_h = sum(1 for n in G if G.nodes[n]["el"] == "H" and G.degree(n) == 0)
        H = nx.Graph()
        for n in heavy:
            H.add_node(n, lab=f"{G.nodes[n]['el']}{hc[n]}", el=G.nodes[n]["el"])
        H.add_edges_from((a, b) for a, b in G.edges() if a in hc and b in hc)
        gm = nx.algorithms.isomorphism.GraphMatcher(H, t.heavy, node_match=lambda a, b: a["lab"] == b["lab"])
        if len(heavy) == t.heavy.number_of_nodes() and free_h == 0 and gm.is_isomorphic():
            mp = dict(gm.mapping)
            full = dict(mp)                                  # heavy struct -> template idx; add H pairwise
            for n in heavy:
                for h_s, h_t in zip(sorted(x for x in G[n] if G.nodes[x]["el"] == "H"), t.h_of.get(mp[n], [])):
                    full[h_s] = h_t
            return full, "match"
        # diagnose
        gm2 = nx.algorithms.isomorphism.GraphMatcher(H, t.heavy, node_match=lambda a, b: a["el"] == b["el"])
        if len(heavy) == t.heavy.number_of_nodes() and gm2.is_isomorphic():
            mp = gm2.mapping
            diff = collections.Counter()
            for n in heavy:
                want = t.heavy.nodes[mp[n]]["lab"]
                d = hc[n] - int(want[len(G.nodes[n]["el"]):])
                if d:
                    diff[G.nodes[n]["el"]] += d
            parts = [f"{abs(v)} {'extra' if v > 0 else 'missing'} H on {e}" for e, v in sorted(diff.items())]
            if free_h:
                parts.append(f"{free_h} unbonded H")
            return None, "wrong H count: " + ", ".join(parts)
        if free_h and len(heavy) == 0:
            return None, f"stray H atom(s) not bonded to any molecule"
        return None, f"different molecule: {formula(rec['elements'])} instead of {t.formula}"

    def template_coords(self, rec):
        """RDKit template (with H) carrying this molecule's coordinates."""
        m = Chem.Mol(self.t.molH)
        conf = Chem.Conformer(m.GetNumAtoms())
        inv = {v: k for k, v in rec["mapping"].items()}
        for ti in range(m.GetNumAtoms()):
            p = rec["xyz"][inv[ti]]
            conf.SetAtomPosition(ti, Point3D(*map(float, p)))
        m.RemoveAllConformers()
        m.AddConformer(conf, assignId=True)
        return m


# --------------------------------------------------------------------------------------------- checks
def poscar_layout(lines):
    """Strict VASP 5 layout: (problem or None, element symbols, index of the first line after the atom lines)."""
    if len(lines) < 9:
        return (f"only {len(lines)} lines: a POSCAR has a comment, a scale factor, 3 lattice vectors, the elements, "
                "their counts, Direct or Cartesian, and one line per atom"), [], 0
    species, counts = lines[5].split(), lines[6].split()
    if not species or all(re.fullmatch(r"\d+", x) for x in species):
        return "line 6 must list the element symbols (VASP 5 format), with their counts on line 7", [], 0
    if not all(re.fullmatch(r"\d+", x) for x in counts):
        return "line 7 must give one whole-number count per element on line 6", species, 0
    if len(counts) != len(species):
        return f"line 6 lists {len(species)} element(s) but line 7 gives {len(counts)} count(s)", species, 0
    first = 9 if lines[7].strip()[:1].lower() == "s" else 8   # after an optional "Selective dynamics" line
    n = sum(map(int, counts))
    if len(lines) < first + n:
        return f"line 7 counts {n} atoms but only {max(len(lines) - first, 0)} atom lines follow", species, 0
    return None, species, first + n


def read_structure(poscar):
    """Return (structure, list of (name, passed, message, hard))."""
    out = []
    text = poscar
    if isinstance(poscar, str) and "\n" not in poscar and os.path.exists(poscar):
        with open(poscar, encoding="latin-1") as fh:
            text = fh.read()
    if re.search(r"(?im)^[ \t]*data_", text) and re.search(r"(?i)_cell_length_a", text):
        return None, [("parse", False, "this is a CIF: give the structure as a VASP 5 POSCAR", True)]
    lines = text.splitlines()
    problem, species, end = poscar_layout(lines)
    if problem:
        return None, [("parse", False, problem, True)]
    # both readers get exactly the declared atom lines; anything after them is reported below
    body = "\n".join(lines[:end]) + "\n"
    try:
        with warnings.catch_warnings(record=True):
            warnings.simplefilter("always")
            s = Poscar.from_str(body, read_velocities=False).structure
    except Exception as e:
        return None, [("parse", False, f"pymatgen cannot read the POSCAR ({type(e).__name__}: {str(e)[:120]})", True)]
    out.append(("parse", True, "POSCAR read by pymatgen", True))
    extra = next((k for k in range(end, len(lines)) if lines[k].strip()), None)
    out.append(("single_structure", extra is None, "one structure" if extra is None else
                f"text after the {len(s)} atom lines (from line {extra + 1}): give exactly one structure and nothing after it", True))
    bad = [x for x in species if x in ("D", "T") or not Element.is_valid_symbol(x)]
    if bad:
        out.append(("elements_valid", False, f"not element symbols on line 6: {' '.join(dict.fromkeys(bad))}", True))
        return None, out
    if len(s) > 4000 or s.volume / max(len(s), 1) < 3.0:
        out.append(("size", False, f"{len(s)} atoms in {s.volume:.0f} A^3 is not a physical cell", True))
        return None, out
    try:
        import ase.io
        with contextlib.redirect_stderr(io.StringIO()), warnings.catch_warnings():
            warnings.simplefilter("ignore")
            a = ase.io.read(io.StringIO(body), format="vasp")
        diff = ase_disagreement(a, s)
        out.append(("ase_readable", diff is None, "ASE reads the same cell and atoms" if diff is None else diff, True))
    except Exception as e:
        out.append(("ase_readable", False, f"ASE cannot read the POSCAR ({type(e).__name__})", True))
    return s, out


def load_structure(path):
    """Structure of a reference POSCAR, read like a generated one; raises if any file check fails."""
    s, checks = read_structure(path)
    if s is None or not all(ok for _, ok, _, _ in checks):
        raise ValueError(f"{path}: " + "; ".join(m for _, ok, m, _ in checks if not ok))
    return s


def to_poscar(obj):
    """POSCAR text in the reference format (ase.io.vasp.write_vasp, Direct, atom order kept) of a Structure or Atoms."""
    from ase.io.vasp import write_vasp
    from pymatgen.io.ase import AseAtomsAdaptor
    buf = io.StringIO()
    write_vasp(buf, AseAtomsAdaptor.get_atoms(obj) if isinstance(obj, Structure) else obj, direct=True, sort=False)
    return buf.getvalue()


def ase_disagreement(a, s, tol=0.02):
    """None if ASE (a) and pymatgen (s) read the same cell and the same atoms within tol A; otherwise what differs."""
    if len(a) != len(s):
        return f"ASE reads {len(a)} atoms, pymatgen {len(s)}"
    if not np.allclose(a.cell.cellpar(), s.lattice.parameters, atol=1e-3):
        return "ASE and pymatgen read different cells"
    wrap = lambda f: np.where(f % 1.0 >= 1.0, 0.0, f % 1.0)
    fa, fp = wrap(a.get_scaled_positions(wrap=False)), wrap(s.frac_coords)
    ea, ep = np.array(a.get_chemical_symbols()), np.array([x.specie.symbol for x in s])
    worst = 0.0
    for e in set(ep) | set(ea):
        P, Q = fa[ea == e], fp[ep == e]
        if len(P) != len(Q):
            return f"ASE reads {len(P)} {e}, pymatgen {len(Q)}"
        for U, V in ((P, Q), (Q, P)):
            _, k = cKDTree(V, boxsize=1.0).query(U)
            d = U - V[k]
            d -= np.round(d)
            worst = max(worst, float(np.linalg.norm(d @ s.lattice.matrix, axis=1).max()))
    return None if worst <= tol else f"ASE and pymatgen place atoms up to {worst:.2f} A apart"


def check_chemistry(A, B, X, rep):
    t, els = A.t, A.els
    allowed = set(t.elements) | {B, X}
    extra = sorted(set(els) - allowed)
    rep.add("chemistry", "elements", not extra, hard=True, weight=0.5,
            msg="only the input elements are present" if not extra else f"unexpected element(s) {extra}")
    mols = A.mols
    n_ok = sum(1 for m in mols if m["mapping"] is not None)
    if not mols:
        rep.add("chemistry", "spacer_identity", False, hard=True, weight=2.0, msg="no organic molecules found")
    else:
        diag = collections.Counter(m["diagnosis"] for m in mols if m["mapping"] is None)
        rep.add("chemistry", "spacer_identity", n_ok == len(mols), score=n_ok / len(mols), hard=True, weight=2.0,
                msg=(f"all {len(mols)} organic molecules are the input cation {t.smiles}" if n_ok == len(mols) else
                     f"{len(mols) - n_ok} of {len(mols)} organic molecules are not the input cation: "
                     + "; ".join(f"{n} x {d}" for d, n in diag.most_common(4))),
                values=dict(n_molecules=len(mols), n_correct=n_ok))
    h_bad = [m for m in mols if m["diagnosis"].startswith("wrong H count") or m["diagnosis"].startswith("stray H")]
    rep.add("chemistry", "hydrogens", not h_bad and not A.T["multi_h"], hard=True, weight=1.0,
            msg="every molecule has the right number of H" if not h_bad and not A.T["multi_h"] else
            (f"{len(h_bad)} molecule(s) with wrong H count" if h_bad else f"{len(A.T['multi_h'])} H shared by two atoms (overlap)"))
    need = 2 * A.nB
    have = n_ok * t.charge
    other = len(mols) - n_ok
    ok = A.nB > 0 and have == need and other == 0
    if A.nB == 0:
        msg = "no B-site metal, so the cell cannot be charge-balanced"
    elif ok:
        msg = f"{n_ok} cations x ({t.charge:+d}) balance {A.nB} [{B}{X}4]2- units"
    else:
        msg = (f"the input cations carry {have:+d}, but {A.nB} [{B}{X}4]2- units need {need:+d} "
               f"({need // max(t.charge, 1)} input cations expected, {n_ok} found)")
        if other:
            msg += f"; {other} other organic species present"
    rep.add("chemistry", "charge_balance", ok, hard=True, weight=1.5, msg=msg, values=dict(cation_charge=have, charge_needed=need))
    if t.has_stereo:
        good = 0
        for m in mols:
            if m["mapping"] is None:
                continue
            mol3d = A.template_coords(m)
            Chem.AssignStereochemistryFrom3D(mol3d)
            for a, ta in zip(mol3d.GetAtoms(), t.molH.GetAtoms()):
                if ta.GetChiralTag() == Chem.ChiralType.CHI_UNSPECIFIED:
                    a.SetChiralTag(Chem.ChiralType.CHI_UNSPECIFIED)
            for b, tb in zip(mol3d.GetBonds(), t.molH.GetBonds()):
                if tb.GetStereo() == Chem.BondStereo.STEREONONE:
                    b.SetStereo(Chem.BondStereo.STEREONONE)
            Chem.AssignStereochemistry(mol3d, cleanIt=True, force=True)
            got = Chem.MolToSmiles(Chem.RemoveHs(mol3d))
            ok_m = got == t.iso
            if not ok_m and t.racemic_group:
                mir = Chem.RWMol(Chem.RemoveHs(mol3d))
                for a in mir.GetAtoms():
                    if a.GetChiralTag() == Chem.ChiralType.CHI_TETRAHEDRAL_CW:
                        a.SetChiralTag(Chem.ChiralType.CHI_TETRAHEDRAL_CCW)
                    elif a.GetChiralTag() == Chem.ChiralType.CHI_TETRAHEDRAL_CCW:
                        a.SetChiralTag(Chem.ChiralType.CHI_TETRAHEDRAL_CW)
                ok_m = Chem.MolToSmiles(mir) == t.iso
            good += ok_m
        n = max(n_ok, 1)
        rep.add("chemistry", "stereochemistry", n_ok > 0 and good == n_ok, score=good / n, hard=True, weight=1.0,
                msg=(f"all {n_ok} cations have the configuration in the SMILES" if n_ok and good == n_ok else
                     f"{n_ok - good} of {n_ok} cations have the wrong configuration (mirror image / cis-trans)"),
                values=dict(n_wrong=n_ok - good))


def check_framework(A, B, X, rep):
    T, els = A.T, A.els
    metals = sorted({els[k] for k in A.metal})
    rep.add("framework", "B_site", metals == [B], hard=True,
            msg=f"B site is {B}" if metals == [B] else f"B-site metal(s) {metals or 'none'} instead of {B}")
    fx = sorted({els[k] for k in T["xmetal"]})
    xb = len(T["xmetal"]) / A.nB if A.nB else 0
    ok = fx == [X] and abs(xb - 4) < 1e-6 and not T["free"]
    msg = f"framework is {B}{X}4 (X/B = 4)" if ok else \
        f"framework halide(s) {fx or 'none'}, X/B = {xb:.2f} (expected {X}, 4)" + (f", {len(T['free'])} halide(s) bonded to nothing" if T["free"] else "")
    rep.add("framework", "X_site_stoichiometry", ok, hard=True, msg=msg, values=dict(X_per_B=xb, n_free_X=len(T["free"])))
    if not A.nB:
        for name in ("octahedra", "corner_sharing", "layer_2D", "orientation_100"):
            rep.add("framework", name, False, hard=True, msg="no B-site metal")
        return
    oct6 = [o for o in A.oct if o["cn"] == 6]
    bad_cn = [o for o in A.oct if o["cn"] != 6]
    if bad_cn:
        o = bad_cn[0]
        cut = A.xcut.get((o["el"], X), XCUT[X])
        nxt = f"; the next at {o['dists'][o['cn']]:.2f} A" if len(o["dists"]) > o["cn"] else ""
    rep.add("framework", "octahedra", not bad_cn, score=len(oct6) / A.nB, hard=True,
            msg=f"all {A.nB} B are octahedral" if not bad_cn else
            f"{len(bad_cn)} of {A.nB} B are not 6-coordinated (e.g. {o['el']}{o['idx']}: {o['cn']} halides within the "
            f"{o['el']}-{X} bond cut-off {cut:.2f} A{nxt})",
            values=dict(n_B=A.nB, n_octahedral=len(oct6)))
    corner = [o for o in oct6 if o["n_bridge"] == 4 and o["n_term"] == 2 and o["n_Bneigh"] == 4 and o["max_share"] <= 2]
    rep.add("framework", "corner_sharing", len(corner) == A.nB, score=len(corner) / A.nB, hard=True,
            msg="every octahedron shares 4 corners with 4 neighbours (2 terminal X)" if len(corner) == A.nB else
            f"{A.nB - len(corner)} of {A.nB} octahedra are not 4-corner-shared with 2 terminal X "
            "(edge/face sharing, missing bridges or isolated units)", values=dict(n_corner_shared=len(corner)))
    ranks = [c["rank"] for c in A.layers]
    two_d = bool(ranks) and all(r == 2 for r in ranks)
    rep.add("framework", "layer_2D", two_d, hard=True,
            msg=f"{len(ranks)} inorganic layer(s), each a 2D network" if two_d else
            f"inorganic connectivity has dimensionality {sorted(set(ranks))} (needs 2 for every layer)",
            values=dict(n_layers=len(ranks), n_not_2D=sum(r != 2 for r in ranks)))
    trans = [o for o in corner if o["term_angle"] is not None and o["term_angle"] > 150]
    rep.add("framework", "orientation_100", bool(corner) and len(trans) == A.nB, score=len(trans) / A.nB, hard=True,
            msg="terminal X are trans on every B (<100> layer)" if bool(corner) and len(trans) == A.nB else
            f"terminal X trans on {len(trans)} of {A.nB} B (cis terminal X = corrugated <110>-type layer)",
            values=dict(n_trans=len(trans)))


def check_inorganic(A, B, X, calib, rep):
    """B-X lengths, bond-valence sums and octahedral angle variance against the calibrated limits. B-X-B angles are not
    graded (evaluation only): X...X contacts stop corner-sharing layers folding below ~130 deg."""
    cls, pooled, mg, sv = calib["classes"][f"{B}-{X}"], calib["pooled"], CALIB["margin"], CALIB["severe"]
    oct6 = [o for o in A.oct if o["cn"] == 6]
    if not oct6:
        return                                            # nothing to grade: the group counts 0 (framework checks fail)
    ds = [d for o in oct6 for d in o["d"]]
    lo, hi = cls["BX_lo"] - mg["BX"], cls["BX_hi"] + mg["BX"]
    out = [d for d in ds if d < lo or d > hi]
    worst = max((max(lo - d, d - hi) for d in out), default=0.0)
    rep.add("inorganic", "BX_lengths", not out, score=1 - len(out) / len(ds), severe=worst > sv["BX"],
            msg=f"{B}-{X} bonds {min(ds):.2f}-{max(ds):.2f} A, within {lo:.2f}-{hi:.2f} A" if not out else
            f"{len(out)} of {len(ds)} {B}-{X} bonds outside {lo:.2f}-{hi:.2f} A (range {min(ds):.2f}-{max(ds):.2f} A)",
            values=dict(BX_min=min(ds), BX_max=max(ds), n_out=len(out)))
    bvs = [o["bvs"] for o in oct6]
    dev = max(abs(v - cls["BVS_median"]) for v in bvs)
    lim = pooled["BVS_dev_hi"] + mg["BVS"]
    rep.add("inorganic", "bond_valence", dev <= lim, score=1.0 if dev <= lim else max(0.0, 1 - (dev - lim) / 0.5),   # generic BV parameters: never severe
            msg=f"{B} bond-valence sums {min(bvs):.2f}-{max(bvs):.2f}, at most {dev:.2f} from the {B}-{X} median "
            f"{cls['BVS_median']:.2f} (limit {lim:.2f})", values=dict(BVS_min=min(bvs), BVS_max=max(bvs), BVS_max_dev=dev))
    var = max(o["variance"] for o in oct6)
    lim = cls["variance_hi"] + mg["variance"]
    rep.add("inorganic", "octahedral_variance", var <= lim, score=1.0 if var <= lim else max(0.0, 1 - (var - lim) / lim),
            msg=f"octahedral angle variance up to {var:.0f} deg^2 (limit {lim:.0f})", values=dict(variance_max=var))


def organic_geometry(A):
    """Every bond length and bond angle of the molecules that are the input cation, as deviations from the reference
    values of the input (Template.ref_bonds / ref_angles), per GEOM_CLASSES: {class: [(deviation, atoms, value, ref,
    (molecule, centre))]}. Bonds or angles with an H are classed apart (X-ray X-H bonds are short)."""
    t, out = A.t, {c: [] for c in GEOM_CLASSES}
    for mi, m in enumerate(A.mols):
        if m["mapping"] is None:
            continue
        inv = {v: k for k, v in m["mapping"].items()}
        xyz = m["xyz"][[inv[ti] for ti in range(len(t.symbols))]]          # in template atom order
        for (i, j), r0 in t.ref_bonds.items():
            d = float(np.linalg.norm(xyz[i] - xyz[j]))
            out["bond_H" if "H" in (t.symbols[i], t.symbols[j]) else "bond_heavy"].append((d - r0, (i, j), d, r0, (mi, None)))
        for (i, j, k), th0 in t.ref_angles.items():
            u, v = xyz[i] - xyz[j], xyz[k] - xyz[j]
            th = math.degrees(math.acos(np.clip(u @ v / max(np.linalg.norm(u) * np.linalg.norm(v), 1e-12), -1, 1)))
            out["angle_H" if "H" in (t.symbols[i], t.symbols[k]) else "angle_heavy"].append((th - th0, (i, j, k), th, th0, (mi, j)))
    return out


def check_molecular(A, calib, rep):
    """Organic bond lengths and angles against the optimised input cation (reference_geometry), with tolerances
    calibrated on the training structures. Bonds are graded one by one, angles per centre atom."""
    G = organic_geometry(A)
    if not any(G.values()):
        return                                            # no molecule is the input cation: the group counts 0
    org, mg, sv, sym = calib["organic"], CALIB["margin"], CALIB["severe"], A.t.symbols
    for name, kind, unit, classes in (("organic_bonds", "bond", "A", ("bond_heavy", "bond_H")),
                                      ("organic_angles", "angle", "deg", ("angle_heavy", "angle_H"))):
        units, bad, severe, worst = set(), set(), False, None
        for c in classes:
            lo, hi = org[c]["lo"] - mg[kind], org[c]["hi"] + mg[kind]
            for n_item, (dev, atoms, val, ref, centre) in enumerate(G[c]):
                key = centre if kind == "angle" else (c, n_item)
                units.add(key)
                out = max(lo - dev, dev - hi, 0.0)
                if out > 0:
                    bad.add(key)
                    severe |= out > sv["bond_H" if c == "bond_H" else kind]
                    if worst is None or out > worst[0]:
                        worst = (out, f"{'-'.join(sym[x] for x in atoms)} {val:.2f} {unit} "
                                      f"(MMFF94 {ref:.2f}, allowed {ref + lo:.2f}-{ref + hi:.2f})")
        what = "bond lengths" if kind == "bond" else "bond angles"
        rep.add("molecular", name, not bad, score=1 - len(bad) / len(units), severe=severe,
                msg=f"organic {what} within the calibrated range around the MMFF94-optimised cation" if not bad else
                f"{len(bad)} of {len(units)} {'organic bonds' if kind == 'bond' else 'atoms with bond angles'} outside "
                f"the calibrated range around the MMFF94-optimised cation; worst {worst[1]}",
                values=dict(n_bad=len(bad), worst_dev=worst[0] if worst else 0.0))


def nonbonded_contacts(A):
    """The non-bonded contacts the sterics check grades, as (kind, value, d, i, j): kind "overlap" (d < 1 A), "metal"
    (a B-site metal and a non-framework atom; value = d), "hbond" (N/O-H...acceptor; value = d), "vdw_H" (an H or a
    halogen bond involved) or "vdw_heavy" (value = d / sum of van der Waals radii). Pairs within one octahedron or within
    three bonds of one molecule are left out."""
    els, T = A.els, A.T
    bset = {(i, j, tuple(g)) for i, j, g, _ in T["bonds"]}
    xset = set(T["xmetal"])
    mol_of, off_of, graph_of = {}, {}, {}
    for mi, m in enumerate(A.mols):
        loc = {k: n for n, k in enumerate(m["atoms"])}
        for k in m["atoms"]:
            mol_of[k], off_of[k] = mi, m["off"][k]
        graph_of[mi] = (m["G"], loc)
    parent, deg = collections.defaultdict(list), collections.Counter()
    for i, j, g, d in T["bonds"]:
        deg[i] += 1
        deg[j] += 1
        if els[i] == "H":
            parent[i].append(j)
        if els[j] == "H":
            parent[j].append(i)
    sp_cache, out = {}, []
    for i, j, g, d in T["pairs"]:
        if (i, j, tuple(g)) in bset:
            continue
        ei, ej = els[i], els[j]
        fi, fj = (T["is_metal"][i] or i in xset), (T["is_metal"][j] or j in xset)
        if fi and fj:
            if T["is_metal"][i] or T["is_metal"][j]:
                continue
            if {m for m, _ in T["xmetal"][i]} & {m for m, _ in T["xmetal"][j]}:
                continue
        if i in mol_of and j in mol_of and mol_of[i] == mol_of[j] and (off_of[j] - off_of[i] == g).all():
            G, loc = graph_of[mol_of[i]]
            key = (mol_of[i], i)
            if key not in sp_cache:
                sp_cache[key] = nx.single_source_shortest_path_length(G, loc[i], cutoff=3)
            if loc[j] in sp_cache[key]:
                continue
        if d < 1.0:
            out.append(("overlap", d, d, i, j))
        elif (T["is_metal"][i] and not fj) or (T["is_metal"][j] and not fi):
            out.append(("metal", d, d, i, j))
        else:
            hb = None
            for h, acc in ((i, j), (j, i)):
                if els[h] == "H" and parent.get(h) and els[parent[h][0]] in ("N", "O") and els[acc] in HB_MIN \
                        and not (els[acc] == "N" and deg[acc] >= 4):
                    hb = els[acc]
            if hb:
                out.append(("hbond", d, d, i, j))
                continue
            halogen_bond = any(els[x] in HALO and x not in xset and els[y] in ("N", "O", "S") + HALO for x, y in ((i, j), (j, i)))
            r = d / (VDW.get(ei, 2.0) + VDW.get(ej, 2.0))
            out.append(("vdw_H" if ("H" in (ei, ej) or halogen_bond) else "vdw_heavy", r, d, i, j))
    return out


def check_sterics(A, calib, rep):
    """Non-bonded contacts: overlaps, van der Waals clashes, too-short H bonds, organic atoms too close to a B-site metal.
    The van der Waals and metal limits are calibrated on the training structures; H-bond limits are HB_MIN."""
    lim, els, mg, sv = calib["contacts"], A.els, CALIB["margin"], CALIB["severe"]
    vdw_lim = {k: lim[k] - mg["contact"] for k in ("vdw_H", "vdw_heavy")}
    metal_lim = lim["metal"] - mg["metal"]
    bad, warn, overlap, rmin = [], 0, 0, None
    for kind, v, d, i, j in nonbonded_contacts(A):
        ei, ej = els[i], els[j]
        if kind == "overlap":
            overlap += 1
            bad.append((0.0, True, f"atoms overlap: {ei}...{ej} {d:.2f} A"))
        elif kind == "metal":
            if d < metal_lim:
                bad.append((d / metal_lim, d < metal_lim - sv["metal"], f"{ei}...{ej} {d:.2f} A (an organic atom this close to "
                                                                          f"{ei if A.T['is_metal'][i] else ej}; limit {metal_lim:.2f} A)"))
        elif kind == "hbond":
            acc = ej if els[i] == "H" else ei
            r = d / (VDW.get(ei, 2.0) + VDW.get(ej, 2.0))
            if d < HB_MIN[acc]:
                bad.append((r, r < sv["contact"], f"H-bond too short: {ei}...{ej} {d:.2f} A"))
        else:
            rmin = v if rmin is None else min(rmin, v)
            if v < vdw_lim[kind]:
                bad.append((v, v < sv["contact"], f"clash {ei}...{ej} {d:.2f} A ({v:.2f} x vdW, limit {vdw_lim[kind]:.2f})"))
            elif v < vdw_lim[kind] + 0.08:
                warn += 1
    bad.sort(key=lambda t: t[0])
    rep.add("sterics", "contacts", not bad, score=max(0.0, 1 - 0.1 * len(bad)) if not overlap else 0.0,
            severe=any(t[1] for t in bad),
            msg=("no clashes between non-bonded atoms" + (f" ({warn} close contacts)" if warn else "")) if not bad else
            f"{len(bad)} clash(es); worst: " + "; ".join(t[2] for t in bad[:3]),
            values=dict(n_clashes=len(bad), n_overlaps=overlap, n_close=warn, min_vdw_ratio=rmin))


def check_packing(A, calib, rep):
    """Empty voids (the largest probe sphere that fits between van der Waals spheres) and density (the packing
    coefficient against the value expected for the size of the input cation; one-sided: only too little matter)."""
    cav, pc = cavity_and_packing(A.L, A.F, A.els)
    lim = calib["pooled"]["cavity_hi"] + CALIB["margin"]["cavity"]
    rep.add("packing", "voids", cav <= lim, score=1.0 if cav <= lim else max(0.0, 1 - (cav - lim) / 1.0),
            severe=cav > lim + CALIB["severe"]["cavity"], values=dict(cavity=cav),
            msg=f"no empty voids (largest probe that fits: {cav:.2f} A, limit {lim:.2f})" if cav <= lim else
            f"empty void: a {cav:.2f} A probe fits (limit {lim:.2f} A); molecules missing or poorly packed")
    den, sv = calib["density"], CALIB["severe"]["density"]
    lo = den["a"] + den["b"] * math.log(A.t.organic_volume) + den["resid_lo"] - CALIB["margin"]["density"]
    short = lo - pc
    rep.add("packing", "density", short <= 0, score=1.0 if short <= 0 else max(0.0, 1 - short / sv), severe=short > sv,
            values=dict(packing=pc, packing_min=lo),
            msg=f"packing coefficient {pc:.3f} (fraction of the cell inside van der Waals spheres; at least {lo:.3f} "
                f"for this cation)" if short <= 0 else
            f"too little matter in the cell: packing coefficient {pc:.3f}, at least {lo:.3f} for this cation "
            "(layers too far apart or cell too large)")


# --------------------------------------------------------------------------------------------- descriptors
def layer_geometry(A):
    """Octahedral tilt and rotation, in-plane shear and stacking of the inorganic layers (None when undefined):
    oct_tilt      mean angle between the trans terminal X axis and the layer normal (out-of-plane tilt)
    oct_rotation  mean in-plane angle between B -> bridging X and B -> the B behind it (in-plane rotation)
    BB_shear      mean |cis B...B...B angle - 90| in the layer plane
    layer_offset  in-plane shift between adjacent layers in units of the B...B lattice, each component folded to
                  [0, 1/2], as |(u, v)|: 0 eclipsed, 0.5 half a cell along one axis, 0.707 (1/2, 1/2)"""
    T, F, L, n = A.T, A.F, A.L, A.normal
    D = dict(oct_tilt=None, oct_rotation=None, BB_shear=None, layer_offset=None)
    if n is None:
        return D
    proj = lambda v: v - (v @ n) * n
    ang = lambda u, v: math.degrees(math.atan2(np.linalg.norm(np.cross(u, v)), u @ v))   # stable near 0 and 180 deg
    tilt, rot, shear, bb = [], [], [], []
    for a in A.metal:
        if len(T["mx"][a]) != 6:
            continue
        term, P = [], []
        for b, g, _ in T["mx"][a]:
            vx = (F[b] + g - F[a]) @ L
            if len(T["xmetal"][b]) == 1:
                term.append(vx)
                continue
            for m, gm in T["xmetal"][b]:
                if m == a and not (g + gm).any():
                    continue
                vb = proj((F[m] + g + gm - F[a]) @ L)
                rot.append(ang(proj(vx), vb))
                P.append(vb)
        if len(term) == 2:
            u = term[0] - term[1]
            tilt.append(math.degrees(math.atan2(np.linalg.norm(np.cross(u, n)), abs(u @ n))))
        shear += [abs(t - 90) for i in range(len(P)) for j in range(i + 1, len(P)) if (t := ang(P[i], P[j])) < 135]
        bb += P
    D.update(oct_tilt=float(np.mean(tilt)) if tilt else None, oct_rotation=float(np.mean(rot)) if rot else None,
             BB_shear=float(np.mean(shear)) if shear else None)
    if not bb or not A.layer_spacing:
        return D
    # B...B lattice of the layers: the bridged B...B vectors fall into two directions; the mean of each (signs aligned)
    bb.sort(key=np.linalg.norm)
    cos = lambda u, v: u @ v / np.linalg.norm(u) / np.linalg.norm(v)
    g1 = [v if cos(v, bb[0]) > 0 else -v for v in bb if abs(cos(v, bb[0])) > 0.7]
    rest = [v for v in bb if abs(cos(v, bb[0])) <= 0.7]
    if not rest:
        return D
    g2 = [v if cos(v, rest[0]) > 0 else -v for v in rest]
    E = np.array([np.mean(g1, axis=0), np.mean(g2, axis=0)]).T
    Bpos = np.array([(F[k] + c["off"][k]) @ L for c in A.layers if c["rank"] == 2 for k in c["nodes"] if T["is_metal"][k]])
    imgs = np.array([(i, j, k) for i in range(-2, 3) for j in range(-2, 3) for k in range(-2, 3)]) @ L
    Q = (Bpos[None] + imgs[:, None]).reshape(-1, 3)
    offs = []
    for P0 in Bpos:                                       # every B of the cell against every B of the next layer up
        for q in Q[np.abs((Q - P0) @ n - A.layer_spacing) < 2.0]:
            uv = np.linalg.lstsq(E, proj(q - P0), rcond=None)[0]
            offs.append(np.sort(np.abs(uv - np.round(uv))))
    if offs:
        D["layer_offset"] = float(np.hypot(*np.mean(offs, axis=0)))
    return D


def descriptors(A, X):
    """Structure descriptors compared with the references (None when undefined)."""
    oct6 = [o for o in A.oct if o["cn"] == 6]
    D = dict.fromkeys(DESCRIPTOR_NAMES)
    if not A.nB:
        return D
    D["volume_per_B"] = A.s.volume / A.nB
    if A.layer_spacing:
        D["layer_spacing"] = A.layer_spacing
        D["area_per_B"] = D["volume_per_B"] / A.layer_spacing
    if oct6:
        D["mean_BX"] = float(np.mean([d for o in oct6 for d in o["d"]]))
        bxb = [x for o in oct6 for x in o["bxb"]]
        D["mean_BXB"] = float(np.mean(bxb)) if bxb else None
        D["variance"] = float(np.mean([o["variance"] for o in oct6]))
        D.update(layer_geometry(A))
    good = [m for m in A.mols if m["mapping"] is not None]
    if good and A.normal is not None:
        tilts, depth, contacts = [], [], []
        xs = list(A.T["xmetal"])
        Xc = np.array([A.F[k] @ A.L for k in xs]) if xs else np.zeros((0, 3))
        imgs = np.array([(a, b, c) for a in (-1, 0, 1) for b in (-1, 0, 1) for c in (-1, 0, 1)]) @ A.L
        Xall = (Xc[None] + imgs[:, None]).reshape(-1, 3) if len(Xc) else Xc
        tree = cKDTree(Xall) if len(Xall) else None
        for m in good:
            inv = {v: k for k, v in m["mapping"].items()}
            hv = np.array([m["xyz"][n] for n in m["G"] if m["G"].nodes[n]["el"] != "H"])
            if len(hv) >= 2:
                c = hv - hv.mean(0)
                axis = np.linalg.svd(c)[2][0]
                tilts.append(math.degrees(math.acos(min(1.0, abs(axis @ A.normal)))))
            for tn in A.t.ammonium_N:
                # home cell: the X images and layer heights surround it, wherever the whole molecule was unwrapped to
                p = (np.linalg.solve(A.L.T, m["xyz"][inv[tn]]) % 1.0) @ A.L
                if A.layer_heights is not None:
                    depth.append(float(np.min(np.abs(A.layer_heights - p @ A.normal))))
                if tree is not None:
                    contacts.append(len(tree.query_ball_point(p, NX_CUT[X])))
        D["tilt"] = float(np.mean(tilts)) if tilts else None
        D["ammonium_depth"] = float(np.mean(depth)) if depth else None
        D["NX_contacts"] = float(np.mean(contacts)) if contacts else None
    return D


# --------------------------------------------------------------------------------------------- checker
def structural_reward(groups, valid):
    """Weighted mean of the reward-group scores (a group that cannot be evaluated counts 0); 0 if the file gate
    failed; halved if invalid. Unrounded."""
    if groups["file"] != 1.0:
        return 0.0
    r = sum(w * (groups[g] or 0.0) for g, w in REWARD_WEIGHTS.items()) / sum(REWARD_WEIGHTS.values())
    return r if valid else 0.5 * r


class Checker:
    def __init__(self, calibration_path=DEFAULT_CALIBRATION):
        # the calibrated limits are required: without them the soft checks cannot be graded
        with open(calibration_path, "rb") as fh:
            raw = fh.read()
        self.calib, self.calibration_id = json.loads(raw), hashlib.sha256(raw).hexdigest()[:12]
        missing = [k for k in ("classes", "pooled", "organic", "contacts", "density") if k not in self.calib]
        if missing:
            raise ValueError(f"{calibration_path} has no calibrated {', '.join(missing)}: run python checker.py calibrate")
        # a B-X distance is a bond up to the end of its graded range (limit + margin + severe): longer ones are not bonds
        self.bond_cutoff = {tuple(c.split("-")): v["BX_hi"] + CALIB["margin"]["BX"] + CALIB["severe"]["BX"]
                            for c, v in self.calib["classes"].items()}

    def check(self, poscar, smiles, B, X):
        """Verifier report: reward, verifier vector, feedback and the descriptors of the structure."""
        rep = Report()
        try:
            if f"{B}-{X}" not in self.calib["classes"]:
                raise ValueError(f"no training structures for {B}-{X}, so its limits are not calibrated")
            t = Template(smiles)
        except ValueError as e:
            rep.add("file", "input", False, hard=True, msg=f"input: {e}")
            return self._finish(rep, {}, smiles, B, X)
        s, parse_checks = read_structure(poscar)
        for name, ok, msg, hard in parse_checks:
            rep.add("file", name, ok, msg=msg, hard=hard)
        if s is None:
            return self._finish(rep, {}, smiles, B, X)
        try:
            A = Analysis(s, t, self.bond_cutoff)
        except Exception as e:
            rep.add("file", "analysis", False, hard=True, msg=f"structure could not be analysed ({type(e).__name__}: {str(e)[:100]})")
            return self._finish(rep, {}, smiles, B, X)
        check_chemistry(A, B, X, rep)
        check_framework(A, B, X, rep)
        check_inorganic(A, B, X, self.calib, rep)
        check_molecular(A, self.calib, rep)
        check_sterics(A, self.calib, rep)
        check_packing(A, self.calib, rep)
        return self._finish(rep, descriptors(A, X), smiles, B, X)

    def reward(self, poscar, smiles, B, X, variant="structural"):
        """Scalar reward of one variant (REWARD_VARIANTS; the oracle control is evaluate.Evaluator.reward)."""
        if variant not in REWARD_VARIANTS:
            raise ValueError(f"reward variant must be one of {REWARD_VARIANTS} (oracle: evaluate.Evaluator.reward)")
        return self.check(poscar, smiles, B, X)["rewards"][variant]

    def _finish(self, rep, D, smiles, B, X):
        hard_fail = [c for c in rep.checks if c["hard"] and not c["passed"]]
        severe = [c for c in rep.checks if c["severe"]]
        valid = not hard_fail and not severe
        file_ok = all(c["passed"] for c in rep.checks if c["group"] == "file")
        groups = {"file": 1.0 if file_ok else 0.0}
        for g in REWARD_WEIGHTS:
            sc = rep.group_score(g) if file_ok else None
            groups[g] = None if sc is None else round(sc, 4)
        reward = structural_reward(groups, valid)
        fb = []
        for c in rep.checks:
            tag = "OK  " if c["passed"] else ("FAIL" if c["hard"] or c["severe"] else "WARN")
            fb.append(f"{tag} [{c['group']}] {c['message']}")
        out = dict(checker_version=CHECKER_VERSION, calibration_id=self.calibration_id, input=dict(smiles=smiles, B=B, X=X),
                   valid=valid, reward=round(reward, 4), rewards={"structural": round(reward, 4), "parse_only": groups["file"]},
                   groups=groups, values={f"{c['group']}.{c['name']}.{k}": v for c in rep.checks for k, v in c["values"].items()},
                   descriptors=D, n_hard_failures=len(hard_fail), n_severe=len(severe), feedback=fb, checks=rep.checks)
        return json.loads(json.dumps(out, default=_json))


def flatten(report):
    """One flat dict per structure for logging the verifier vector across RSI iterations (evaluate.flatten adds the
    evaluation)."""
    row = {f"input.{k}": v for k, v in report["input"].items()}
    row.update({"valid": report["valid"], "reward": report["reward"]})
    row.update({f"rewards.{k}": v for k, v in report.get("rewards", {}).items()})
    row.update({f"group.{g}": v for g, v in report["groups"].items()})
    row.update({f"check.{c['group']}.{c['name']}": c["score"] for c in report["checks"]})
    row.update({f"value.{k}": v for k, v in report["values"].items()})
    row.update({f"descriptor.{k}": v for k, v in (report.get("descriptors") or {}).items()})
    return row


# --------------------------------------------------------------------------------------------- calibration
def calibrate(metadata=os.path.join(HERE, "metadata.csv"), out=DEFAULT_CALIBRATION, nproc=8):
    """Limits for the reward checks (see the module docstring) from the train split: train_data/<id>.vasp. No
    validation or test structure is read."""
    from multiprocessing import Pool
    with open(metadata, encoding="utf-8-sig") as fh:
        rows = [r for r in csv.DictReader(fh) if r["train_data"] == "TRUE" and r["split"] == "train"]
    jobs = [(os.path.join(HERE, "train_data", f"{r['id']}.vasp"), r["smiles"], r["B_site"], r["X_site"]) for r in rows]
    with Pool(nproc) as pool:
        stats = pool.map(_calibration_stats, jobs, chunksize=4)
    calib = calibrate_limits(stats)
    calib["train_ids"] = [r["id"] for r in rows]
    with open(out, "w") as fh:
        json.dump(calib, fh, indent=1)
    return calib


def _calibration_stats(job):
    path, smiles, B, X = job
    s = load_structure(path)
    t = Template(smiles)
    A = Analysis(s, t)                                    # bootstrap B-X cut-off (XCUT): no calibration exists yet
    oct6 = [o for o in A.oct if o["cn"] == 6]
    bx = [d for o in oct6 for d in o["d"]]
    G = organic_geometry(A)
    contacts = nonbonded_contacts(A)
    cavity, packing = cavity_and_packing(A.L, A.F, A.els)
    return dict(cls=f"{B}-{X}", bx=bx, bvs=[o["bvs"] for o in oct6], BX_min=min(bx), BX_max=max(bx),
                variance_max=max(o["variance"] for o in oct6), cavity=cavity, packing=packing, organic_volume=t.organic_volume,
                org={c: [min(g[0] for g in G[c]), max(g[0] for g in G[c])] for c in GEOM_CLASSES if G[c]},
                contacts={k: min((c[1] for c in contacts if c[0] == k), default=None) for k in ("vdw_H", "vdw_heavy", "metal")})


def robust_limit(vals, upper, q=CALIB["quantile"]):
    """(1 - q) quantile (upper) or q quantile (lower), always leaving out at least the single most extreme value."""
    v = np.sort(np.asarray(vals, float))
    k = min(max(1, int(round(q * len(v)))), len(v) - 1)
    return float(v[len(v) - 1 - k] if upper else v[k])


def calibrate_limits(tr):
    """Limits for the reward checks from the statistics of the training structures (see the module docstring)."""
    by_cls = collections.defaultdict(list)
    for s in tr:
        by_cls[s["cls"]].append(s)
    med = {c: float(np.median([b for s in ss for b in s["bvs"]])) for c, ss in by_cls.items()}
    dev = [max(abs(b - med[s["cls"]]) for b in s["bvs"]) for s in tr]
    obs = lambda key, f: float(f(s[key] for s in tr))
    pooled = dict(n=len(tr), BVS_dev_hi=robust_limit(dev, True), variance_hi=robust_limit([s["variance_max"] for s in tr], True),
                  cavity_hi=robust_limit([s["cavity"] for s in tr], True),
                  observed=dict(BVS_dev_max=float(max(dev)), variance_max=obs("variance_max", max), cavity_max=obs("cavity", max)))
    classes = {}
    for c, ss in sorted(by_cls.items()):
        big = len(ss) >= CALIB["n_class_min"]
        col = lambda key: [s[key] for s in ss]
        classes[c] = dict(
            n=len(ss), rule="class quantiles" if big else "class extremes (B-X), pooled quantile (angle variance)",
            BX_lo=robust_limit(col("BX_min"), False) if big else min(col("BX_min")),
            BX_hi=robust_limit(col("BX_max"), True) if big else max(col("BX_max")),
            BVS_median=med[c],
            variance_hi=robust_limit(col("variance_max"), True) if big else pooled["variance_hi"],
            observed=dict(BX_min=min(col("BX_min")), BX_max=max(col("BX_max")), variance_max=max(col("variance_max"))))
    x, y = np.log([s["organic_volume"] for s in tr]), np.array([s["packing"] for s in tr])
    b, a = np.polyfit(x, y, 1)                # expected packing coefficient from the size of the input cation
    resid = y - (a + b * x)
    density = dict(a=float(a), b=float(b), resid_lo=robust_limit(resid, False), resid_observed_min=float(resid.min()),
                   resid_sd=float(resid.std()))
    organic = {}
    for c in GEOM_CLASSES:                    # per-structure extreme deviations from the reference values, pooled
        ext = [s["org"][c] for s in tr if c in s["org"]]
        organic[c] = dict(n=len(ext), lo=robust_limit([e[0] for e in ext], False), hi=robust_limit([e[1] for e in ext], True),
                          observed=[min(e[0] for e in ext), max(e[1] for e in ext)])
    contacts = {}
    for k in ("vdw_H", "vdw_heavy", "metal"):     # closest non-bonded contact of each kind per structure, pooled
        v = [s["contacts"][k] for s in tr if s["contacts"].get(k) is not None]
        contacts[k] = robust_limit(v, False)
        contacts[f"{k}_observed_min"] = min(v)
    return dict(source=dict(split="train", n=len(tr)), rules=CALIB, classes=classes, pooled=pooled, organic=organic,
                contacts=contacts, density=density)


# --------------------------------------------------------------------------------------------- CLI
def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check", help="verify one generated POSCAR")
    c.add_argument("poscar")
    c.add_argument("--smiles", required=True)
    c.add_argument("--B", required=True)
    c.add_argument("--X", required=True)
    c.add_argument("--calibration", default=DEFAULT_CALIBRATION)
    c.add_argument("--json", help="write the full report here")
    b = sub.add_parser("calibrate", help="rebuild checker_calibration.json from metadata.csv + train_data/")
    b.add_argument("--nproc", type=int, default=8)
    a = ap.parse_args()
    if a.cmd == "calibrate":
        r = calibrate(nproc=a.nproc)
        print(f"wrote {DEFAULT_CALIBRATION}: calibrated on {r['source']}")
        return
    rep = Checker(a.calibration).check(a.poscar, a.smiles, a.B, a.X)
    print(f"valid: {rep['valid']}   reward: {rep['reward']:.3f}   groups: {rep['groups']}")
    for line in rep["feedback"]:
        print("  " + line)
    if a.json:
        with open(a.json, "w") as fh:
            json.dump(rep, fh, indent=1)


if __name__ == "__main__":
    main()
