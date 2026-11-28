# Final accepted rules: GPT-6.1 Terra, without tools (accepted at epoch 50)

## Rule 1

Construct an indexed molecular graph with bond orders, charges, explicit hydrogen parents and specified stereochemistry. Generate a conformer with a molecular model when available, or assemble connected templates using bond-order-dependent lengths and valence angles, enforcing ring closures before adding branches and hydrogens. Make a table of measured bond lengths, neighbor angles, competing hydrogen contacts and signed stereocenter volumes; compare them with the graph and appropriate geometry references before making copies. Repair entire fragments and repeat the measurements when a check fails. Copy only through proper rotations and translations, then independently reconstruct and check each molecule from the serialized periodic coordinates. Mark unavailable comparisons as unresolved, not passed.

## Rule 2

Build the charge-balanced inorganic network from coordination topology and reference bond distances. Before choosing a repeat, compare the conformer's projected footprint and interaction-site separations with periodic image clearances and available partner arrangements. Enumerate compatible poses and assignments for both interfaces; if none fit, increase the composition-preserving in-plane repeat and recompute the permitted layer spacing from an occupied-volume estimate. Place intact conformers by proper rotations and allowed torsions, then reconstruct the periodic network and molecular connectivity from the serialized coordinates, including contacts across subsystem boundaries. Repair the implicated placement or repeat when identity, coordination or clearance fails; do not treat an untested fit as feasible.

## Rule 3

Make packing decisions from calculated feasibility rather than molecular length or a visually plausible cell. Estimate occupied volume from composition and a justified reference model, use a plausible packing interval to bound cell volume, and derive spacing bounds for each in-plane repeat. Generate multiple intact-molecule poses within those bounds, including tilted and interleaved arrangements, and evaluate the serialized coordinates with periodic neighbor distances, element-dependent contact limits and a spatial occupancy or probe estimate. Compare candidates first by molecular and network identity, then by serious contact violations and packing feasibility; do not trade a known severe failure for an improvement elsewhere. When constraints conflict, modify pose, conformation or repeat together and recalculate the affected measurements. If tools or references are unavailable, retain the best complete candidate while explicitly separating measured results from unresolved tests.

## Rule 4

Treat construction, validation and selection as a dependent workflow rather than interchangeable alternatives. Before replication, embed the indexed, bond-order-aware graph and numerically resolve coupled ring closures, substituent attachments and all neighbor directions, including hydrogens; reconstruct the graph and repair the largest geometric or parentage discrepancies. Before selecting a serialized periodic candidate, calculate its cell volume relative to a justified composition-based occupied-volume estimate, its limiting contacts including self-images and interface contacts, and its spatial voids. Use the worst defect to make and remeasure a targeted alternative, preserving internal geometry. A complete but unmeasured candidate is only an unranked provisional fallback, not evidence that placement or packing is feasible; identify the blocked checks.

## Rule 5

Use validation as feedback in a quantitative search, not merely as a final description. Estimate occupied volume from composition and element-dependent reference volumes, translate a plausible packing range into cell dimensions, and compare the resulting molecular extent with the available interface separation before placing copies. Vary conformations, tilt, registry and repeat size together; for each candidate enumerate periodic neighbors, including self-images, and test all charged-site contacts, nonbonded separations and spatial occupancy. Prioritize correct molecular identity and the removal of serious overlaps or self-connections before optimizing density; if compression creates contacts, rearrange whole molecules or expand the repeat rather than distort bonds. Retain the best complete candidate and report checks that remain unresolved.

## Rule 6

Use molecular validation as a round trip: infer candidate bonds from periodic distances using element-specific ranges, assign bond orders and hydrogens under valence constraints, and compare the labeled graph with the input. Check hydrogen parentage, local geometry and stereochemistry. Treat mismatches or ambiguity as reasons to repair or replace a candidate, not as reasons to return no artifact; if verification remains impossible, retain the best complete candidate and identify the unresolved checks.

## Rule 7

Construct interface placements from the geometry of the entire molecule rather than from isolated anchor points. Enumerate nearby periodic partner sites, use donor bond directions to generate candidate orientations, and align a rigid conformer to compatible sets of partners; for multiple charged sites, test their separation and directional constraints together. Rank placements first by intact molecular and network identity, then by the worst competing contact and interaction geometry. Adjust permitted torsions, registry or repeat when needed, and recheck all sites and periodic neighbors after each change.

## Rule 8

Use composition-based occupied volume and justified packing references to set a target interval for cell volume, then translate that interval into allowable layer separations for each candidate in-plane repeat. Search within those bounds by varying repeat shape, molecular orientation and registry together; enlarge the in-plane repeat when a molecule or its substituents cannot clear periodic images, and recompute the corresponding spacing rather than simply enlarging the volume. Measure periodic clearances and accessible voids after each change, applying justified contact ranges and margins. Reject known identity or severe contact failures, and treat unmeasured acceptance tests as unresolved.

## Rule 9

Use a bounded repair loop driven by numerical checks on the actual serialized candidate. Before choosing a repeat, estimate occupied volume and the corresponding feasible cell dimensions, then test whether molecular poses and all charged-site assignments fit those dimensions simultaneously. Calculate periodic contacts, including self-images and contacts between subsystems, and measure spatial occupancy; use the implicated atoms and images to select changes in pose, conformation or cell shape. Recompute every affected constraint after each change, undo failed steps, and compare alternative registries and repeats rather than accepting a guessed spacing. Preserve the best complete candidate, explicitly reporting measured failures and unresolved tests.

## Rule 10

For manual construction, use an indexed graph to build and validate a reusable Cartesian conformer before generating periodic copies. Derive all neighbor vectors at each atom from a consistent local geometry, including hydrogens, and numerically check the resulting bond lengths, angles and competing parent assignments rather than relying on visual templates. Where checks fail, solve or relax the affected connected fragment and remeasure it before replication. After placement and serialization, independently infer connectivity across periodic boundaries and subsystem interfaces, comparing it with the input graph and framework; repair unintended attachments or ambiguous parentage before treating the candidate as chemically valid.

## Rule 11

When a minimal repeat cannot accommodate the coupled molecular, interface and packing constraints, systematically compare larger composition-preserving repeats and distinct joint placements rather than forcing individual sites into place. For each trial derive the spacing from the occupied-volume estimate, fit intact conformers and interaction sites together, and calculate the limiting periodic contacts and voids. Change the implicated pose, conformation or cell and remeasure before selection. Rank candidates by molecular and network identity and severe failures before packing quality; retain an unverified candidate only as an explicitly provisional fallback.

## Rule 12

Fit charged sites by searching whole-molecule poses and allowed conformations against partner sites jointly. For each proposed interaction, calculate both donor-to-partner and hydrogen-to-partner distances and the donor geometry, using justified lower and upper bounds; also check every competing nearby atom and periodic image. A favorable direction or short separation alone is not evidence of a feasible interaction. If any site fails, adjust the pose, conformation, assignment or repeat and recheck all sites together; identify unmeasured bounds as uncertain.

## Rule 13

Construct the molecule from its indexed graph using a parameterized embedding and relaxation method when available. Otherwise solve connected ring systems jointly under bond, angle and closure constraints, attach branches in local frames and generate neighbor directions together. Establish the specified stereochemistry from ordered graph neighbors before placement. For every serialized copy, independently reconstruct its periodic geometry and verify each specified stereocenter against the input; correct any mismatch by rebuilding or applying a proper rigid transformation, not by accepting an unverified copy. Numerically check bonds, angles, competing attachments and valences, and repeat affected checks after repair.

## Rule 14

For a manual packing search, save a complete candidate early and allocate effort to an executable comparison rather than an elaborate unmeasured layout. Compute its composition-based occupied-volume estimate and cell volume, identify the shortest periodic nonbonded contacts and obvious empty regions, and record the results. Create an alternative by changing the repeat, molecular pose or spacing indicated by the worst defect, keeping Cartesian fragment geometry intact; recalculate the same quantities on the serialized alternative. Compare identity and severe contact failures before occupancy, retain the better complete artifact, and state which measurements could not be made.

## Rule 15

Derive an indexed atom-and-bond ledger from the input, including formal charges, closure bonds, hydrogen parents and stereochemical ordering. Construct each connected cycle system as a shared geometric constraint problem: use bond-order-dependent lengths and local angles, enforce every closure simultaneously, and attach substituents in the resulting local frames. Generate all neighboring hydrogen directions together, then relax the connected conformer while preserving connectivity and specified parity. Independently infer its bonds from coordinates and measure every local angle, hydrogen assignment and stereocenter before copying; rebuild the affected fragment when checks disagree. Repeat the comparison on each unwrapped serialized copy, including possible bonds to other fragments and images.

## Rule 16

Make a space-filling starting candidate by deriving the cell volume from the composition and an explicit occupied-volume estimate, rather than adding independent end-to-end molecular lengths to the slab thickness. Place intact molecules at their interface anchors, use tilt, registry and interpenetration to fit them within the resulting spacing, and enumerate nearby periodic images before selecting the repeat. If the fit fails, change the pose, conformation or in-plane repeat while preserving the network and molecular geometry, recalculate the spacing and limiting contacts, and compare the resulting candidate with the original; distinguish a calculated estimate from a verified packing test.

## Rule 17

Treat a complete output and a minimum executed validation loop as joint deliverables. First construct a composition-balanced periodic candidate using an explicit occupied-volume estimate to set its cell, then calculate basic bond geometry, periodic clearances and volume on those actual coordinates. Save that candidate, make a targeted alternative by changing the implicated geometry or placement, and remeasure before selecting between them. If specialized tools or reference values are unavailable, use transparent approximations and arithmetic, retain the best complete artifact, and distinguish computed results from checks that remain unresolved.

## Rule 18

Translate stereochemical notation into an explicit ordered-neighbor parity constraint before assigning coordinates; account for notation traversal order, implicit neighbors and ring closures rather than assuming a particular signed-volume convention. Calibrate the sign against the same ordering used for coordinate measurement, and check every specified center independently after periodic unwrapping. Verify substituent attachment and hydrogen parentage by comparing the reconstructed labeled graph with the indexed input, including competing bonds across subsystem boundaries.

## Rule 19

Make candidate selection an explicit feasibility decision on the serialized structure. Record the assigned interaction partners, limiting distances and angles, periodic nonbonded contacts, occupied-volume estimate and a spatial void measure for each trial. Reject a measured identity or serious contact failure rather than allowing an attractive cell dimension to compensate for it. If the available volume is excessive, alter molecular orientation, registry and cell dimensions together while preserving internal geometry and network connectivity; then recompute the coupled checks. Prefer a tested improvement over an untested layout, and label any remaining feasibility decision unresolved when its measurements are unavailable.

## Rule 20

For a molecule with multiple interaction sites, compare their internal separation and directional flexibility with candidate partner arrangements on the same interface and across adjacent interfaces before choosing a placement. Use those geometric constraints to distinguish folded, extended and bridging poses, and search conformers and partner assignments jointly. If the minimal repeat admits no viable arrangement, change the repeat and recompute the partner geometry and packing bounds before placing copies; do not move individual charged groups independently.

## Rule 21

Treat output construction as a staged, executable task: first save a complete parseable artifact, then check atom counts and charge balance, reconstructed periodic connectivity and local geometry, followed by closest nonbonded contacts and composition-relative occupancy. Use actual coordinates for each measurement. When the cell is too dilute, compute a revised volume from the occupied-volume estimate and a justified packing target; preserve Cartesian fragment and framework geometry while adjusting the cell and searching orientations and registries. If the revised cell introduces a collision or unintended bond, change the implicated pose or repeat and remeasure rather than accepting compression alone. Compare saved candidates by identity and severe defects before packing quality; return the best complete artifact, explicitly distinguishing calculated results from blocked checks.

## Rule 22

When no molecular modeling package is available, formulate conformer construction as a numerical constraint problem over Cartesian coordinates: minimize deviations from reference bond lengths and angles, cycle closure errors and nonbonded overlaps, with a signed parity constraint for each specified stereocenter. Initialize from connected local frames, vary the affected coordinates iteratively, and generate hydrogens from the remaining valence directions; retain and remeasure the lowest-error solution before making copies. If the solver cannot run, perform the same adjustments on the most discrepant connected fragment and identify constraints not checked.

## Rule 23

Turn packing estimates into a reproducible search rather than a single guessed layout. For each compatible repeat, derive the normal cell dimension from composition and a stated occupancy target, then generate placements by sweeping whole-molecule tilt, lateral registry and allowed torsions while fitting interaction sites jointly. Evaluate periodic contacts and occupancy on each serialized trial; if a larger footprint forces a larger repeat, recompute the normal dimension instead of retaining the former spacing. If approximate volume models disagree, test the resulting range of dimensions and treat systematic dilution as evidence to revise the estimate, not as a reason to keep the initial cell.

## Rule 24

Under limited tools or time, save a complete candidate early, but treat it as a checkpoint rather than the end of the task. Apply the relevant construction and feasibility rules to the actual coordinates before selection: first resolve molecular identity and local geometry, then assess periodic contacts, interface compatibility and composition-relative occupancy together. Reserve effort for at least one measured, targeted revision and comparison; if execution is blocked, return the checkpoint only as an unranked fallback and identify the specific blocked checks.

## Rule 25

Use failed feasibility checks to challenge the assumptions that generated a candidate, not merely to adjust its most obvious coordinate. Trace each defect to the coupled choices of conformer, repeat, placement and volume model; revise those choices together and test the same checks again. If a reference model is uncertain, compare plausible estimates and their resulting candidate cells rather than treating a single estimate as proof of feasibility. Preserve measured improvements and distinguish persistent failures from untested constraints.
