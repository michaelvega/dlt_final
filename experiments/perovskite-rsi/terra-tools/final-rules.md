# Final accepted rules: GPT-6.1 Terra, with tools (accepted at epoch 50)

## Rule 1 [tool: `make_molecular_conformer`]

Before assembly, execute the molecular conformer tool when an execution interface is available and inspect its optimization status, indexed graph, charge and stereochemistry. Preserve its explicit-atom coordinates and bond mapping as a template. Independently compare coordinate-derived stereochemistry with the input using the same indexed neighbor ordering. Without execution, build the complete indexed graph first; construct each ring as a closed geometric unit with appropriate bond lengths and hybridization, then attach substituents in local frames. Place all neighbors of each center jointly using its expected coordination geometry, rather than placing hydrogens independently along convenient axes. Check every bond and local angle, ring closure, nonbonded contact and stereocenter before copying; revise the whole local environment when a check fails. Assemble using proper rigid transformations and remeasure the serialized copies. Mark the template provisional when reference data or checks are unavailable.

**Tool `make_molecular_conformer`:** Builds an explicit-hydrogen molecular conformer from a SMILES string and relaxes it with an available molecular force field. Args: smiles (str), optional seed (int). Returns atom symbols, Cartesian coordinates in angstroms, indexed bonds with bond orders, formal charge, and assigned stereochemical labels; errors are reported explicitly.

```python
def main(args: dict):
    from rdkit import Chem
    from rdkit.Chem import AllChem
    smiles = args['smiles']
    mol = Chem.MolFromSmiles(smiles)
    if mol is None:
        raise ValueError('Invalid molecular representation')
    mol = Chem.AddHs(mol)
    p = AllChem.ETKDGv3()
    p.randomSeed = int(args.get('seed', 42))
    if AllChem.EmbedMolecule(mol, p) != 0:
        raise ValueError('Conformer generation failed')
    if AllChem.MMFFHasAllMoleculeParams(mol):
        status = AllChem.MMFFOptimizeMolecule(mol, maxIters=1000)
        method = 'MMFF'
    elif AllChem.UFFHasAllMoleculeParams(mol):
        status = AllChem.UFFOptimizeMolecule(mol, maxIters=1000)
        method = 'UFF'
    else:
        raise ValueError('No supported force-field parameters')
    Chem.AssignStereochemistry(mol, cleanIt=True, force=True)
    conf = mol.GetConformer()
    atoms = []
    for a in mol.GetAtoms():
        pos = conf.GetAtomPosition(a.GetIdx())
        atoms.append({'element': a.GetSymbol(), 'xyz': [pos.x, pos.y, pos.z], 'charge': a.GetFormalCharge(), 'cip': a.GetProp('_CIPCode') if a.HasProp('_CIPCode') else None})
    bonds = [{'i': b.GetBeginAtomIdx(), 'j': b.GetEndAtomIdx(), 'order': b.GetBondTypeAsDouble()} for b in mol.GetBonds()]
    return {'atoms': atoms, 'bonds': bonds, 'charge': Chem.GetFormalCharge(mol), 'method': method, 'optimization_status': status}
```

Tests:

```python
r = main({'smiles':'CCC[NH3+]'})
assert r['charge'] == 1 and len(r['atoms']) == 14
assert sum(a['element'] == 'H' for a in r['atoms']) == 10
assert len(r['bonds']) == 13
r = main({'smiles':'C[C@H]([NH3+])c1ccccc1'})
assert r['charge'] == 1 and sum(a['cip'] is not None for a in r['atoms']) == 1
assert all(len(a['xyz']) == 3 for a in r['atoms'])
r = main({'smiles':'[NH3+]CC[NH2+]C'})
assert r['charge'] == 2
```

## Rule 2

Construct the inorganic network and composition from the requested topology, oxidation states and spacer charge, not from atom counts alone. Determine the number of spacer ions from charge balance. Compare feasible conformations and interface arrangements by checking the position, orientation and accessibility of every charged group simultaneously; reject arrangements that satisfy one contact only by making another inaccessible. Select species-appropriate coordination distances and independently check periodic neighbor counts, connectivity, bond lengths and angular distortion before accepting the framework. Keep molecular ions distinct from the framework and ensure overall neutrality.

## Rule 3 [tool: `periodic_packing_estimate`]

Make construction a staged search in which actual measurements determine the next change. Establish a complete framework and molecular template, derive the full component inventory from charge balance, and compare complete placements over orientations, offsets, conformations and layer separations while preserving Cartesian molecular geometry. On each exported candidate, use periodic_packing_estimate and periodic_structure_audit when available. Otherwise explicitly calculate the cell volume per formula unit, estimate occupied volume using consistent atomic radii with overlap accounted for where possible, and measure representative shortest contacts across components and periodic images, including self-images; inspect the largest visibly unoccupied region. Compare at least alternative separations and whole-copy arrangements rather than assuming that a long molecular axis requires a large repeat. Diagnose whether a conflict comes from the template, placement or repeat and change the corresponding cause. When enlarging a lateral repeat, scale inventories and search independent placements within it. Recheck the final serialized candidate after changes. If measurements or repairs cannot be completed, deliver the best complete artifact as provisional and identify the checks not performed.

**Tool `periodic_packing_estimate`:** Estimates periodic van der Waals occupied volume and largest sampled empty-sphere radius. Args: cell (3x3 lattice vectors in angstroms), elements (list of symbols), fractional (list of coordinates), optional spacing (positive grid spacing in angstroms). Returns occupied_fraction, max_clearance, and grid_shape. Grid sampling and tabulated radii make these approximate diagnostics, not calibrated acceptance thresholds.

```python
def main(args: dict):
    import itertools
    import numpy as np
    from scipy.spatial import cKDTree
    from rdkit import Chem
    cell = np.asarray(args['cell'], dtype=float)
    frac = np.asarray(args['fractional'], dtype=float)
    elements = args['elements']
    spacing = float(args.get('spacing', 0.4))
    if cell.shape != (3, 3) or frac.shape != (len(elements), 3) or not elements or abs(np.linalg.det(cell)) < 1e-9 or spacing <= 0:
        raise ValueError('Invalid cell, atoms or spacing')
    shape = np.maximum(1, np.ceil(np.linalg.norm(cell, axis=1) / spacing).astype(int))
    if np.prod(shape) > 2000000:
        raise ValueError('Grid too large; increase spacing')
    grid = np.indices(tuple(shape)).reshape(3, -1).T
    points = ((grid + 0.5) / shape) @ cell
    frac = frac % 1.0
    table = Chem.GetPeriodicTable()
    radii = {e: float(table.GetRvdw(table.GetAtomicNumber(e))) for e in set(elements)}
    # The cell diagonal bounds a nearest-image distance from any grid point.
    bound = sum(np.linalg.norm(v) for v in cell)
    inv = np.linalg.inv(cell)
    limits = np.ceil(bound * np.linalg.norm(inv, axis=0)).astype(int) + 1
    shifts = np.array(list(itertools.product(*(range(-int(n), int(n)+1) for n in limits))))
    if len(shifts) * len(elements) > 2000000:
        raise ValueError('Cell too skewed for this estimate')
    clearance = np.full(len(points), np.inf)
    for e in radii:
        subset = frac[np.array([x == e for x in elements])]
        images = (subset[:, None, :] + shifts[None, :, :]).reshape(-1, 3) @ cell
        distances = cKDTree(images).query(points, workers=1)[0]
        clearance = np.minimum(clearance, distances - radii[e])
    return {'occupied_fraction': float(np.mean(clearance <= 0)), 'max_clearance': float(max(0.0, clearance.max())), 'grid_shape': shape.tolist()}
```

Tests:

```python
a = main({'cell': [[10,0,0],[0,10,0],[0,0,10]], 'elements':['C'], 'fractional':[[0.5,0.5,0.5]], 'spacing':0.3})
assert 0.015 < a['occupied_fraction'] < 0.035 and a['max_clearance'] > 5
b = main({'cell': [[5,0,0],[0,5,0],[0,0,5]], 'elements':['C'], 'fractional':[[0.5,0.5,0.5]], 'spacing':0.25})
assert b['occupied_fraction'] > a['occupied_fraction'] and b['max_clearance'] < a['max_clearance']
c = main({'cell': [[5,0,0],[1,5,0],[0,0,5]], 'elements':['C'], 'fractional':[[1.5,0.5,0.5]], 'spacing':0.4})
d = main({'cell': [[5,0,0],[1,5,0],[0,0,5]], 'elements':['C'], 'fractional':[[0.5,0.5,0.5]], 'spacing':0.4})
assert abs(c['occupied_fraction'] - d['occupied_fraction']) < 1e-12 and abs(c['max_clearance'] - d['max_clearance']) < 1e-12
```

## Rule 4

Maintain an indexed correspondence from every explicit atom in the molecular template to each assembled copy. Transform the whole copy, including hydrogens, using proper rotations and translations. On the final periodic coordinates, unwrap each component through its intended bonds and compare its bond lengths, angles, hydrogen attachments and specified stereochemistry with the template. Independently infer unintended nearby connections to other molecules, framework atoms and periodic images. If the inferred graph is ambiguous or the geometry fails, restore the entire affected copy from the verified template and search a new rigid placement or an independently generated valid conformation; adjust neighboring copies or enlarge the lateral repeat if necessary. Do not repair a contact by independently moving an attached atom or by reflecting a chiral template. Recheck molecular identity, periodic contacts and framework connectivity after each repair, and preserve the requested final artifact even when validation is incomplete.

## Rule 5

For interface fitting, enumerate donor environments and accessible surface sites for each plausible molecular conformation. Compare the geometry of all charged groups against candidate site arrangements, then test the same whole-copy placement against framework atoms, neighboring copies and periodic images, including attached hydrogens. Treat simultaneous accessibility and clearance as a placement gate, not an inference from charge balance or a single favorable contact. If a placement fails, search another orientation, conformation, site assignment or repeat without deforming a verified molecule. Distinguish computed comparisons from assumptions, and mark the interface unresolved if the necessary measurements cannot be performed.

## Rule 6

Before packing, derive the framework cell and atomic positions jointly from species-dependent coordination preferences and the required connectivity, rather than selecting a generic lateral repeat and fitting bonds afterward. Compare plausible bond lengths, axial and equatorial distortions, tilts and in-plane distortions; use bond-valence or comparable chemical evidence when parameters are available. Check the resulting periodic neighbors and coordination geometry, and revise cell dimensions and framework positions together if they disagree with the target chemistry. Preserve the validated framework during molecular packing where possible; if the cell must change, rebuild or revalidate the framework rather than scaling it blindly. Distinguish approximate chemical preferences from independently verified geometry.

## Rule 7 [tool: `periodic_structure_audit`]

Treat construction and verification as separate stages. Build an indexed atom table with element, molecular-copy identity and intended bonds, and derive expected framework and molecular inventories independently from topology and charge balance. Serialize the requested coordinate mode, preserving the index mapping; then read back the actual artifact and reconcile species counts, coordinate lines, component inventories and framework stoichiometry with those expectations. Call the periodic structure audit on the serialized coordinates with remapped bonds and organic indices. Investigate unintended contacts, independently check recovered molecular connectivity, hydrogen attachments, stereochemistry and framework coordination, and repair the underlying assembly rather than merely editing counts. Repeat the checks after repair. The audit uses approximate radii and does not establish full chemical validity; if unavailable, perform the inventory and index checks explicitly, inspect high-risk periodic contacts and disclose what remains untested.

**Tool `periodic_structure_audit`:** Checks a Direct-coordinate VASP 5 POSCAR for coordinate-count errors and periodic close contacts involving selected organic atoms. Args: poscar (str), organic_indices (list of zero-based int), bonds (list of two-int lists identifying intended bonds), optional cutoff (float, angstroms). Returns file errors and close pairs with distances, image shifts, covalent-radius and van-der-Waals-radius ratios. Intended bonds are excluded only at their nearest periodic image.

```python
def main(args: dict):
    import itertools
    import numpy as np
    from rdkit import Chem
    lines = [x.strip() for x in args['poscar'].splitlines() if x.strip()]
    errors = []
    try:
        scale = float(lines[1].split()[0])
        if scale <= 0:
            raise ValueError('positive scale required')
        cell = np.array([[float(v) for v in lines[i].split()[:3]] for i in range(2, 5)]) * scale
        symbols = lines[5].split()
        counts = [int(x) for x in lines[6].split()]
        if len(symbols) != len(counts) or any(x < 0 for x in counts) or abs(np.linalg.det(cell)) < 1e-10:
            raise ValueError('invalid species or lattice')
        k = 7
        if lines[k].lower().startswith('s'):
            k += 1
        if not lines[k].lower().startswith('d'):
            raise ValueError('Direct coordinates required')
        k += 1
        n = sum(counts)
        if len(lines) != k + n:
            errors.append('coordinate line count does not match species counts')
        if len(lines) < k + n:
            return {'errors': errors, 'contacts': []}
        frac = np.array([[float(v) for v in lines[k+i].split()[:3]] for i in range(n)])
        if frac.shape != (n, 3):
            raise ValueError('invalid coordinate lines')
        elems = [s for s, c in zip(symbols, counts) for _ in range(c)]
        organic = set(int(i) for i in args['organic_indices'])
        bonds = {tuple(sorted(map(int, b))) for b in args['bonds']}
        if any(i < 0 or i >= n for i in organic) or any(len(b) != 2 or b[0] < 0 or b[1] >= n or b[0] == b[1] for b in bonds):
            raise ValueError('invalid atom indices')
        cutoff = float(args.get('cutoff', 4.0))
        if cutoff <= 0:
            raise ValueError('positive cutoff required')
        table = Chem.GetPeriodicTable()
        cov = np.array([table.GetRcovalent(table.GetAtomicNumber(e)) for e in elems])
        vdw = np.array([table.GetRvdw(table.GetAtomicNumber(e)) for e in elems])
        inv = np.linalg.inv(cell)
        bounds = np.ceil(cutoff * np.linalg.norm(inv, axis=0)).astype(int) + 1
        if np.prod(2*bounds+1) > 100000:
            raise ValueError('cell too skewed for audit')
        shifts = np.array(list(itertools.product(*(range(-int(b), int(b)+1) for b in bounds))))
        contacts = []
        for i in range(n):
            for j in range(i, n):
                if i not in organic and j not in organic:
                    continue
                delta = frac[j] - frac[i]
                center = -np.rint(delta).astype(int)
                images = shifts + center
                distances = np.linalg.norm((delta + images) @ cell, axis=1)
                nearest = int(np.argmin(distances)) if i != j else -1
                for q in np.where(distances < cutoff)[0]:
                    image = images[q]
                    if i == j and (not np.any(image) or tuple(image) < (0, 0, 0)):
                        continue
                    if i != j and (i, j) in bonds and q == nearest:
                        continue
                    d = float(distances[q])
                    contacts.append({'i': i, 'j': j, 'image': image.tolist(), 'distance': d, 'covalent_ratio': d / float(cov[i] + cov[j]), 'vdw_ratio': d / float(vdw[i] + vdw[j])})
        contacts.sort(key=lambda x: x['distance'])
        return {'errors': errors, 'contacts': contacts}
    except (ValueError, IndexError, KeyError) as e:
        return {'errors': errors + [str(e)], 'contacts': []}
```

Tests:

```python
p = 'test\n1\n5 0 0\n0 5 0\n0 0 5\nC H\n1 1\nDirect\n0 0 0\n0.2 0 0\n'
r = main({'poscar': p, 'organic_indices': [0, 1], 'bonds': [[0, 1]], 'cutoff': 2})
assert not r['errors'] and not r['contacts']
r = main({'poscar': p + '0 0 0\n', 'organic_indices': [0], 'bonds': []})
assert r['errors'] and any(x['distance'] < 1.1 for x in r['contacts'])
p2 = 'test\n1\n2 0 0\n0 5 0\n0 0 5\nC\n1\nDirect\n0 0 0\n'
r = main({'poscar': p2, 'organic_indices': [0], 'bonds': [], 'cutoff': 2.1})
assert any(x['i'] == x['j'] and abs(x['distance'] - 2) < 1e-8 for x in r['contacts'])
```

## Rule 8

Reserve time for a measured build–revise cycle rather than spending it on a single elaborate untested construction. For each complete candidate, measure periodic self-image and intermolecular clearances, interface contacts and occupied volume before treating it as feasible; check identity and framework integrity separately. If the cell is sparse, use the measured occupied fraction and cell volume to estimate a more compact starting volume, then vary separation and whole-copy placements while preserving internal geometry. If a molecule intersects its own images or cannot fit laterally, enlarge the lateral repeat with proportional inventory and independently place the copies. Compare compact and open candidates, repair the most consequential measured defects, and recheck the exported result. When measurements cannot be made, retain a complete artifact only as an untested fallback, not as a demonstrated feasible structure.

## Rule 9

Fit the framework using chemical evidence appropriate to the actual species and coordination environment, not an assumed universal symmetric geometry. From the chosen lattice and ligand positions calculate each distinct metal–ligand distance and coordination direction; compare them with available species-specific bond-length or bond-valence evidence. When such parameters are unavailable, use element-dependent size estimates only as provisional bounds, test both symmetric and anisotropic alternatives where the electronic environment permits, and vary lattice and ligand positions together while preserving connectivity. Recheck the serialized framework and distinguish a plausible approximation from a chemically verified fit.

## Rule 10

Before selecting a layered cell, estimate a plausible cell-volume range from composition and chemically appropriate reference densities or calibrated atomic volumes, accounting for overlap in atomic-volume estimates. Combine this with the framework's required in-plane geometry to obtain a starting range of layer separations; do not infer separation solely from the spacer's extended length. Compare tilted, interdigitated and bridging arrangements as appropriate, with independent lateral offsets and orientations. For bulky molecules, compare their projected footprint and periodic self-clearance with the lateral repeat and enlarge the repeat when independent placement or self-image separation requires it. Move complete molecules relative to fixed framework surfaces while varying separation, and check both interface contacts and molecule-to-image contacts. Evaluate compactness and voids alongside clashes and molecular identity; retain the best measured complete candidate rather than assuming a spacious or untested arrangement is acceptable. If no calibrated reference or measurement is available, treat the estimate and result as provisional.

## Rule 11

Treat intended connectivity as a hypothesis, not proof of molecular identity. Before assembly, reconcile the indexed template against the input graph and its actual geometry; after serialization, independently recover components and stereochemistry from the exported coordinates, including periodic images, and compare them with the intended copies and framework. Verify that every audit index and excluded bond refers to the correct exported atom; investigate both missing and unintended connections rather than relying solely on an audit that excludes declared bonds.

## Rule 12

Separate construction, verification and delivery, and budget effort for all three. When execution is available, generate the molecular template first and actually use its indexed coordinates, including hydrogens, rather than recreating them by hand; inspect the result before copying it. A failed or unavailable calculation is not a successful check. If no verified template can be obtained, prioritize a complete graph-consistent fallback and mark its geometry unverified. Preserve a complete candidate before starting any optional audit, and use measurement results to decide revisions rather than citing procedures as evidence. Resolve the final response format from applicable instructions in priority order.

## Rule 13

Use a risk-ordered construction loop: establish molecular identity and framework connectivity before optimizing interfaces, and resolve periodic self-contacts before reducing empty space. When execution is unavailable, explicitly calculate minimum-image distances for the most exposed atoms against neighboring copies and lattice translations, including attached hydrogens and framework ligands; also calculate the cell volume per composition and compare alternative layer separations and whole-molecule orientations. A sparse cell and a collision can coexist, so address each independently by changing placement, orientation or lateral repeat while preserving internal geometry and inventory. Recheck the serialized candidate after changes. Treat an unchecked complete artifact as a delivery fallback, not evidence that its geometry or packing is feasible.

## Rule 14

When multiple constraints interact, choose revisions by the source of the measured failure, not by visual plausibility or the number of rules cited. For interface fitting, enumerate accessible surface sites in Cartesian coordinates, compare all charged-group separations and directions with the same molecular conformation, and test the resulting placement against periodic neighbors. For framework fitting, calculate coordination distances from the actual serialized lattice and revise lattice and ligand positions together. If satisfying one constraint creates a conflict elsewhere, search another placement, conformation or repeat rather than distorting a validated component; distinguish a computed comparison from an untested assumption.

## Rule 15

Use a bounded search over complete periodic candidates, preserving verified molecular geometry and framework connectivity. Treat compactness and clearance as coupled constraints: use a composition-based volume estimate to propose smaller cells, then independently vary whole-copy orientations, offsets and conformations to resolve contacts rather than choosing either an open cell or an overlapping compact one by default. Enlarge the lateral repeat with proportional inventory when footprint or self-image separation requires it, and search independently placed copies. Execute the available packing and contact tools on the exported candidates; compare their actual outputs, including occupied fraction and void estimates, while recognizing that approximate radii and uncalibrated volume estimates are not acceptance standards. Prefer candidates that pass identity and serious-contact checks and have the best measured packing; if no candidate passes, preserve the best complete fallback and identify the unresolved constraints.

## Rule 16

Build the molecular template from an indexed input graph with bond orders, charges, stereochemistry and explicit hydrogen neighbors. Execute an optimized conformer generator when available and inspect its status. Before propagating the template, independently recover its connectivity from coordinates and compare all neighbor lists, ring closures, hydrogen attachments, bond lengths, local angles and specified stereochemistry with the input and appropriate geometric references. A detected mismatch blocks replication until the whole affected neighborhood or ring is rebuilt and rechecked; merely declaring intended bonds does not resolve it. Without execution, construct the graph and local geometry explicitly and treat any unchecked template as provisional. Preserve a complete fallback artifact if verification cannot be finished, without presenting the copied template as validated.

## Rule 17

Make delivery an independent checkpoint. Keep the actual complete serialized artifact as a separate draft before invoking optional tools, so an interrupted or unavailable audit cannot replace it with a call specification. If a tool is available, execute it and use its returned findings; otherwise retain the draft without claiming the audit ran. Before sending, check that the artifact is nonempty and parse its actual header, species inventory, coordinate mode and every required numeric coordinate record; reconcile the record count with the inventory and repair malformed or missing records. Put the artifact itself in the controlling response format, not an internal invocation or a description of the artifact, and disclose uncertainty only where that format permits.

## Rule 18

Make verification evidence control the construction path. Before copying a molecular template, either obtain and inspect an executed conformer result or explicitly check the complete local environments and graph of the fallback; do not propagate a known mismatch. Before accepting a periodic placement, measure its highest-risk contacts, including self-images and attached atoms, and change the placement or repeat if they fail. Reserve effort for these gates before optional refinements. A complete artifact may still be delivered when execution or repair is impossible, but label each unpassed gate as unresolved rather than treating completeness as evidence of feasibility.

## Rule 19

Use measured failures to choose among complete candidate structures rather than accepting the first geometrically plausible layout. Test the molecular footprint against its own periodic images and other copies before fixing the lateral repeat; evaluate every charged group and its attached atoms against accessible surface sites and neighboring images in the same placement. Independently assess compactness and local clearances, since improving one does not establish the other. If any essential measurement fails, search a different whole-copy arrangement, conformation or repeat and remeasure the exported candidate; if the search cannot be completed, report the artifact as provisional rather than implying that the constraints were satisfied.
