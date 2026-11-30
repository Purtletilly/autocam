# Rebuild spec (2026-11-30)

The safety work done on 2026-11-25/26 was lost when the cloud machine was replaced; only the code from before it
was recovered (this repo's first commit). The final reports of the engineers who built it survive, so this
document is the spec for rebuilding it, including what they learned. Read docs/SAFETY.md (rules S1-S14) and
docs/DECISIONS.md (owner policies) first; they are authoritative. Numbers below are the ones that worked before;
treat them as starting points, not as gospel.

Every workstream: work in your own git worktree/branch, commit often and `git push -u origin <branch>` after every
meaningful commit (the code must never again live only on one machine). Run `npx tsc --noEmit` and
`npx vitest run` before finishing; the suite must be green (known failures are `it.fails` reproductions that are
reported, never silent).

## Known bugs in the recovered code (found by the independent review; reproduce each before fixing)
Severity: S = could damage machine/stock/injure, M = wrong part, L = minor.
- S-1 toolpath.ts: outline (and cutout) paths are never checked against NEIGHBOURING parts. With parts 0.1 in
  apart every tool cuts into the neighbour (0.025 in with 1/8, 0.0875 with 3/16, 0.150 with 1/4); plunge points
  can land inside the neighbour.
- S-2 offset.ts offsetRight: a neck/gap narrower than the tool makes the offset loop cross itself; only a
  flipped segment is detected; the path runs through the wall (also dumbbell cutouts, outer notches).
- S-3 offset.ts + 4-decimal post rounding: a ~1e-4 rad corner kink makes a fill arc whose rounded end equals its
  start; OpenSBP reads end==start as a FULL CIRCLE centred on the part edge (cuts ~0.25 in into the part).
- S-4 toolpath.ts: pocket laps are linked with XY rapids at Z +0.05 instead of the clearance plane; rapids also
  descend into stock (J3 down to z+0.02).
- S-5 no validation of settings/library: clearHeight 0, unlimited overcut, a missing feed writes `MS, NaN, NaN`.
- M-1 round blind hole wider than ~4 tool radii cut as one contour leaves a pillar.
- M-2 pocket.ts drops the innermost lap when its perimeter < 0.01 in (small square pockets left uncut).
- M-3 pocket.ts leftover-centre ring only at the widest spot: L-shapes / pockets with islands keep a standing wall
  (about half of 150 fuzzed shapes left > 0.03 sq in uncut).
- M-4 pocket.ts reach check only errors on unreachable strips wider than 0.6 r.
- M-5 every part cut to the THICKEST part's depth (decision now: mixed thickness blocks the file).
- M-6 work-area check ignores the tool radius on the datum side.
- M-7/M-8 parser: non-line/circle edges become straight chords and assembly transforms are ignored, warning only.
- M-9 any inside fillet smaller than the tool radius refuses the whole feature (should vanish from the offset).
- L: near-zero-length edge refuses the part; rapid-down moves into stock; missing length unit taken as metres.
- loopBBox (geom.ts) samples arcs with 0.002 in chord error: bounding box of round outlines up to 0.004 in short,
  which shifts the datum.
- Pocket lap direction must be judged against the stock present WHEN the lap is cut (DECISIONS.md). Previously
  found: laps cut in usefulness order and blind-hole floors cleared after the wall run conventional when climb
  is chosen; corners on the OPEN part edge (shoulders) were wrongly exempted as round-tool remnants and left uncut;
  a pocket with 0.03 in inside corner radii was wrongly refused (inside corners smaller than r leave the normal
  remnant, which is allowed).

## W1 Independent verifier + export gate (src/verify/**, test/verify/**, UI gate)
Re-parse the POSTED .sbp text and simulate it; share nothing with the generator except parseStep output (S12).
- sbpParse.ts: strict parser of the OpenSBP subset postOpenSBP writes (SA, CN, IF %(25)=1 THEN GOTO UNIT_ERROR,
  &PWMaterial, &PWZorigin, &Tool, &ToolName, TR, C6, C7, C9, PAUSE, MS (in/SECOND), JS, JZ, J2, J3, M2, M3, MZ,
  CG with centre offsets relative to start, 1=CW -1=CCW, END, labels, ' comments). Unknown/malformed line,
  non-ASCII, missing final newline = S10 error.
- heightmap.ts: flat end mill height field (typed arrays); 0.01 in grid single part, 0.02-0.05 on sheets. For
  every cell record the time the cutting motion lowered it and the height just before (rapids break the record):
  needed for cut-time direction and reused by the 3D view. Export a public simulate function for the 3D view.
- target.ts: finished sheet from parseStep faces ONLY (highest up-face covering each cell; no up-face inside the
  silhouette = through opening). Own rotation/datum transform; a test proves it agrees with placeDetection for
  4 rotations x 4 corners. Scanline fill must handle vertices exactly on row centres (bug seen before).
- safety.ts / surface.ts: S1-S10. S8 at CUT TIME: each arc and each straight run >= 4 cells is judged from the
  record: material on one side only decides it (right of travel = climb for a CW spindle); material on both sides
  (slot): fall back to the finished wall, counting only finished material above the cutting depth; not judged:
  air, slots whose faces are removed later, anything within two tool radii of the plunge that started the run;
  thresholds: material > 0.001 in above the cutting depth, >= 3 cells per side. S3 waste ring by true (Euclidean)
  distance from the part edge, 1.5-2.5 cells, capped 0.01 in inside the kerf (square dilation gave false errors on
  coarse grids). Corner remnants up to 4 tool radii long and 0.35 r thick: warning. S4 low XY hop = error.
- index.ts: verifyPosted(text, stepModel, opts) and verifyPostedAsync (25 ms slices); opts carry turns, corner,
  overcut, climb, workArea, feeds, toolDiameter, thickness, excluded regions (features the user switched off).
- UI: 'Safety check' section in the right panel; re-check 300 ms after each recompute; 'Checking...'; Save and
  Copy disabled until the check finished with no errors; a crash of the check blocks export.
- Tests: the 3 samples x 3 tools x 2 materials x climb/conventional verify clean wherever the generator does not
  refuse; MUTATION tests, each must fail with the expected code and the unmutated file must pass: shift one hole
  0.05 in, delete a depth pass, deepen a move 0.05 below the sheet, rapid XY at cutting depth, remove the final
  retract, swap an arc direction, 200 degree arc, remove TR/C6, drop the outline, cut into a neighbour, feed 0,
  unknown command, truncated file, reversed island lap / wall lap / interior ring (at cut time). Determinism (S11),
  invariance (S14). Perf before: nested sheet ~1-2 s at 0.02 in, single parts 20-170 ms.
- Expected generator failures until W2/W3 land: S1 on the nested sample (neighbour gouge); keep them as it.fails
  in test/verify/found-bugs.test.ts.

## W2 Toolpath + post safety (src/cam/toolpath.ts, clearance.ts, library.ts, src/post/**, UI errors/override)
- clearance.ts: before emitting any op, the tool disc along every cutting move (lines exact, arcs as chords
  <= 5e-5 in error, plunge points included) must not overlap any OTHER part's finished material (outline minus its
  through holes/cutouts) beyond 0.002 in; through cuts also against the part's own finished material. Violation:
  op not emitted, Program.errors gets e.g. "Outline of Part 17 cannot be cut with the 1/4 in tool: neighbouring
  part Part 19 is 0.100 in away, the 1/4 in bit needs a gap of at least 0.248 in (the cutter would overlap Part 19
  by 0.150 in). Largest bit that fits this gap: none." plus a first line "The whole file is blocked: ...".
- Travel: every XY rapid at the clearance plane; below the approach plane always plunge at feed.
- Post arcs: an arc piece with chord < 0.0098 in (shopbot.cps minimumChordLength) becomes a line or nothing; full
  circles end exactly at start; arcs < 1e-4 in become lines; arcs split to <= 180 degrees (already done).
- validateSettings (approach 0.02-6, clear >= approach + 0.05, overcut 0-0.05, work area, screw limit,
  direction), validateCutParams (feeds 0.5-600 ipm, rpm 5000-24000, stepdown/stepover in (0,100]),
  validateLibrary; validateProgram scans the finished command stream (low XY rapids, rapids down into stock,
  depth over the limit, non-numeric values, arc radius mismatch) and runs in the generator and again in the post;
  failure = comment-only file with no motion. Messages never contain NaN/undefined/Infinity.
- Per-part depth (Op.depth); mixed thickness, same-name parts with different thickness, a feature whose part is
  missing: errors. Work area with the real tool-centre extents on all four sides (does not fit: error; runs past
  the datum: warning).
- Blind round holes with a pillar (R - r > r): clear the floor (pocketRingsCached on the disc R - r) FIRST, then
  the wall lap, so laps keep climb at cut time. Through holes and small blind holes: contour only.
- Enabled features that cannot be produced (hole smaller than the tool, offset failure, unreachable pocket) are
  errors, not warnings. Program gains `errors: string[]`.
- postOpenSBP(prog, meta, overriddenErrors?): after the header comments one line per overridden error
  `' OVERRIDDEN ERROR (owner accepted the risk): ...`; errors not overridden `' ERROR - DO NOT RUN: ...`; an
  override never puts refused (colliding) cuts back.
- UI (src/main.ts, after W1 is merged): Program.errors and Detection.errors shown in red under 'Errors and
  warnings' and they block Save/Copy together with the verifier's errors; typed override "I accept the risk"
  unlocks Save/Copy for that exact program only (any change resets it) and the saved file lists every accepted
  error; tool menu shows 'blocked' for tools with errors.

## W3 Offset + pocket (src/cam/offset.ts, src/geom.ts, src/cam/pocket.ts)
- offset: exported validateOffset; reject when unsure: closed, no segment < MIN_SEG 2e-4, no self-intersection /
  touching / hairpin, never nearer than d - 5e-4 to the source, never farther than d + 1.5e-3, signed area grew.
  Snap joint ends closer than MIN_SEG; near-tangent left turns < 0.05 rad use a miter (exact to ~d*theta^2/8);
  merge remaining short segments (no arc may round to start==end at 4 decimals: test kinks 1e-6..0.06 rad);
  concave arcs with R < d vanish and neighbours join at their intersection (drop flipped edges iteratively);
  drop input edges < 1e-5. Slots narrower than the tool are refused (not bridged); a dumbbell's true offset is two
  loops: refuse. 100-segment loop offsets < 50 ms. Fuzz 600 filleted outlines x 3 tools: every returned loop valid.
- loopBBox exact: endpoints plus the 0/90/180/270 degree extrema inside each arc's sweep; CW, CCW, full circles.
- pocket: keep the innermost lap however small; rest-machining after the offset laps (uncut = pocket minus union
  of swept tool discs, via Clipper; rounds at spacing r, r/2, r/4, r/10; <= 400 candidate laps per round; add a lap
  only if it clears real uncut ground; target 0.005 in; refuse "Could not clear all of this pocket" if more than
  0.0056 in remains). Reach check exempts only real round-tool remnants (disc r/tan(theta/2) + 0.02 at corners the
  tool genuinely cannot reach because a finished wall is within reach) - NOT corners on the open part edge, and
  inside corners smaller than r are the normal allowed remnant. Lap direction chosen from the stock that exists
  when each lap is cut, in the actual cutting order. Avoid Clipper offsets that shrink a shape past its own size
  (very slow in the JS library). Keep: shoulder run-off only into space no part occupies; the 1/8 in nested
  ledge = one main lap plus short corner pieces (< 24 in per pass); cache key complete (rotated/mirrored copies).
- Property test: 200 random pockets (rectangles, L-shapes, islands, concave stars, circles with/without hole) x
  3 tools, independent checker (union of swept discs, corner-remnant exemption, 0.006 in sliver opening, tool
  never leaves the pocket): zero silent uncut ground (before the fix: 396 silent; after: 0, 61 legitimate refusals).

## W4 STEP importer (src/step/**, minimal src/cam/features.ts)
parseStep returns ParsedStep = StepModel + errors[] (blocking; optional errors? on StepModel/Detection so
hand-built test models compile); detectFeatures copies them into Detection.errors. parseStep throws only when the
text is not STEP at all. Exact: LINE, CIRCLE (full/partial), B-splines of every kind via Bezier pieces with a
proven chord bound <= 0.0002 in, rational splines that are exactly circles -> arcs, ELLIPSE (equal axes -> arc),
TRIMMED_CURVE and surface curves through to the basis curve. Placement: ITEM_DEFINED_TRANSFORMATION in either
argument order (each side its own units), MAPPED_ITEM (one solid per instance), any Z rotation, mirroring (loops
reversed back so outer stays CCW). Orientation: sheet on edge -> exact quarter turn choosing the side with pockets
on top; other tilts: error; never flip upside-down files. Units: SI with any prefix, CONVERSION_BASED_UNIT with
its factor; none declared: error. Refuse with a named error: unrepresentable curves, non-2.5D faces (sloped
planes, cones, spheres, tori, non-Z cylinders, non-vertical spline walls), underside pockets/undercuts, open
shells, loop gaps > 1e-5, zero-area faces, self-crossing/touching loops, holes outside the outline, winding vs
normal contradictions, inside-out solids, FACETED_BREP / BREP_WITH_VOIDS / tessellated models, missing/duplicate
entities, duplicate/overlapping solids, mixed thickness, scaled instances, unused placement markers with several
parts, unused ITEM_DEFINED_TRANSFORMATION. 700 KB parses < 1 s (was ~245 ms). Handwritten STEP fixture generator
in test/step/fixture.ts; ~150 tests; docs/IMPORTER.md.

## W5 Fragile geometry (src/cam/fragile.ts + Settings/UI fields)
Per part, per depth level (top surface and every pocket floor): material = outline minus enabled through
openings minus pockets whose floor is below the level; Clipper opening by (t + 0.002)/2 with round joins finds
candidates; drop pieces narrower than 0.002 in; measure by rays along the inward normal to a facing wall (normal
within 30 degrees of opposite); name it wall / rib / web / tab; report once across levels, max 6 warnings per part
(blocks always listed). Floor skin = blind floor height above the sheet bottom (floor at 0 is a through cut).
Small part = bounding box below the limit in either direction (warning only). Settings thinWarn 0.06, thinBlock
0.03 (strict "below"; 0.0003 in chord allowance; 0 turns a check off), smallPartWarn 1.0; validate
0 <= thinBlock <= thinWarn <= 1 and smallPartWarn 0..12; three UI fields; corners sharper than 30 degrees count
as thin (policy). The three samples must report nothing; nested sheet analysis < 600 ms (cache per Detection).

## W6 3D view (src/view/**, UI) - includes owner requests from 2026-11-29/30
2D/3D toggle above the canvas; three.js pinned exactly and bundled (no runtime fetch; artifact.html stays one
page, ~1.5 MB before). Part solids = union of vertical prisms, one per up-facing STEP face, earcut caps + walls,
smooth normals on curved walls, placement derived from placeDetection's output. Toolpaths: feeds and plunges
coloured by depth, rapids dashed and toggleable. Playback tool cylinder at stateAt(timeline, t). NEW: LIVE stock
removal synced to playback (simulate incrementally as t advances, update only the dirty patch of the mesh or draw
the height field with a shader; snapshots so scrubbing backwards stays fast; coarser grid on big sheets while
animating). NEW: smoother stock walls (smoothed normals on the height-field surface, finer cells near walls).
Orbit/pan/zoom, Reset view, CSS-token colours, repaint on theme change, clear message without WebGL2, dispose
geometry on recompute. Tests: solid volume = expected for the samples, placement agreement 4 rotations x 4
corners, toolpath polylines = command endpoints, tool pose = stateAt.

## W7 Adversarial corpus (test/helpers/stepWriter.ts, test/corpus/**, docs/CORPUS.md)
STEP writer for closed-shell AP242 parts (LINE/CIRCLE/ELLIPSE/B-spline edges, PLANE/cylinder/cone/sphere/torus/
extrusion walls, SI and inch units, transforms). ~110 cases with ground truth written from the spec and expected
class per DECISIONS.md. Gate per case x tool (+ aluminium for some): parse -> features -> placeDetection ->
generate -> postOpenSBP -> verifyPosted must end REFUSED (blocking errors) or VERIFIED (no errors, verifier passes,
independent ground-truth checks find nothing). Report script `KNOWN_OUT=test/corpus/known.ts npx vite-node
test/corpus/report.ts out.json` regenerates the it.fails list. Corpus part of the suite < ~45 s. Previously the
gate showed 0 unsafe files passing; remaining failures were generator issues listed above.
