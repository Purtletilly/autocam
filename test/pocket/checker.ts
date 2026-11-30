// Independent pocket checker. Shares nothing with src/cam/pocket.ts: exact point-to-segment distances and a
// Lipschitz quadtree search instead of Clipper.
//
// Uncut ground = pocket minus the union of tool discs swept along every piece. It is "significant" when a disc of
// radius SLIVER (0.003 in, i.e. an opening of 0.006 in) fits inside it, outside the corner-remnant exemption
// zones: a disc of radius r / tan(theta / 2) + 0.02 about every inside corner of the pocket (theta = interior
// angle), and about the virtual corner of every inside fillet smaller than the tool radius.

import type { Loop, Seg, V } from '../../src/geom'

export const SLIVER = 0.003
const P = (x: number, y: number): V => ({ x, y })

export interface CheckPiece { pts: V[]; closed: boolean }

interface LineS { a: V; b: V }

function ptLine(p: V, a: V, b: V): number {
  const dx = b.x - a.x, dy = b.y - a.y
  const L = dx * dx + dy * dy
  const t = L < 1e-24 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L))
  return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy)
}

const TAU = Math.PI * 2
const mod = (a: number) => ((a % TAU) + TAU) % TAU

function arcSweepOf(s: Extract<Seg, { kind: 'arc' }>): number {
  if (Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) < 1e-9) return TAU
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x), a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
  return s.ccw ? mod(a1 - a0) : mod(a0 - a1)
}

export function ptSeg(p: V, s: Seg): number {
  if (s.kind === 'line') return ptLine(p, s.a, s.b)
  const sw = arcSweepOf(s)
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const ap = Math.atan2(p.y - s.c.y, p.x - s.c.x)
  const rel = s.ccw ? mod(ap - a0) : mod(a0 - ap)
  if (rel <= sw + 1e-12) return Math.abs(Math.hypot(p.x - s.c.x, p.y - s.c.y) - s.r)
  return Math.min(Math.hypot(p.x - s.a.x, p.y - s.a.y), Math.hypot(p.x - s.b.x, p.y - s.b.y))
}

/** Fine polygon of a loop (chord error <= 2e-6) for point-in-region tests. */
export function polyOf(l: Loop): V[] {
  const out: V[] = []
  for (const s of l) {
    if (s.kind === 'line') { out.push(s.a); continue }
    const sw = arcSweepOf(s)
    const n = Math.max(2, Math.ceil(sw / (2 * Math.acos(1 - Math.min(0.5, 2e-6 / s.r)))))
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    for (let k = 0; k < n; k++) {
      const t = a0 + (s.ccw ? 1 : -1) * sw * k / n
      out.push(P(s.c.x + s.r * Math.cos(t), s.c.y + s.r * Math.sin(t)))
    }
  }
  return out
}

function pip(p: V, poly: V[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j]
    if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

/** Spatial hash of line segments for nearest-distance queries. */
class SegGrid {
  cell: number
  map = new Map<string, LineS[]>()
  constructor(segs: LineS[], cell: number) {
    this.cell = cell
    this.add(segs)
  }
  add(segs: LineS[]) {
    const cell = this.cell
    for (const s of segs) {
      const x0 = Math.floor(Math.min(s.a.x, s.b.x) / cell), x1 = Math.floor(Math.max(s.a.x, s.b.x) / cell)
      const y0 = Math.floor(Math.min(s.a.y, s.b.y) / cell), y1 = Math.floor(Math.max(s.a.y, s.b.y) / cell)
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
        const k = `${x},${y}`
        let b = this.map.get(k)
        if (!b) this.map.set(k, (b = []))
        b.push(s)
      }
    }
  }
  /** Distance to the nearest segment, or `cap` if none is nearer than cap. */
  near(p: V, cap: number): number {
    const n = Math.ceil(cap / this.cell)
    const cx = Math.floor(p.x / this.cell), cy = Math.floor(p.y / this.cell)
    let best = cap
    for (let x = cx - n; x <= cx + n; x++) for (let y = cy - n; y <= cy + n; y++) {
      const b = this.map.get(`${x},${y}`)
      if (b) for (const s of b) { const d = ptLine(p, s.a, s.b); if (d < best) best = d }
    }
    return best
  }
}

function tangentAt(s: Seg, end: boolean): V {
  if (s.kind === 'line') { const d = P(s.b.x - s.a.x, s.b.y - s.a.y), l = Math.hypot(d.x, d.y); return P(d.x / l, d.y / l) }
  const q = end ? s.b : s.a
  const rx = q.x - s.c.x, ry = q.y - s.c.y, l = Math.hypot(rx, ry)
  return s.ccw ? P(-ry / l, rx / l) : P(ry / l, -rx / l)
}

export interface Exempt { c: V; R: number }

/** Corner-remnant exemption discs (region on the LEFT of every loop). */
export function exemptions(loops: Loop[], r: number): Exempt[] {
  // A corner is any window of the boundary that starts at a joint and runs at most 2r further (several joints,
  // short segments, small arcs, or a smooth curve tighter than the tool), judged by its total turn about the
  // virtual corner where the window's end tangents meet.
  const out: Exempt[] = []
  const segLen = (s: Seg) => s.kind === 'line' ? Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) : s.r * arcSweepOf(s)
  const disc = (ta: V, A: V, tb: V, B: V, T: number) => {
    if (T <= 1e-3) return
    const theta = Math.PI - T
    if (theta <= 1e-3) return
    const den = ta.x * tb.y - ta.y * tb.x
    let c = P((A.x + B.x) / 2, (A.y + B.y) / 2)
    if (Math.abs(den) > 1e-9) {
      const t = ((B.x - A.x) * tb.y - (B.y - A.y) * tb.x) / den
      c = P(A.x + ta.x * t, A.y + ta.y * t)
    }
    out.push({ c, R: r / Math.tan(theta / 2) + 0.02 })
  }
  for (const l of loops) {
    const n = l.length
    if (n < 2) continue
    const turn = l.map((s, i) => {
      const t0 = tangentAt(s, true), t1 = tangentAt(l[(i + 1) % n], false)
      return Math.atan2(t0.x * t1.y - t0.y * t1.x, t0.x * t1.x + t0.y * t1.y)
    })
    const sw = l.map((s) => s.kind === 'arc' ? (s.ccw ? 1 : -1) * arcSweepOf(s) : 0)
    const len = l.map(segLen)
    for (let i = 0; i < n; i++) {
      let T = turn[i], j = (i + 1) % n, run = 0
      disc(tangentAt(l[i], true), l[i].b, tangentAt(l[j], false), l[j].a, T)
      let bestT = T, bestJ = j
      for (let g = 0; g < n - 2 && run + len[j] <= 2 * r; g++) {
        T += sw[j] + turn[j]
        run += len[j]
        j = (j + 1) % n
        if (T > bestT) { bestT = T; bestJ = j }
      }
      if (bestJ !== (i + 1) % n) disc(tangentAt(l[i], true), l[i].b, tangentAt(l[bestJ], false), l[bestJ].a, bestT)
      const s = l[i]
      if (s.kind === 'arc' && s.ccw && s.r < r) disc(tangentAt(s, false), s.a, tangentAt(s, true), s.b, arcSweepOf(s))
    }
  }
  return out
}

export interface CheckResult {
  /** Largest disc radius that fits in non-exempt uncut ground (>= SLIVER means significant). */
  uncut: { depth: number; at: V } | null
  /** Worst violation of "the tool disc stays inside the pocket" (in inches, 0 = fine). */
  leaves: number
  /** Samples where stock at cut time was on the left only (conventional) vs right only (climb). */
  wrongSide: number
  rightSide: number
  /** Pieces whose majority of one-sided samples are on the wrong side. */
  wrongPieces: number
}

export interface CheckOpts {
  leaveTol?: number
  /** Replace the automatic corner exemptions (e.g. [] for a shoulder whose corners are all on the open edge). */
  exempt?: Exempt[]
  /** The tool may leave the pocket (shoulder run-off): skip the containment check. */
  mayLeave?: boolean
}

export function checkPocket(outer: Loop, islands: Loop[], r: number, pieces: CheckPiece[], opts: CheckOpts = {}): CheckResult {
  const loops = [outer, ...islands]
  const outerPoly = polyOf(outer), islandPolys = islands.map(polyOf)
  const inRegion = (p: V) => pip(p, outerPoly) && !islandPolys.some((q) => pip(p, q))
  // distance to the pocket boundary: exact segments, found through a grid of their boxes
  const wallSegs = loops.flat()
  const wallGrid = new Map<string, number[]>()
  const WC = 0.05
  wallSegs.forEach((s, i) => {
    const pts = s.kind === 'line' ? [s.a, s.b] : polyOf([s]).concat([s.b])
    const xs = pts.map((q) => q.x), ys = pts.map((q) => q.y)
    for (let x = Math.floor(Math.min(...xs) / WC); x <= Math.floor(Math.max(...xs) / WC); x++)
      for (let y = Math.floor(Math.min(...ys) / WC); y <= Math.floor(Math.max(...ys) / WC); y++) {
        const k = `${x},${y}`
        const l = wallGrid.get(k); if (l) l.push(i); else wallGrid.set(k, [i])
      }
  })
  const dWall = (p: V) => {
    // rings of cells around p; a segment only in ring k+1 or farther is at least k * WC away
    const cx = Math.floor(p.x / WC), cy = Math.floor(p.y / WC)
    let best = Infinity
    for (let ring = 0; ring < 400 && (ring - 1) * WC < best; ring++) {
      for (let x = cx - ring; x <= cx + ring; x++) for (let y = cy - ring; y <= cy + ring; y++) {
        if (Math.max(Math.abs(x - cx), Math.abs(y - cy)) !== ring) continue
        const l = wallGrid.get(`${x},${y}`)
        if (l) for (const i of l) best = Math.min(best, ptSeg(p, wallSegs[i]))
      }
    }
    return best
  }


  const segs: LineS[] = []
  const pieceSegs: LineS[][] = pieces.map((pc) => {
    const out: LineS[] = []
    const n = pc.pts.length
    for (let i = 0; i < (pc.closed ? n : n - 1); i++) out.push({ a: pc.pts[i], b: pc.pts[(i + 1) % n] })
    if (n === 1) out.push({ a: pc.pts[0], b: pc.pts[0] })
    return out
  })
  for (const s of pieceSegs) segs.push(...s)
  const grid = new SegGrid(segs, Math.max(0.02, r / 2))
  const ex = opts.exempt ?? exemptions(loops, r)
  const CAP = r + 0.1

  const g = (p: V): number => {
    const w = dWall(p)
    const sw = inRegion(p) ? w : -w
    if (sw < SLIVER - 0.01) return sw
    const dp = grid.near(p, CAP) - r
    let e = Infinity
    for (const z of ex) e = Math.min(e, Math.max(0, Math.hypot(p.x - z.c.x, p.y - z.c.y) - z.R))
    return Math.min(sw, dp, e)
  }

  // Lipschitz quadtree: a cell whose centre value + half-diagonal is below SLIVER holds no significant point.
  const pts = outerPoly
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const p of pts) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y) }
  let uncut: CheckResult['uncut'] = null
  const h0 = 0.04
  const stack: [number, number, number][] = []
  for (let x = minx + h0 / 2; x < maxx + h0 / 2; x += h0) for (let y = miny + h0 / 2; y < maxy + h0 / 2; y += h0) stack.push([x, y, h0])
  while (stack.length) {
    const [x, y, h] = stack.pop()!
    const val = g(P(x, y))
    if (val >= SLIVER) { if (!uncut || val > uncut.depth) uncut = { depth: val, at: P(x, y) }; if (val > 0.01) break; continue }
    if (val + h * Math.SQRT1_2 < SLIVER || h < 0.0004) continue
    const q = h / 4
    stack.push([x - q, y - q, h / 2], [x + q, y - q, h / 2], [x - q, y + q, h / 2], [x + q, y + q, h / 2])
  }

  // The tool disc never leaves the pocket.
  let leaves = 0
  const tol = opts.leaveTol ?? 0.002
  for (const s of opts.mayLeave ? [] : segs) {
    const n = Math.max(1, Math.ceil(Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) / 0.003))
    for (let k = 0; k <= n; k++) {
      const p = P(s.a.x + ((s.b.x - s.a.x) * k) / n, s.a.y + ((s.b.y - s.a.y) * k) / n)
      const w = dWall(p)
      const bad = inRegion(p) ? Math.max(0, r - w) : r + w
      if (bad > tol) leaves = Math.max(leaves, bad)
    }
  }

  // Cut-time direction: stock on the right of travel = climb for a clockwise spindle.
  let wrongSide = 0, rightSide = 0, wrongPieces = 0
  const before = new SegGrid([], Math.max(0.02, r / 2))
  for (let i = 0; i < pieces.length; i++) {
    const stock = (p: V) => inRegion(p) && before.near(p, r + 1e-4) >= r
    let w = 0, ok = 0
    for (const s of pieceSegs[i]) {
      const L = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y)
      if (L < 1e-9) continue
      const ux = (s.b.x - s.a.x) / L, uy = (s.b.y - s.a.y) / L
      const n = Math.max(1, Math.floor(L / 0.01))
      for (let k = 0; k < n; k++) {
        const t = (k + 0.5) / n
        const p = P(s.a.x + (s.b.x - s.a.x) * t, s.a.y + (s.b.y - s.a.y) * t)
        // material met by the cutter edge, just beyond the disc: uncut stock, or finished wall (closed pockets)
        let R = false, Lf = false
        const wall = (q: V) => !opts.mayLeave && !inRegion(q)
        for (const dd of [r + 0.004, r + 0.012]) {
          const qr = P(p.x + uy * dd, p.y - ux * dd), ql = P(p.x - uy * dd, p.y + ux * dd)
          if (stock(qr) || wall(qr)) R = true
          if (stock(ql) || wall(ql)) Lf = true
        }
        if (R && Lf && !opts.mayLeave) {
          // slot: judged by the finished wall just beyond the cutter, if only one side has one
          const dd = r + 0.004
          R = !inRegion(P(p.x + uy * dd, p.y - ux * dd))
          Lf = !inRegion(P(p.x - uy * dd, p.y + ux * dd))
        }
        if (R && !Lf) ok++
        else if (Lf && !R) w++
      }
    }
    wrongSide += w; rightSide += ok
    if (w > ok && w >= 3) wrongPieces++
    before.add(pieceSegs[i])
  }
  return { uncut, leaves, wrongSide, rightSide, wrongPieces }
}
