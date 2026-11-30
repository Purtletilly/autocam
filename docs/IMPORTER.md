# STEP importer (src/step/**)

Reads AP203 / AP214 / AP242 B-rep files of flat-sheet (2.5D) parts and returns, for every solid instance, the
boundary loops of its flat faces as exact lines and arcs in inches, in world (assembly) coordinates. Anything it
cannot represent exactly, or that cannot be cut from a sheet, becomes a **blocking error** (SAFETY.md S13: fail
closed). Rebuilt 2026-11-30 from docs/REBUILD.md W4.

## API

```ts
parseStep(text: string): ParsedStep          // throws only when the text is not a STEP file at all
interface ParsedStep extends StepModel { errors: string[] }
interface StepModel { unitName; toInch; solids: StepSolid[]; warnings: string[]; errors?: string[] }
interface StepSolid { name; faces: PlanarFace[]; otherFaces /* always 0 now */; id?; instance?; mirrored? }
interface PlanarFace { nz: 1 | -1; z; loops: Loop[]; id? }
```

- `errors` are blocking: when non-empty nothing may be exported. `detectFeatures` copies them into
  `Detection.errors` (optional field, so hand-built models in tests still compile) and adds its own (a solid with
  no flat top/bottom is now an error, not a warning). **The UI must show `Detection.errors` in red and block
  Save/Copy while any exist** (lead wires this; see REBUILD.md W2 UI).
- `warnings` are informational (today only: "the sheet stands on edge ... turned an exact quarter turn").
- Every message names the solid and the STEP entity, e.g.
  `Part 3 (#9491): face #812 is a cone (tapered wall) (surface #640); only flat faces parallel to the sheet and vertical walls can be cut.`
- `unitName` is the declared unit (`metre`, `millimetre`, `inch`, ...; several joined with ` + `); `toInch` is the
  first solid's factor. All coordinates returned are already in inches.
- Solids placed several times get names `Part`, `Part (2)`, ... and `instance` 1, 2, ...
- Outer loops are CCW about the face normal (CCW in XY on up faces, CW on down faces); mirrored instances are
  reversed back so this always holds.

Files: `p21.ts` (Part 21 lexer), `math.ts` (rigid transforms, exact quarter turns), `curves.ts` (B-spline ->
Bezier, flattening with a proven bound, circle detection, ellipses), `loops.ts` (exact area, crossings,
containment), `parser.ts` (units, representation graph, orientation, solids, model checks).

## What is exact

| Geometry | Result |
|---|---|
| LINE | the segment between its vertices (vertices must lie on the line within 1e-5 in) |
| CIRCLE, full or partial, axis +Z or -Z, any reference direction | exact arc (direction from the transformed frame) |
| ELLIPSE with equal semi-axes | exact arc |
| ELLIPSE, unequal axes | rational quadratic Bezier pieces (<= 90 deg each), flattened with the proven bound |
| B_SPLINE_CURVE_WITH_KNOTS, BEZIER_CURVE (one or many pieces), UNIFORM_CURVE (unclamped), QUASI_UNIFORM_CURVE, complex-entity forms, RATIONAL_B_SPLINE_CURVE of each, any degree 1..30, any knot vector | Bezier extraction by knot insertion, then flattened with the proven bound; degree 1 is exact |
| Rational quadratic pieces that are exactly circular (isosceles control triangle, w = cos of the base angle, verified on the curve) | exact arcs, merged across pieces: a 7- or 9-point rational circle hole is a round hole |
| POLYLINE | exact lines |
| TRIMMED_CURVE (either sense), SURFACE_CURVE, SEAM_CURVE, INTERSECTION_CURVE, BOUNDED_SURFACE_CURVE | read through to the 3D basis curve; the edge's vertices bound it |

Edges using only part of a spline (vertex mid-curve), closed splines (one vertex, including a vertex away from
the curve's start: the range wraps), and edges against the curve direction are handled. Vertex parameters are
found by branch-and-bound over the Bezier convex hulls; vertices must lie within 1e-5 in of their curve.

**Chord bound (proof).** With positive weights a rational Bezier piece lies in the convex hull of its control
points. A piece is accepted as one chord when every control point is within FLAT_TOL = 1e-4 in of that chord, so
the piece is within 1e-4 of the chord; since the piece is continuous and joins the chord's ends, every chord point
is also within 1e-4 of the piece (two-sided). Pieces failing the test are halved (de Casteljau). Afterwards
interior points closer than THIN_DIST = 1e-4 to the previous kept point are dropped; a run of dropped points all
lie within 1e-4 of the kept point, which adds at most 1e-4 both ways. Total: CHORD_BOUND = 2e-4 in. Interior
segments of a flattened run are >= 1e-4 long. Zero/negative weights are refused (the hull argument fails).
Tests check the bound against dense de Boor sampling both ways on 40 random splines and every fixture curve.

Z: all control points (hence the whole curve) and vertices of a flat face's edges must be within 1e-5 in of the
face's plane.

## Placement

- Representations joined by plain SHAPE_REPRESENTATION_RELATIONSHIPs share coordinates.
- REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION with ITEM_DEFINED_TRANSFORMATION: child -> parent is
  `parentItem * inverse(childItem)`. Which representation is the child comes from the assembly usage
  (CONTEXT_DEPENDENT_SHAPE_REPRESENTATION -> NEXT_ASSEMBLY_USAGE_OCCURRENCE); without product structure rep_1 is the
  child. Which item belongs to which side is taken from the representations' item lists, so both argument orders
  work. Each side's placement is converted with its own representation's units.
- CARTESIAN_TRANSFORMATION_OPERATOR_3D as the operator or as a MAPPED_ITEM target (may mirror; scale must be 1).
- MAPPED_ITEM: `target * inverse(mapping_origin)`; one solid per instance.
- Nested assemblies compose; any rotation is applied; a determinant < 0 (mirror) reverses loops so the outer
  stays CCW and holes stay holes. Cycles are errors.

## Orientation

If every face is flat-and-horizontal or a vertical wall along Z and nothing faces down above the bottom, the file
is used as drawn. Otherwise the four exact quarter turns that bring +X, -X, +Y, -Y onto +Z (integer matrices) are
tried and the first one that makes the whole model 2.5D with nothing facing down above the bottom is used
("pockets on top"); if Z itself was valid apart from underside faces, a turn is only taken when it makes the
sheet thinner (a sheet standing on edge), so an upside-down block is never rolled onto its side. Files are never
flipped over: an upside-down sheet with pockets underneath is refused. Any other tilt (even 0.001 deg) is refused
because its faces are sloped. Directions within 1e-6 rad count as parallel/perpendicular.

A plain block with no holes or pockets is valid along Z and is left as drawn (its thickness is whatever Z is).

## Units

SI_UNIT(.prefix., .METRE.) with any SI prefix; CONVERSION_BASED_UNIT with its LENGTH_MEASURE_WITH_UNIT factor,
recursively (the factor decides, never the name); several length units per file (per representation context).
No units, no length unit, a conversion unit without factor, an SI length unit that is not a metre, or an unknown
prefix: error. (The old code assumed metres.)

## Refusals (each a blocking error naming the entity)

- Curves: OFFSET_CURVE_3D, PCURVE-only edges, HYPERBOLA, PARABOLA, CLOTHOID, COMPOSITE_CURVE, CURVE_REPLICA and any
  other type; vertex off its curve; curve out of the face plane; tilted circle in a flat face; zero/negative
  weights; malformed knot vectors; an open curve used as a closed edge; an edge against an open curve.
- Faces: sloped planes, cones, spheres, tori, surfaces of revolution, offset surfaces, non-Z cylinders, extrusions
  not along Z, B-spline surfaces that are not straight vertical (ruled along Z, separable weights) walls, flat
  faces given as B-spline surfaces, unsupported face types (SUBFACE ...), VERTEX_LOOP / POLY_LOOP bounds, vertices
  of plane / cylinder faces more than 1e-5 in off their surface.
- Underside pockets / undercuts: a down-facing face above the bottom.
- Shells: OPEN_SHELL, missing faces (edge used once), edges used twice the same way, edges shared by > 2 faces,
  inside-out solids (negative volume), zero volume, no flat top/bottom.
- Loops: gaps > 1e-5 in (smaller gaps are snapped closed; edges shorter than 1e-5 are absorbed instead of refusing
  the part), zero area, self-crossing or touching (exact line/arc intersection, 1e-7 in), loops of one face
  crossing or touching, holes outside the outline, holes inside holes, FACE_OUTER_BOUND that is not outermost,
  winding that contradicts the face normal.
- Kinds of model: FACETED_BREP, BREP_WITH_VOIDS, any TESSELLATED_* / TRIANGULATED_* entity,
  SHELL_BASED_SURFACE_MODEL, MANIFOLD_SURFACE_SHAPE_REPRESENTATION.
- File: unreadable entities, duplicate entity ids, missing referenced entities, truncated DATA section, no solids.
- Sheet: duplicate or overlapping/touching solids (seen from above; a part inside another's cutout is fine),
  mixed thickness (> 1e-5 in), scaled instances, unused ITEM_DEFINED_TRANSFORMATION, a placement marker away from
  the origin that no transform uses when there are several parts, solids outside any representation when the unit
  is ambiguous.

At most 8 messages per solid are listed (then "N more problems").

## Tolerances (inches)

LOOP_GAP 1e-5 (snap / refuse), ON_CURVE 1e-5, PLANE_TOL 1e-5, angle 1e-6 rad, FLAT_TOL 1e-4 + THIN_DIST 1e-4 =
CHORD_BOUND 2e-4, touching 1e-7, thickness equality 1e-5, rational-circle test 1e-9 relative.

## Tests (test/step, 174 tests)

`fixture.ts` is a handwritten STEP writer independent of src/step (own de Boor evaluation): sheet parts from 2D
loops of lines, arcs, every B-spline form, ellipses, polylines and raw entity text; holes, pockets, islands;
units; assemblies (IDT in both orders, with/without product structure), MAPPED_ITEM, CTO; a global rigid map for
on-edge / tilted / upside-down files; mutations for every refusal. Suites: `curves.test.ts` (math),
`edges.test.ts`, `placement.test.ts`, `refusals.test.ts`, `samples.test.ts` (the three samples give no errors and
byte-identical features to a snapshot of the recovered importer taken before any change: `samples.snapshot.json`).

Speed: nested-sheet.step (690 KB, 20 parts) ~150-200 ms; a synthetic 700 KB-equivalent file of spline-edged parts
< 1 s (both asserted).

## Known gaps

- Higher-degree rational splines that happen to be circles are flattened (bound 2e-4), so such a hole is a
  cutout, not a round hole.
- Flattened splines yield many short lines (>= 1e-4 in apart); the offsetter (W3) must cope.
- Walls on extrusions / B-spline surfaces are checked for verticality but their vertices are not checked against
  the surface (planes and cylinders are).
- Overlap / containment uses polygons sampled at 1e-4 in; parts closer than that to each other may be misjudged
  (crossings themselves are exact).
- Part names come from MANIFOLD_SOLID_BREP names, not product names.
