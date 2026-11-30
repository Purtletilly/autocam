# Safety contract

Goal: STEP file in, ShopBot (OpenSBP) toolpaths out, and the output is **verified safe by means independent
of the code that made it**. "Safe" is never assumed: it is checked, and anything unproven is refused
(fail closed). A physical air-cut stays the last gate; this document defines everything software can prove.

## Definitions
- Units: inches. Z0 = top of stock. Stock thickness = part thickness. Cutting Z is negative.
- Tool: flat end mill, diameter D (0.125 / 0.1875 / 0.25), radius r.
- "Program" = `Program` from `src/cam/toolpath.ts`. "Posted file" = text from `postOpenSBP`.
- Tolerances (change only with a reason, in one place): gouge 0.005", uncut 0.005", arc radius mismatch 0.002",
  rounding slivers below 0.006" wide are not errors, XY/Z comparison grid 0.01" (0.02" on a full sheet).

## Invariants (S1-S14). Each must be enforced by code AND demonstrated by a test that fails when it is broken.
S1  No gouge: after simulating the posted file, no point of any finished part surface is cut deeper than the
    STEP target (a neighbour part counts: cutting into another part is a gouge).
S2  Complete: everything the STEP says must be removed (through holes, pockets to their floor, shoulders, the
    kerf around every outline) is removed, except unavoidable round-tool corner remnants and slivers.
S3  Separation: every part outline is cut through along its whole length.
S4  Travel: no XY move at or below Z0 + 0.02" that is not a programmed cutting move; rapids (J2/J3/JZ) never
    move XY while below the clearance plane, and never move down into stock.
S5  Depth: nothing goes below -(thickness + overcut) - 0.0001". No move ever goes below the sheet bottom
    by more than the overcut (spoilboard protection).
S6  Plunges are vertical, at the plunge feed; XY cutting moves are at the cutting feed; every feed > 0 and <= limit.
S7  Work area: every XY point including the tool radius lies inside the work area when one is given.
S8  Arcs: centre offset consistent (|r_start - r_end| < 0.002"), each CG <= 180 degrees, direction matches
    the chosen climb/conventional setting.
S9  Spindle: tool number, `TR`, `C6` and the dwell come before the first cutting move; `C7` at the end.
S10 Structure: starts with `SA`, `CN, 90`, unit check; ends with `END`/`UNIT_ERROR` block; ASCII; only known commands.
S11 Deterministic: same input and settings give a byte-identical file.
S12 Round trip: the verifier parses the POSTED TEXT back into motion. It never trusts the in-memory Program.
S13 Fail closed: STEP geometry we cannot represent exactly, a parse error, or any verifier error means NO export.
    Warnings are shown; errors block Save and Copy.
S14 Invariance: translating, mirroring or rotating the input by 90 degrees gives congruent output
    (same cut length and the same verifier result).

## Rules for everyone working in this repo
- Read README.md and the files you touch. TypeScript strict; vitest; run `npx tsc --noEmit` and `npx vitest run`
  before you finish. Do not leave failing tests unless they are deliberate `it.fails` reproductions you report.
- Stay inside the files your brief gives you. Do not change exported signatures other code uses without saying so.
- No randomness without a fixed seed. No new runtime dependencies without a strong reason (the app ships as one page).
- Commit your work on your branch with a clear message. Report: what you did, test counts, branch name, and anything
  you could not finish or that surprised you. Be honest about gaps; do not paper over a failing check.
