// Checks S1-S10 on posted motion, the simulated stock and the independent target.
// Tolerances live here, in one place (docs/SAFETY.md).

import { Move, Program } from './sbpParse'
import { RAPID_ID, StockSim } from './heightmap'
import { CLS_PART, CLS_WASTE, Corner, Target } from './target'
import { fmt, Issues } from './types'
import { arcBox, Box, emptyBox, growBox } from './vgeom'

export const TOL = {
  /** S1: finished surfaces may be cut this much too deep / too far in. */
  gouge: 0.005,
  /** S2/S3: material left above the target. */
  uncut: 0.005,
  /** Rounding slivers narrower than this along a wall are not errors. */
  sliver: 0.006,
  /** S5: depth below -(thickness + overcut). */
  depth: 0.0001,
  /** Height comparisons of the motion itself (posted with 4 decimals). */
  z: 0.0001,
  /** S8: material above the cutting depth that counts as "material" at cut time. */
  material: 0.001,
  /** S8: cells per side needed to decide. */
  sideCells: 3,
  /** S7: placement of the outline cuts vs the STEP bounding box. */
  datum: 0.0005,
  /** S6: posted feed vs requested feed, in/min (posted in in/s with 4 decimals). */
  feed: 0.01,
  /** S4: rapids that remove more than this are crashes. */
  crash: 0.0005,
}

export interface CheckContext {
  r: number
  thickness: number
  overcut: number
  clearZ: number
  climb: boolean
  corner: Corner
  feeds?: { xy: number; plunge: number }
  workArea?: { x: number; y: number }
  toolNumber?: number
}

const name = (p: Program, m: Move) => p.sections[m.section]?.name ?? ''
const at = (p: Program, m: Move) => `line ${m.line}${name(p, m) ? ` (${name(p, m)})` : ''}`

/** Exact XY box of a move's tool-centre path. */
export function moveBox(m: Move, b: Box = emptyBox()): Box {
  growBox(b, m.x0, m.y0)
  growBox(b, m.x1, m.y1)
  if (m.arc) arcBox(b, m.arc.cx, m.arc.cy, Math.max(m.arc.r0, m.arc.r1), m.arc.a0, m.arc.sweep)
  return b
}

export const moveLength = (m: Move) =>
  m.arc ? Math.abs(m.arc.sweep) * (m.arc.r0 + m.arc.r1) / 2 : Math.hypot(m.x1 - m.x0, m.y1 - m.y0)

/** S4, S5, S6, S7 (work area), S9 (tool number): everything visible in the motion alone. */
export function motionChecks(p: Program, ctx: CheckContext, issues: Issues) {
  const floor = -(ctx.thickness + ctx.overcut) - TOL.depth
  const box = emptyBox()
  const feedsSeen = new Set<string>()
  for (const m of p.moves) {
    const zmin = Math.min(m.z0, m.z1)
    if (zmin < floor)
      issues.error('S5', `Line ${m.line}: Z ${fmt(zmin)} is below the sheet bottom plus overcut (${fmt(-(ctx.thickness + ctx.overcut))}).`, { line: m.line, x: m.x1, y: m.y1 }, 'S5|deep', 3)
    const xy = m.x1 !== m.x0 || m.y1 !== m.y0 || !!m.arc
    if (m.rapid) {
      growBox(box, m.x0, m.y0); growBox(box, m.x1, m.y1)
      if (xy && zmin < ctx.clearZ - TOL.z) {
        const low = zmin <= 0.02 + TOL.z
        issues.error('S4', `Line ${m.line}: rapid XY move at Z ${fmt(zmin)}, ${low ? 'at or below Z0 + 0.02 (a rapid through or just above the stock)' : `below the clearance plane Z ${fmt(ctx.clearZ)}`}${name(p, m) ? ` (${name(p, m)})` : ''}.`,
          { line: m.line, x: m.x1, y: m.y1 }, low ? 'S4|rapidlow' : 'S4|hop', 3)
      }
      continue
    }
    const b = moveBox(m)
    growBox(box, b.minx - ctx.r, b.miny - ctx.r); growBox(box, b.maxx + ctx.r, b.maxy + ctx.r)
    const dz = m.z1 - m.z0
    if (xy && Math.abs(dz) > 1e-9)
      issues.error('S6', `Line ${m.line}: cutting move changes X/Y and Z together (plunges must be vertical).`, { line: m.line }, 'S6|ramp', 3)
    if (ctx.feeds) {
      const want = xy ? ctx.feeds.xy : ctx.feeds.plunge
      const got = (xy ? m.msXY : m.msZ) * 60
      const k = `${xy}|${got}`
      if (!feedsSeen.has(k) && Number.isFinite(got) && Math.abs(got - want) > TOL.feed) {
        feedsSeen.add(k)
        issues.error('S6', `Line ${m.line}: ${xy ? 'cutting' : 'plunge'} feed is ${got.toFixed(2)} in/min; ${want} in/min was chosen.`, { line: m.line }, `S6|feed|${k}`, 1)
      }
    }
  }
  const last = p.moves[p.moves.length - 1]
  if (last && last.z1 < ctx.clearZ - TOL.z)
    issues.error('S4', `The program ends with the tool at Z ${fmt(last.z1)} (line ${last.line}), below the clearance plane Z ${fmt(ctx.clearZ)}: the final retract is missing.`, { line: last.line })
  if (!p.moves.length) issues.error('S10', 'The file contains no motion.')

  // S7 work area: every point, including the tool radius on cutting moves.
  const wa = ctx.workArea
  if (wa && (wa.x > 0 || wa.y > 0) && box.minx <= box.maxx) {
    const w = box.maxx - box.minx, h = box.maxy - box.miny
    if (wa.x > 0 && w > wa.x + 1e-6) issues.error('S7', `The tool travels ${w.toFixed(3)} in in X (tool radius included); the work area is ${wa.x} in.`)
    if (wa.y > 0 && h > wa.y + 1e-6) issues.error('S7', `The tool travels ${h.toFixed(3)} in in Y (tool radius included); the work area is ${wa.y} in.`)
    const pastX = ctx.corner.endsWith('l') ? -box.minx : box.maxx
    const pastY = ctx.corner.startsWith('b') ? -box.miny : box.maxy
    const past = Math.max(pastX, pastY)
    if (past > 1e-4) issues.warn('S7', `The tool runs ${past.toFixed(3)} in past the datum corner; leave room beyond X0 Y0.`)
  }

  // S9 tool number.
  if (ctx.toolNumber !== undefined && p.vars.Tool !== undefined && +p.vars.Tool !== ctx.toolNumber)
    issues.error('S9', `The file selects tool ${p.vars.Tool}; tool ${ctx.toolNumber} was chosen.`)
  if (p.firstFeedLine !== undefined && p.vars.Tool === undefined)
    issues.error('S9', 'No tool number (&Tool) before the first cut.')
}

/**
 * S8 at cut time. Judges each arc and each straight run of at least 4 cells from the cut-time record of the
 * cells the move itself lowered: material on one side only decides climb (material right of travel, for a
 * clockwise spindle) or conventional; material on both sides (a slot) falls back to the FINISHED walls beside
 * the path. Air, slots between faces that are removed later, and anything within two tool radii of the
 * plunge that started the run are not judged.
 */
export class DirectionJudge {
  private plunge: { x: number; y: number } | null = null
  private run: Move[] = []
  private cells = new Int32Array(1 << 14)
  private cellMove = new Int32Array(1 << 14)
  private nCells = 0
  judged = 0
  wrong = 0
  /** Diagnostics: called for every chunk with its evidence. */
  trace?: (c: { line: number; len: number; matL: number; matR: number; wallL: number; wallR: number; side: number }) => void

  constructor(private p: Program, private sim: StockSim, private target: Target, private ctx: CheckContext, private issues: Issues) {}

  /** Call after sim.apply(m, id). */
  step(m: Move) {
    const xy = m.x1 !== m.x0 || m.y1 !== m.y0 || !!m.arc
    if (m.rapid || !xy || m.z1 !== m.z0) {
      this.flush()
      if (!m.rapid && !xy && m.z1 < m.z0) this.plunge = { x: m.x1, y: m.y1 }
      if (xy) this.plunge = null
      return
    }
    if (this.run.length && this.run[0].z0 !== m.z0) this.flush()
    this.run.push(m)
    const s = this.sim
    for (let k = 0; k < s.loweredCount; k++) {
      const c = s.lowered[k]
      if (s.before[c] - m.z0 <= TOL.material) continue
      if (this.nCells === this.cells.length) {
        const a = new Int32Array(this.cells.length * 2); a.set(this.cells); this.cells = a
        const b = new Int32Array(this.cellMove.length * 2); b.set(this.cellMove); this.cellMove = b
      }
      this.cells[this.nCells] = c
      this.cellMove[this.nCells++] = this.run.length - 1
    }
  }

  /** Judge the run collected so far (call at the end of the program too). */
  flush() {
    const run = this.run
    if (!run.length) return
    const { sim, ctx } = this
    const cs = sim.grid.cell, r = ctx.r
    // chunks: each arc and each line of >= 4 cells on its own, shorter lines grouped until they reach 4 cells
    const chunkOf = new Int32Array(run.length)
    const chunks: { len: number; matL: number; matR: number; wallL: number; wallR: number; first: Move }[] = []
    let open = -1
    run.forEach((m, k) => {
      const len = moveLength(m)
      if (m.arc || len >= 4 * cs) {
        chunks.push({ len, matL: 0, matR: 0, wallL: 0, wallR: 0, first: m }); open = -1
      } else {
        if (open < 0) { chunks.push({ len: 0, matL: 0, matR: 0, wallL: 0, wallR: 0, first: m }); open = chunks.length - 1 }
        chunks[open].len += len
        if (chunks[open].len >= 4 * cs) open = -1
      }
      chunkOf[k] = chunks.length - 1
    })
    const cum = new Float64Array(run.length + 1)
    run.forEach((m, k) => { cum[k + 1] = cum[k] + moveLength(m) })
    const pl = this.plunge
    const lo = 0.4 * r, hi = r + 0.75 * cs
    // start and end directions of every move
    const tan = new Float64Array(4 * run.length)
    run.forEach((m, k) => {
      const a = tangent(m, 0), b = tangent(m, 1)
      tan[4 * k] = a[0]; tan[4 * k + 1] = a[1]; tan[4 * k + 2] = b[0]; tan[4 * k + 3] = b[1]
    })
    // 1. material removed by the run, attributed to the nearest point of the path
    for (let q = 0; q < this.nCells; q++) {
      const c = this.cells[q], k0 = this.cellMove[q]
      const g0 = sim.grid, ci = c % g0.cols
      const x = g0.x0 + (ci + 0.5) * g0.cell, y = g0.y0 + ((c - ci) / g0.cols + 0.5) * g0.cell
      if (pl && Math.hypot(x - pl.x, y - pl.y) < 2 * r) continue
      // the nearest point of the whole run is at most as far as the nearest point of the move that cut the cell
      nearest(run[k0], x, y)
      if (NR.d < lo) continue
      let a = k0, b = k0
      while (a > 0 && cum[k0] - cum[a] < 2 * r) a--
      while (b < run.length - 1 && cum[b + 1] - cum[k0 + 1] < 2 * r) b++
      let best = Infinity, side = 0, bj = k0
      for (let j = a; j <= b; j++) {
        nearest(run[j], x, y)
        if (NR.d >= best) continue
        best = NR.d; bj = j
        if (best < lo) break
        if (NR.at === 0 && j === 0 || NR.at === 1 && j === run.length - 1) { side = 0; continue } // beyond the run's ends
        if (NR.at < 0) { side = NR.side; continue }
        // nearest point is a vertex between two moves: judge against the mean direction there
        const atStart = NR.at === 0
        const j1 = atStart ? j - 1 : j, j2 = j1 + 1
        const vx = run[j2].x0, vy = run[j2].y0
        const tx = tan[4 * j1 + 2] + tan[4 * j2], ty = tan[4 * j1 + 3] + tan[4 * j2 + 1]
        const sv = tx * (y - vy) - ty * (x - vx)
        side = Math.hypot(tx, ty) < 1e-6 ? 0 : sv > 0 ? 1 : -1
      }
      if (!side || best < lo || best > hi) continue
      const ch = chunks[chunkOf[bj]]
      if (side > 0) ch.matL++; else ch.matR++
    }
    // 2. finished walls beside the path (used only for slots)
    const g = this.target.grid, target = this.target
    const off = r + 1.5 * cs
    run.forEach((m, k) => {
      const len = moveLength(m)
      const n = Math.max(1, Math.round(len / cs))
      const ch = chunks[chunkOf[k]]
      for (let i = 0; i < n; i++) {
        const f = (i + 0.5) / n
        let x: number, y: number, tx: number, ty: number
        if (m.arc) {
          const a = m.arc, t = a.a0 + a.sweep * f, rr = a.r0 + (a.r1 - a.r0) * f, sg = a.sweep >= 0 ? 1 : -1
          const ct = Math.cos(t), st = Math.sin(t)
          x = a.cx + rr * ct; y = a.cy + rr * st; tx = -st * sg; ty = ct * sg
        } else {
          x = m.x0 + (m.x1 - m.x0) * f; y = m.y0 + (m.y1 - m.y0) * f; tx = tan[4 * k]; ty = tan[4 * k + 1]
        }
        for (const sgn of [1, -1]) {
          const qx = x - ty * off * sgn, qy = y + tx * off * sgn
          if (pl && Math.hypot(qx - pl.x, qy - pl.y) < 2 * r) continue
          const ii = Math.floor((qx - g.x0) / g.cell), jj = Math.floor((qy - g.y0) / g.cell)
          if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue
          const cell = jj * g.cols + ii
          if (target.cls[cell] === CLS_PART && target.height[cell] > m.z0 + TOL.material) {
            if (sgn > 0) ch.wallL++; else ch.wallR++
          }
        }
      }
    })
    // 3. decide
    const M = TOL.sideCells
    for (const c of chunks) {
      if (c.len < 4 * cs) continue
      let side = 0
      // Material on one side only decides; on both sides (>= 3 cells each) it is a slot. A side with only a few
      // cells compared with what the band beside the path holds (the overlap where a lap closes on itself) is
      // grazing, not a cut on that side.
      const capacity = (c.len / cs) * ((hi - lo) / cs)
      const need = Math.max(M, 0.25 * capacity)
      if (c.matL >= need && c.matR < M) side = 1
      else if (c.matR >= need && c.matL < M) side = -1
      else if (c.matL >= M && c.matR >= M) {
        if (c.wallL >= M && c.wallR < M) side = 1
        else if (c.wallR >= M && c.wallL < M) side = -1
      }
      this.trace?.({ line: c.first.line, len: c.len, matL: c.matL, matR: c.matR, wallL: c.wallL, wallR: c.wallR, side })
      if (!side) continue
      this.judged++
      const climb = side === -1
      if (climb === ctx.climb) continue
      this.wrong++
      const m = c.first
      const sec = this.p.sections[m.section]?.name ?? ''
      this.issues.error('S8',
        `Line ${m.line}${sec ? ` (${sec})` : ''}: cut ${climb ? 'climb' : 'conventional'} (material on the ${side === 1 ? 'left' : 'right'} of travel when it is cut) but ${ctx.climb ? 'climb' : 'conventional'} was chosen.`,
        { line: m.line, x: m.x0, y: m.y0 }, `S8|dir|${m.section}`, 1)
    }
    this.run = []
    this.nCells = 0
  }
}

/** Unit travel direction at fraction f of a move. */
function tangent(m: Move, f: number): [number, number] {
  if (m.arc) {
    const t = m.arc.a0 + m.arc.sweep * f, sg = m.arc.sweep >= 0 ? 1 : -1
    return [-Math.sin(t) * sg, Math.cos(t) * sg]
  }
  const l = Math.hypot(m.x1 - m.x0, m.y1 - m.y0) || 1
  return [(m.x1 - m.x0) / l, (m.y1 - m.y0) / l]
}

/** Result of nearest(): distance, side (+1 left of travel, -1 right), nearest point at the start (0), end (1) or inside (-1). */
const NR = { d: 0, side: 0, at: -1 }

/** Nearest point of a move's path to (x, y), written into NR (no allocation: this runs per removed cell). */
function nearest(m: Move, x: number, y: number): void {
  if (m.arc) {
    const a = m.arc
    let rel = Math.atan2(y - a.cy, x - a.cx) - a.a0
    const sw = Math.abs(a.sweep), sg = a.sweep >= 0 ? 1 : -1
    rel = (((rel * sg) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
    if (rel <= sw) {
      const f = rel / sw, R = a.r0 + (a.r1 - a.r0) * f
      const rho = Math.hypot(x - a.cx, y - a.cy)
      NR.d = Math.abs(rho - R); NR.side = (rho < R) === (sg > 0) ? 1 : -1; NR.at = -1
      return
    }
    const d0 = Math.hypot(x - m.x0, y - m.y0), d1 = Math.hypot(x - m.x1, y - m.y1)
    NR.side = 0
    if (d0 < d1) { NR.d = d0; NR.at = 0 } else { NR.d = d1; NR.at = 1 }
    return
  }
  const dx = m.x1 - m.x0, dy = m.y1 - m.y0
  const l2 = dx * dx + dy * dy
  const t = l2 > 0 ? ((x - m.x0) * dx + (y - m.y0) * dy) / l2 : 0
  NR.side = 0
  if (t <= 0) { NR.d = Math.hypot(x - m.x0, y - m.y0); NR.at = 0; return }
  if (t >= 1) { NR.d = Math.hypot(x - m.x1, y - m.y1); NR.at = 1; return }
  const sv = (dx * (y - m.y0) - dy * (x - m.x0)) / Math.sqrt(l2)
  NR.d = Math.abs(sv); NR.side = sv > 0 ? 1 : -1; NR.at = -1
}

/** After the simulation: S1 gouge, S2 completeness, S3 separation, S7 placement. */
export function stockChecks(p: Program, sim: StockSim, grown: StockSim, target: Target, ctx: CheckContext, issues: Issues) {
  const g = target.grid
  const { cls, height, part, edgeDist, wallDist, outlineDist, excluded } = target
  const H = sim.height
  const n = g.cols * g.rows
  const lineOf = (cell: number) => {
    const id = sim.cutBy[cell]
    if (id === RAPID_ID) return 'a rapid move'
    const m = p.moves[id]
    return m ? at(p, m) : 'an unknown move'
  }
  const pname = (k: number) => target.parts[k]?.name ?? `part ${k + 1}`
  const floorAll = -(ctx.thickness + ctx.overcut)

  // ---- S1 gouge ----
  const gouge = new Map<number, { n: number; depth: number; inside: number; cell: number }>()
  for (let c = 0; c < n; c++) {
    if (cls[c] !== CLS_PART || excluded[c]) continue
    let allowed = height[c]
    if (edgeDist[c] <= TOL.gouge) {
      // within the tolerance of an edge: the lower side of the edge is allowed too
      const i = c % g.cols, j = (c - i) / g.cols
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj
        if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue
        const q = jj * g.cols + ii
        const t = cls[q] === CLS_PART ? height[q] : floorAll
        if (t < allowed) allowed = t
      }
    }
    const d = allowed - H[c]
    if (d > TOL.gouge) {
      const e = gouge.get(part[c]) ?? { n: 0, depth: 0, inside: 0, cell: c }
      e.n++
      if (height[c] - H[c] > e.depth) { e.depth = height[c] - H[c]; e.cell = c }
      e.inside = Math.max(e.inside, edgeDist[c])
      gouge.set(part[c], e)
    }
  }
  for (const [k, e] of gouge) {
    const [x, y] = sim.centre(e.cell)
    const inside = e.inside >= target.band - 1e-6 ? `more than ${e.inside.toFixed(3)}` : `up to ${e.inside.toFixed(3)}`
    issues.error('S1', `Gouge: ${pname(k)} is cut ${e.depth.toFixed(3)} in below its finished surface, ${inside} in inside its edge, near X ${x.toFixed(3)} Y ${y.toFixed(3)} (by ${lineOf(e.cell)}; ${(e.n * g.cell * g.cell).toFixed(4)} sq in).`,
      { x, y }, `S1|${k}`)
  }

  // ---- slugs: material cut free that holds no finished surface falls out (the inside of a through hole) ----
  const stack: number[] = []
  const slug = new Uint8Array(n) // 1 = visited, 2 = falls free
  const through = (c: number) => H[c] <= -ctx.thickness + TOL.uncut
  const comp: number[] = []
  for (let c0 = 0; c0 < n; c0++) {
    if (slug[c0] || through(c0)) continue
    slug[c0] = 1
    stack.push(c0)
    comp.length = 0
    let finished = false, border = false
    while (stack.length) {
      const c = stack.pop()!
      comp.push(c)
      if (cls[c] === CLS_PART) finished = true
      const i = c % g.cols, j = (c - i) / g.cols
      if (i === 0 || j === 0 || i === g.cols - 1 || j === g.rows - 1) border = true
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj
        if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue
        const q = jj * g.cols + ii
        if (!slug[q] && !through(q)) { slug[q] = 1; stack.push(q) }
      }
    }
    if (!finished && !border) for (const c of comp) slug[c] = 2
  }

  // ---- S2 completeness ----
  const uncut = new Uint8Array(n)
  for (let c = 0; c < n; c++) {
    if (cls[c] === CLS_WASTE || excluded[c] || slug[c] === 2) continue
    // material left above the target, not a rounding sliver along a wall, and not a sliver the tool misses by
    // less than half the sliver width (the grown-tool simulation removes it)
    if (H[c] - height[c] > TOL.uncut && wallDist[c] >= TOL.sliver && grown.height[c] - height[c] > TOL.uncut) uncut[c] = 1
  }
  let remnants = 0
  const s2count = new Map<number, number>()
  for (let c0 = 0; c0 < n; c0++) {
    if (uncut[c0] !== 1) continue
    uncut[c0] = 2
    stack.push(c0)
    let cnt = 0, thick = 0, worst = c0, minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity, left = 0
    while (stack.length) {
      const c = stack.pop()!
      cnt++
      if (wallDist[c] > thick) { thick = wallDist[c]; worst = c }
      if (H[c] - height[c] > left) left = H[c] - height[c]
      const i = c % g.cols, j = (c - i) / g.cols
      minx = Math.min(minx, i); maxx = Math.max(maxx, i); miny = Math.min(miny, j); maxy = Math.max(maxy, j)
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj
        if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue
        const q = jj * g.cols + ii
        if (uncut[q] === 1) { uncut[q] = 2; stack.push(q) }
      }
    }
    const extent = (Math.max(maxx - minx, maxy - miny) + 1) * g.cell
    if (thick <= 0.35 * ctx.r + 0.5 * g.cell && extent <= 4 * ctx.r + g.cell) { remnants++; continue }
    const k = part[worst]
    const [x, y] = sim.centre(worst)
    const nk = (s2count.get(k) ?? 0) + 1
    s2count.set(k, nk)
    issues.error('S2', `Uncut: ${pname(k)} keeps ${(cnt * g.cell * g.cell).toFixed(4)} sq in of material up to ${left.toFixed(3)} in high that the STEP removes, near X ${x.toFixed(3)} Y ${y.toFixed(3)}${thick >= target.band - 1e-6 ? '' : ` (${thick.toFixed(3)} in from the nearest wall)`}.`,
      { x, y }, `S2|${k}`, 2)
  }
  if (remnants) issues.warn('S2', `${remnants} inside corner remnant${remnants > 1 ? 's' : ''} left by the round tool (allowed).`)

  // ---- S3 separation ----
  // Waste next to each outline that is not cut through, grouped into connected pieces. A piece that reaches the
  // ring 1.5-2.5 cells out from the part edge (by true distance, capped 0.01 in inside the kerf) means the outline
  // is not cut through there, unless it is a small round-tool remnant in a concave corner of the outline.
  const ringLo = 1.5 * g.cell, ringHi = Math.min(2.5 * g.cell, 2 * ctx.r - 0.01)
  const near = (c: number) => cls[c] === CLS_WASTE && part[c] >= 0 && outlineDist[c] < target.band - 1e-6 &&
    !target.parts[part[c]]?.outlineExcluded && H[c] > -ctx.thickness + TOL.uncut
  const seen = new Uint8Array(n)
  const sep = new Map<number, { bad: number; cell: number }>()
  let outRemnants = 0
  const ringAll = new Map<number, number>()
  for (let c = 0; c < n; c++) {
    if (cls[c] === CLS_WASTE && part[c] >= 0 && outlineDist[c] >= ringLo && outlineDist[c] <= ringHi)
      ringAll.set(part[c], (ringAll.get(part[c]) ?? 0) + 1)
  }
  for (let c0 = 0; c0 < n; c0++) {
    if (seen[c0] || !near(c0)) continue
    seen[c0] = 1
    stack.push(c0)
    let ring = 0, thick = 0, first = -1, minx = Infinity, maxx = -Infinity, miny = Infinity, maxy = -Infinity
    while (stack.length) {
      const c = stack.pop()!
      const d = outlineDist[c]
      if (d >= ringLo && d <= ringHi) { ring++; if (first < 0) first = c }
      if (d > thick) thick = d
      const i = c % g.cols, j = (c - i) / g.cols
      minx = Math.min(minx, i); maxx = Math.max(maxx, i); miny = Math.min(miny, j); maxy = Math.max(maxy, j)
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ii = i + di, jj = j + dj
        if (ii < 0 || jj < 0 || ii >= g.cols || jj >= g.rows) continue
        const q = jj * g.cols + ii
        if (!seen[q] && near(q)) { seen[q] = 1; stack.push(q) }
      }
    }
    if (!ring) continue
    const extent = (Math.max(maxx - minx, maxy - miny) + 1) * g.cell
    if (thick <= 0.35 * ctx.r + 0.5 * g.cell && extent <= 4 * ctx.r + g.cell) { outRemnants++; continue }
    const k = part[first]
    const e = sep.get(k) ?? { bad: 0, cell: first }
    e.bad += ring
    sep.set(k, e)
  }
  for (const [k, e] of sep) {
    const [x, y] = sim.centre(e.cell)
    const all = ringAll.get(k) ?? e.bad
    issues.error('S3', `Not cut free: the outline of ${pname(k)} is not cut through along ${Math.max(1, Math.round((100 * e.bad) / all))}% of its length (first near X ${x.toFixed(3)} Y ${y.toFixed(3)}).`, { x, y }, `S3|${k}`)
  }
  if (outRemnants) issues.warn('S3', `${outRemnants} concave outline corner${outRemnants > 1 ? 's keep' : ' keeps'} a small round-tool remnant (allowed).`)

  // ---- S7 placement: through cuts must sit exactly one tool radius outside the STEP bounding box ----
  if (!target.parts.some((q) => q.outlineExcluded)) {
    const b = emptyBox()
    for (const m of p.moves) if (!m.rapid && Math.max(m.z0, m.z1) <= -ctx.thickness + TOL.z) moveBox(m, b)
    if (b.minx <= b.maxx) {
      const t = target.box, r = ctx.r
      const off = [b.minx + r - t.minx, b.miny + r - t.miny, b.maxx - r - t.maxx, b.maxy - r - t.maxy]
      const worst = off.reduce((a, v) => (Math.abs(v) > Math.abs(a) ? v : a), 0)
      if (Math.abs(worst) > TOL.datum)
        issues.error('S7', `Placement: the through cuts are ${Math.abs(worst).toFixed(4)} in off the STEP outline (cut file X ${(b.minx + r).toFixed(4)}..${(b.maxx - r).toFixed(4)}, Y ${(b.miny + r).toFixed(4)}..${(b.maxy - r).toFixed(4)}; the STEP says X ${t.minx.toFixed(4)}..${t.maxx.toFixed(4)}, Y ${t.miny.toFixed(4)}..${t.maxy.toFixed(4)}), so X0 Y0 is not the corner of the parts.`)
    }
  }
}
