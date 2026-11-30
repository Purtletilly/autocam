// Flat end mill height-field simulation of posted motion.
//
// The stock is a grid of cells; each holds the current top Z (Z0 = top of the stock). A move lowers every cell
// whose CENTRE the tool disc passes over to the tool tip height. For every cell the simulator also records which
// cutting move last lowered it and how high the cell was just before (the "cut-time record"); rapids that
// lower material break the record (id -1). The record lets the checker judge climb/conventional against the
// stock present WHEN a move is cut, and lets the 3D view replay stock removal.
//
// This module is public: `simulate` / `StockSim` are meant to be reused by the 3D view.

export interface GridSpec {
  /** Machine X / Y of the grid's lower-left corner (not a cell centre). */
  x0: number
  y0: number
  /** Cell size in inches. Cell (i, j) has its centre at (x0 + (i + 0.5) cell, y0 + (j + 0.5) cell). */
  cell: number
  cols: number
  rows: number
}

/** Grid covering a box plus a margin, with a cell size chosen for the area (0.01 in when it is small). */
export function gridFor(box: { minx: number; miny: number; maxx: number; maxy: number }, margin: number, cell?: number): GridSpec {
  const w = box.maxx - box.minx + 2 * margin
  const h = box.maxy - box.miny + 2 * margin
  let c = cell ?? 0.01
  if (cell === undefined) {
    if ((w * h) / (c * c) > 1.6e6) c = 0.02
    while ((w * h) / (c * c) > 4e6 && c < 0.05) c = Math.min(0.05, c + 0.005)
  }
  const cols = Math.max(1, Math.ceil(w / c))
  const rows = Math.max(1, Math.ceil(h / c))
  return { x0: box.minx - margin, y0: box.miny - margin, cell: c, cols, rows }
}

/** A move for the simulator. Arcs: centre, start/end radius (a spiral when they differ), start angle, signed sweep. */
export interface SimMove {
  x0: number; y0: number; z0: number
  x1: number; y1: number; z1: number
  arc?: { cx: number; cy: number; r0: number; r1: number; a0: number; sweep: number }
  /** Rapids break the cut-time record. */
  rapid: boolean
}

/** Cut-time record value for cells lowered by a rapid (a crash). */
export const RAPID_ID = -1
/** Cut-time record value for cells never lowered. */
export const UNCUT_ID = -2

export class StockSim {
  readonly height: Float32Array
  /** Id of the move that last lowered each cell (RAPID_ID / UNCUT_ID otherwise). */
  readonly cutBy: Int32Array
  /** Height of each cell just before that move lowered it. */
  readonly before: Float32Array
  /** Cells lowered by the most recent apply() call: lowered[0 .. loweredCount-1]. */
  lowered = new Int32Array(4096)
  loweredCount = 0
  /** Largest amount of material any single cell lost in the most recent apply() call. */
  deepest = 0

  /**
   * @param record false: heights only (no cut-time record, no lowered list) - a cheaper second simulation.
   */
  constructor(readonly grid: GridSpec, readonly radius: number, top = 0, readonly record = true, readonly chordTol = Math.min(0.0005, grid.cell / 20)) {
    const n = grid.cols * grid.rows
    this.height = new Float32Array(n).fill(top)
    this.cutBy = new Int32Array(record ? n : 0).fill(UNCUT_ID)
    this.before = new Float32Array(record ? n : 0).fill(top)
  }

  /** Centre of a cell index. */
  centre(c: number): [number, number] {
    const g = this.grid
    const i = c % g.cols, j = (c - i) / g.cols
    return [g.x0 + (i + 0.5) * g.cell, g.y0 + (j + 0.5) * g.cell]
  }

  private curId = 0
  private curRapid = false

  private lower(c: number, z: number) {
    const h = this.height[c]
    if (h <= z + 1e-6) return
    if (!this.record) { this.height[c] = z; if (h - z > this.deepest) this.deepest = h - z; return }
    const id = this.curRapid ? RAPID_ID : this.curId
    if (this.cutBy[c] !== id || this.curRapid) {
      this.before[c] = h
      if (this.loweredCount === this.lowered.length) {
        const nb = new Int32Array(this.lowered.length * 2)
        nb.set(this.lowered)
        this.lowered = nb
      }
      this.lowered[this.loweredCount++] = c
    }
    this.cutBy[c] = id
    if (this.before[c] - z > this.deepest) this.deepest = this.before[c] - z
    this.height[c] = z
  }

  /** Lower every cell within `radius` of the segment a-b to z. */
  private capsule(ax: number, ay: number, bx: number, by: number, z: number) {
    const g = this.grid, r = this.radius, cs = g.cell
    const dx = bx - ax, dy = by - ay
    const L = Math.hypot(dx, dy)
    const ylo = Math.min(ay, by) - r, yhi = Math.max(ay, by) + r
    const j0 = Math.max(0, Math.ceil((ylo - g.y0) / cs - 0.5))
    const j1 = Math.min(g.rows - 1, Math.floor((yhi - g.y0) / cs - 0.5))
    const ux = L > 1e-12 ? dx / L : 0, uy = L > 1e-12 ? dy / L : 0
    for (let j = j0; j <= j1; j++) {
      const y = g.y0 + (j + 0.5) * cs
      let lo = Infinity, hi = -Infinity
      // end discs
      let q = r * r - (y - ay) * (y - ay)
      if (q >= 0) { const w = Math.sqrt(q); lo = ax - w; hi = ax + w }
      q = r * r - (y - by) * (y - by)
      if (q >= 0) { const w = Math.sqrt(q); if (bx - w < lo) lo = bx - w; if (bx + w > hi) hi = bx + w }
      if (L > 1e-12) {
        // rectangle: 0 <= (p-a).u <= L and |(p-a) x u| <= r, both linear in x along the row
        let xl = -Infinity, xh = Infinity
        const ok = (k: number, c0: number, min: number, max: number) => {
          // min <= k x + c0 <= max
          if (Math.abs(k) < 1e-15) return c0 >= min && c0 <= max
          let t0 = (min - c0) / k, t1 = (max - c0) / k
          if (t0 > t1) { const t = t0; t0 = t1; t1 = t }
          if (t0 > xl) xl = t0
          if (t1 < xh) xh = t1
          return true
        }
        // projection t = (x-ax) ux + (y-ay) uy ; perp s = (x-ax) uy - (y-ay) ux
        const okA = ok(ux, -ax * ux + (y - ay) * uy, 0, L)
        const okB = ok(uy, -ax * uy - (y - ay) * ux, -r, r)
        if (okA && okB && xl <= xh) { lo = Math.min(lo, xl); hi = Math.max(hi, xh) }
      }
      if (lo > hi) continue
      const i0 = Math.max(0, Math.ceil((lo - g.x0) / cs - 0.5))
      const i1 = Math.min(g.cols - 1, Math.floor((hi - g.x0) / cs - 0.5))
      const row = j * g.cols
      for (let i = i0; i <= i1; i++) this.lower(row + i, z)
    }
  }

  /**
   * Apply one move. `id` is stored in the cut-time record of every cell it lowers (ignored for rapids).
   * Returns the number of cells lowered (listed in `lowered`).
   */
  apply(m: SimMove, id: number): number {
    this.loweredCount = 0
    this.deepest = 0
    this.curId = id
    this.curRapid = m.rapid
    if (m.arc) {
      const { cx, cy, r0, r1, a0, sweep } = m.arc
      const rm = Math.max(r0, r1, 1e-6)
      const step = rm > this.chordTol ? 2 * Math.acos(1 - this.chordTol / rm) : Math.PI / 4
      const n = Math.max(1, Math.ceil(Math.abs(sweep) / step))
      let px = m.x0, py = m.y0
      for (let k = 1; k <= n; k++) {
        const f = k / n
        const t = a0 + sweep * f
        const rr = r0 + (r1 - r0) * f
        const qx = k === n ? m.x1 : cx + rr * Math.cos(t)
        const qy = k === n ? m.y1 : cy + rr * Math.sin(t)
        this.capsule(px, py, qx, qy, m.z0)
        px = qx; py = qy
      }
      return this.loweredCount
    }
    const dxy = Math.hypot(m.x1 - m.x0, m.y1 - m.y0)
    if (m.z0 === m.z1 || dxy < 1e-12) {
      this.capsule(m.x0, m.y0, m.x1, m.y1, Math.min(m.z0, m.z1))
      return this.loweredCount
    }
    // Moving in XY and Z together: pieces at the lower end's height (never under-estimates removal).
    const n = Math.max(1, Math.ceil(dxy / (this.grid.cell / 2)))
    for (let k = 0; k < n; k++) {
      const f0 = k / n, f1 = (k + 1) / n
      this.capsule(
        m.x0 + (m.x1 - m.x0) * f0, m.y0 + (m.y1 - m.y0) * f0,
        m.x0 + (m.x1 - m.x0) * f1, m.y0 + (m.y1 - m.y0) * f1,
        Math.min(m.z0 + (m.z1 - m.z0) * f0, m.z0 + (m.z1 - m.z0) * f1),
      )
    }
    return this.loweredCount
  }
}

/**
 * Simulate moves[0 .. upTo-1] on a fresh stock. The record of each cell holds the index of the move that last
 * lowered it. For playback, keep the StockSim and call apply() move by move instead.
 */
export function simulate(moves: SimMove[], grid: GridSpec, toolRadius: number, upTo = moves.length): StockSim {
  const sim = new StockSim(grid, toolRadius)
  for (let k = 0; k < Math.min(upTo, moves.length); k++) sim.apply(moves[k], k)
  return sim
}
