# Independent verifier (W1)

`src/verify/` checks a posted ShopBot file against the STEP model it was made from, by means independent of the
generator (docs/SAFETY.md S12). Its only inputs are the **posted text** and **parseStep's output**. It imports
nothing from `src/cam`, `src/post` or `src/geom.ts` except the `Loop`/`Seg` *types* (the shape of parseStep's
output). Its geometry (polygonising arcs, exact bounding boxes, point-in-polygon, distances) is its own
(`vgeom.ts`), so a generator geometry bug cannot hide itself by appearing on both sides.

## API (`src/verify/index.ts`)
```ts
verifyPosted(text, stepModel, opts): VerifyResult          // synchronous
verifyPostedAsync(text, stepModel, opts, signal?, sliceMs = 25): Promise<VerifyResult>
```
`opts`: `turns`, `corner` (the placement chosen in the app), `toolDiameter`, `thickness` (must match the STEP),
`overcut`, `climb`, optional `feeds {xy, plunge}` (in/min), `clearHeight` (default: the file's first JZ),
`workArea {x, y}`, `excluded {loops, outlines}` (features the user switched off: removal not required inside
`loops`, given in STEP coordinates; separation not required for the named parts), `toolNumber`, `cell` (grid
override). `VerifyResult`: `ok` (no errors at all), `errors`, `warnings` (each `{code, severity, message, line?,
x?, y?}`), `stats` (grid, timings, cut length, number of direction judgements) and, for reuse, `program`, `sim`,
`target`, `grid`. A thrown exception is never ok: callers treat it as "blocked".

Public simulation for the 3D view (`heightmap.ts`, re-exported from `index.ts`): `gridFor(box, margin, cell?)`,
`new StockSim(grid, toolRadius)` with `apply(move, id)` per move (incremental playback; keep snapshots of
`height` for scrubbing back), `simulate(moves, grid, r, upTo?)`. `parseSbp(text).moves` are `SimMove`s.

## Pipeline
1. **sbpParse.ts** - strict reader of the subset postOpenSBP writes: `SA`, `CN, 90/91`, the unit check,
   `&PWMaterial`, `&PWZorigin = Part Surface`, `&Tool`, `&ToolName`, `TR`, `C6`, `C7`, `C9`, `PAUSE`,
   `MS` (in/SECOND), `JS`, `J2/J3/JZ`, `M2/M3/MZ`, `CG, , x, y, i, j, , dir` (centre relative to the start,
   1 = CW, -1 = CCW, end == start = FULL circle), `END`, the `UNIT_ERROR:` label, `'` comments. Any other line,
   extra spaces, a malformed number (`NaN`), non-ASCII, a missing final newline, motion after `END`: S10.
   Commands are then interpreted into moves (unknown start position, feeds in force, spindle state, sections
   named by the operation comments).
2. **target.ts** - the finished sheet from parseStep faces only: per cell the highest up-face covering it
   (height relative to the sheet top), inside a silhouette (outer loop of the bottom face) with no up-face =
   through opening, otherwise waste. Own placement: exact quarter turn, then the chosen corner of the EXACT
   bounding box at 0,0 (tested equal to `placeDetection` for 4 rotations x 4 corners on straight outlines).
   Scanline fill with a half-open rule and a widened row range (a vertex exactly on a row centre dropped a row
   before). Exact distance fields: to any plan edge, to walls (edges with higher finished material across; open
   part edges excluded) and to the part outlines (for the waste ring).
3. **heightmap.ts** - flat end mill height field (Float32), 0.01 in cells, 0.02 in (up to 0.05) on big sheets.
   A move lowers every cell whose centre is within the tool radius of the path (capsules, arcs as chords
   <= min(0.0005, cell/20)). For every cell it records the move that last lowered it and the height just before
   (rapids write -1: they break the record). A second, cheaper simulation with the tool grown by 0.003 in tells
   rounding slivers from real uncut material.
4. **safety.ts** - the checks below. Tolerances are in `TOL` (one place).

## Checks and codes
| Code | What fails |
|---|---|
| S1 | A finished surface (any part's, so a neighbour counts) cut more than 0.005 in below its target; within 0.005 in of an edge the lower side of the edge is allowed. The message names the part and the line/operation that cut it. |
| S2 | Material more than 0.005 in above the target inside a part (pocket floors, through openings), after removing slugs (material cut free that holds no finished surface falls out), slivers within 0.006 in of a wall, and what the 0.003 in-grown tool would remove. Round-tool corner remnants (<= 0.35 r thick, <= 4 r long) are a warning. |
| S3 | Waste next to an outline not cut through in the ring 1.5-2.5 cells out by Euclidean distance (capped 0.01 in inside the kerf); connected uncut pieces that are small concave-corner remnants are a warning. |
| S4 | XY rapid below the clearance plane (or at/under Z0 + 0.02), a rapid that removes material (crash), an XY move before the height is known, no final retract to the clearance plane. |
| S5 | Any Z below -(thickness + overcut) - 0.0001; thickness in the settings or `&PWMaterial` not the STEP's; mixed part thickness. |
| S6 | Feed missing, <= 0 or above 600 in/min; posted feed differs from the chosen one; a cutting move that changes XY and Z together. |
| S7 | Work area exceeded (tool radius included; running past the datum is a warning). Placement: the through cuts must sit exactly r outside the STEP's exact bounding box (0.0005 in), otherwise X0 Y0 is not the corner of the parts. |
| S8 | Arc radius mismatch >= 0.002 in, sweep > 180 degrees, full circle; and the cut direction AT CUT TIME (below). |
| S9 | Cutting before `&Tool`/`TR`/`C6` or without the dwell, while the spindle is stopped, no `C7` after the last move, wrong tool number, rpm outside 5000-24000. |
| S10 | Syntax and structure (header, END, unit-error block, ASCII, final newline, no motion). |
| S13 | The STEP target cannot be trusted (parseStep errors, chorded curves, ignored transforms, non-flat faces, overlapping parts). |

### S8 at cut time
Each cutting run (plunge to retract at one Z) is judged when it ends, from the cut-time record: every cell the
run lowered from more than 0.001 in above the cutting depth is attributed to the nearest point of the run's path
(at a vertex, the mean direction there; beyond the run's ends and within two tool radii of the plunge: not
judged) and counted left or right of travel if it lies 0.4 r .. r + 0.75 cell from the path. Each arc and each
straight run of >= 4 cells (short moves grouped) is a chunk. Material on one side only decides: right of travel =
climb for a clockwise spindle. "One side only" means the other side has < 3 cells and the material side has
>= 3 cells and >= 25 % of what the band beside the chunk holds (less is grazing, e.g. where a lap closes on itself).
Material on both sides (a slot) falls back to the FINISHED walls 1.5 cells beyond the tool edge, counting only
finished material above the cutting depth; nothing finished on either or both sides: not judged.

## UI gate (src/main.ts)
'Safety check' section at the top of the right panel. Every recompute starts a new check 300 ms later
(`verifyPostedAsync`, previous check aborted) and shows 'Checking...'. Save and Copy are enabled only when the
check finished with no errors for exactly the text that would be exported; any change disables them again; a
crash of the check blocks export and says so. Errors are listed in red, notes (remnants) in grey.

## Tests (test/verify)
- `units.test.ts` - parser, simulator, target/placement (incl. 4 x 4 agreement with placeDetection and the
  vertex-on-row-centre case), determinism S11, invariance S14 (translate, rotate 90, mirror), async = sync.
- `mutations.test.ts` - clean bases (l-plate, a pocket with a boss island, two parts) pass; each mutation fails
  with its code: shifted hole S1, deleted depth pass S2/S3, deepened pass S5, rapid at depth S4, no final
  retract S4, swapped arc S8, 200 degree arc S8, no TR/C6 S9, dropped outline S3, cut into a neighbour S1 (names
  it), feed 0 S6, unknown command S10, truncated S10, reversed island / wall / interior lap (climb and
  conventional) S8 only.
- `samples.test.ts` - 3 samples x 3 tools x 2 materials x 2 directions with the EXACT expected errors and the
  operation each message must name; the counterbore with low hops lifted is clean (nothing hides behind S4);
  4 rotations x 4 corners give the same verdict.
- `found-bugs.test.ts` - generator bugs the verifier catches, as plain "verifier catches it" tests plus
  `it.fails` statements of the correct behaviour (turn them into plain tests when fixes land).

## Generator bugs caught (recovered code, 2026-11-30)
S-1 neighbour gouge on the nested sheet (S1, all tools; outlines also cut conventional into the neighbour, S8);
S-4 pocket laps linked by XY rapids at Z 0.05 (S4); loopBBox datum shift of 0.002 in on a round part (S7);
S-3 corner kink posted as a full-circle CG (S8 + S1); S-2 dumbbell neck: the offset runs through the walls (S1);
M-1 pillar left in a wide blind hole (S2); M-2 small square pocket left uncut (S2); M-3 cusps at 100 % stepover
lap corners (S2); pocket corner pieces cut against the chosen direction at cut time (S8); shoulder lips left on
the open part edge (S2); enabled features skipped with a warning only (holes smaller than the tool, unreachable
pockets, refused outline: S2/S3/S10); S-5 `MS, NaN, NaN` (S10).

## Limits
- Resolution is the grid: 0.01 in on single parts, 0.02 in on the nested sheet (~1.3 s there; single parts
  0.05-0.4 s). Gouges and uncut ground smaller than a cell can be missed; the 0.005 in tolerances are applied to
  cell centres.
- Flat end mill only, straight-line J3/M3 interpolation assumed; helical CG plunges are not in the subset.
- The stock is assumed to be the part thickness with Z0 on top and to extend beyond the grid; what happens
  outside the parts' box plus the kerf margin is only checked by the motion checks.
- The S8 judge needs >= 3 cells per side: at 0.02 in cells, light engagements with the 1/8 in tool may go
  unjudged rather than misjudged.
- The verifier trusts parseStep for geometry; it only refuses what parseStep flags or cannot represent (S13).
