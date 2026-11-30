# Owner decisions (2026-11-25)

Work plan
- Order: finish the safety fixes first, then the three.js 3D view, then auto-nesting.
- Budget: about 1M tokens, then stop and report. Republish the web app after each tested milestone.
- Code: no GitHub repo yet (owner will create one later). Zip the project at milestones.

Machining policy (enforced by the generator AND the verifier)
- Neighbour clearance: if any part's cuts would touch another part, BLOCK THE WHOLE FILE with a clear error that
  names the parts, the gap found, the minimum gap the chosen bit needs, and the largest bit that would work.
  (The current 0.1 in sample nest is therefore blocked with every bit; nesting will space parts automatically.)
- Round holes are contour cuts, EXCEPT blind (not through) round holes wide enough to leave a pillar
  (hole radius - tool radius > tool radius): contour the wall, then clear the floor so no pillar is left.
- Travel: every XY move between cuts happens at the clearance height (default 0.25 in). No low hops.
- Mixed part thicknesses in one file: BLOCK the file.
- Errors block Save/Copy. The owner may override with a typed confirmation ("I accept the risk"); an overridden
  file carries a comment line at the top listing the overridden errors.
- Defaults: datum bottom-left, Z0 top of stock, overcut 0.01 in, work area blank (no check unless set).

3D view scope: part solids, toolpaths at depth (cut moves AND rapid/travel moves, distinguished), playback tool,
cut-stock preview from the verifier's simulation. Keep the 2D view with a 2D/3D toggle.

Nesting (later): several STEP files + quantity per part; custom sheet size per job; any-angle rotation;
gap between parts = bit diameter + 0.0625 in; 0.5 in margin from the sheet edge.

Added 2026-11-26 (lead's defaults; owner did not specify, fields are editable in the app)
- Thin material (walls, ribs, tabs, webs between holes, floor skins under pockets): warn below 0.06 in, block below
  0.03 in. Small parts (smaller than 1 in in either direction once cut free): warning only, never a block.
- The checker judges cut direction (climb/conventional) against the stock that is present WHEN the move is cut,
  not the finished shape.
