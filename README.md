# CNC Slicer

Load a flat-sheet STEP file, pick a tool and material, export a ShopBot (`.sbp`, OpenSBP) toolpath.

```bash
npm install
npm run dev      # http://localhost:5173
npm test
npm run build
```

## Where things are
- `src/data/library.json` - the tool → material chart (feeds, stepdown %, stepover %, rpm). Edit this to change cutting data.
- `src/step/parser.ts` - STEP reader (planar +/-Z faces, lines, circles).
- `src/cam/features.ts` - profile / hole / cutout / pocket detection.
- `src/cam/offset.ts` - arc-preserving tool-radius offset.
- `src/cam/pocket.ts` - pocket clearing (offset rings, shoulders run off the part edge).
- `src/cam/timeline.ts` - time-ordered walk through the program (same feeds as the time estimate); drives the playback bar.
- `src/cam/toolpath.ts` - passes, ordering, direction, time estimate.
- `src/post/` - `opensbp.ts` (written to match the shop's Autodesk ShopBot post: header, `C7/&Tool/C9`, `TR/C6`, `J2/J3/M3`, `CG` arcs split at 180 degrees, speeds in in/s).

## Samples (public/samples)
`l-plate.step` (through cuts), `counterbore-plate.step` (pocket + bore), `nested-sheet.step` (20 parts: shoulder, round pocket, bore, screw dimples).

## Notes
- Operation order: screw holes (round holes up to the "screw hole max Ø" field, default 0.5"), then pockets, then other inside cuts (large bores, cutouts), then the outline.
- `toolNumber` in `library.json` is written to the ShopBot file as `&Tool = n`; set it to match the shop's tool table.
- Pocket tool paths never enter space occupied by another part on the sheet. If a tool cannot reach a whole pocket (e.g. a shoulder next to a neighbour 0.1" away) the app says so instead of cutting part of it.

## Ideas (not built)
- Screw hold-down: find leftover waste areas between parts, check at least 2 screws fit (screw head diameter + edge margin), and add the drilling to the cut file.

## Not built yet
Tabs (not needed: parts are held with screws), STEP B-spline edges, assembly transforms.
