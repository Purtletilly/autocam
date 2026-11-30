// Pocket clearing: concentric offset laps, inside-out, built with Clipper, then rest-machining.
//
// Where a pocket opens onto the part edge (a shoulder / rabbet) the tool is allowed to run off the part,
// but only into space that no part on the sheet occupies, so tightly nested neighbours are never touched.
//
// Everything is checked (fail closed, docs/REBUILD.md W3):
// - reach: ground the tool cannot reach at all is refused unless it is the normal round-tool remnant in an
//   inside corner whose walls are both finished material (not corners on the open part edge);
// - completeness: after the offset laps, the uncut ground (pocket minus the union of swept tool discs) is
//   cleared by rest-machining rounds; if more than a sliver is still left the pocket is refused;
// - direction: each piece is oriented for climb (stock on the right of travel, clockwise spindle) judged
//   against the stock that is present when it is cut, in the real cutting order.

import ClipperLib from 'clipper-lib'
import { arcSweep, endTangent, Loop, loopBBox, sampleLoop, segLength, shiftLoop, startTangent, V } from '../geom'

const S = 100000 // clipper works in integers: 1 unit = 0.00001 in
type Path = { X: number; Y: number }[]

const toPath = (pts: V[]): Path => pts.map((p) => ({ X: Math.round(p.x * S), Y: Math.round(p.y * S) }))
const fromPath = (p: Path): V[] => p.map((q) => ({ x: q.X / S, y: q.Y / S }))
const orient = (p: Path, ccw: boolean): Path => (ClipperLib.Clipper.Orientation(p) === ccw ? p : [...p].reverse())
const area = (ps: Path[]) => ps.reduce((t, p) => t + ClipperLib.Clipper.Area(p), 0) / (S * S)

/** Rest-machining aims to leave nothing wider than 2 x TARGET... */
export const TARGET = 0.0025
/** ...and refuses the pocket when anything wider than 2 x REFUSE (0.0056 in) is left. */
export const REFUSE = 0.0028
const ROUNDS = [1, 1 / 2, 1 / 4, 1 / 10, 1 / 10]
const MAX_CANDIDATES = 400

interface Box { minx: number; miny: number; maxx: number; maxy: number }
function pathBox(p: Path): Box {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const q of p) { if (q.X < minx) minx = q.X; if (q.X > maxx) maxx = q.X; if (q.Y < miny) miny = q.Y; if (q.Y > maxy) maxy = q.Y }
  return { minx, miny, maxx, maxy }
}

function rawOffset(paths: Path[], delta: number, tol = 0.0004): Path[] {
  const co = new ClipperLib.ClipperOffset(2, tol * S)
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon)
  const out: Path[] = []
  co.Execute(out, delta * S)
  return out
}

/**
 * Round offset. Shrinking (delta < 0) first drops every outer path that cannot hold a disc of radius -delta
 * (its box is too small) together with the holes inside it: Clipper is very slow at shrinking a shape past its
 * own size.
 */
function offset(paths: Path[], delta: number, tol = 0.0004): Path[] {
  if (!paths.length) return []
  if (delta >= 0) return rawOffset(paths, delta, tol)
  const need = -2 * delta * S
  const outers = paths.filter((p) => ClipperLib.Clipper.Orientation(p))
  const keep = outers.filter((p) => { const b = pathBox(p); return b.maxx - b.minx > need && b.maxy - b.miny > need })
  if (!keep.length) return []
  if (keep.length === outers.length) return rawOffset(paths, delta, tol)
  const boxes = keep.map(pathBox)
  const holes = paths.filter((p) => {
    if (ClipperLib.Clipper.Orientation(p)) return false
    const b = pathBox(p)
    return boxes.some((o) => b.minx >= o.minx && b.maxx <= o.maxx && b.miny >= o.miny && b.maxy <= o.maxy)
  })
  return rawOffset([...keep, ...holes], delta, tol)
}

function boolOp(subject: Path[], clip: Path[], type: number): Path[] {
  const c = new ClipperLib.Clipper()
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true)
  c.AddPaths(clip, ClipperLib.PolyType.ptClip, true)
  const out: Path[] = []
  c.Execute(type, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  return out
}

const union = (a: Path[], b: Path[]) => boolOp(a, b, ClipperLib.ClipType.ctUnion)
const minus = (a: Path[], b: Path[]) => (a.length ? boolOp(a, b, ClipperLib.ClipType.ctDifference) : [])
const within = (a: Path[], b: Path[]) => (a.length && b.length ? boolOp(a, b, ClipperLib.ClipType.ctIntersection) : [])

/** Morphological opening: the part of `paths` that a disc of radius rho fits into, grown back. */
const opening = (paths: Path[], rho: number) => offset(offset(paths, -rho, 0.0002), rho, 0.0002)

/** One tool path: a closed lap, or an open run that clears just part of a lap. */
export interface Piece { pts: V[]; closed: boolean }

export interface PocketResult {
  /** In cutting order, each oriented for climb with a clockwise spindle at the time it is cut. */
  pieces: Piece[]
  error?: string
  /** Pieces added by rest-machining (the last `restPieces` of `pieces`). */
  restPieces?: number
}

const perimeter = (g: V[]) => g.reduce((t, q, k) => t + Math.hypot(q.x - g[(k + 1) % g.length].x, q.y - g[(k + 1) % g.length].y), 0)

function densify(g: V[], maxStep: number, closed = true): V[] {
  const out: V[] = []
  const n = closed ? g.length : g.length - 1
  for (let i = 0; i < n; i++) {
    const a = g[i], b = g[(i + 1) % g.length]
    const k = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / maxStep))
    for (let j = 0; j < k; j++) out.push({ x: a.x + ((b.x - a.x) * j) / k, y: a.y + ((b.y - a.y) * j) / k })
  }
  if (!closed) out.push(g[g.length - 1])
  return out
}

/** Drop points that lie on the straight line between their neighbours. */
function simplify(pts: V[], tol = 0.0005): V[] {
  if (pts.length < 3) return pts
  const out = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1], b = pts[i + 1], p = pts[i]
    const dx = b.x - a.x, dy = b.y - a.y
    const l = Math.hypot(dx, dy) || 1
    if (Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / l > tol) out.push(p)
  }
  out.push(pts[pts.length - 1])
  return out
}

/** Point-in-region test against a set of paths (non-zero winding), bucketed by rows for speed. */
class Region {
  private rows = new Map<number, [number, number, number, number][]>()
  private h: number
  box = { minx: Infinity, miny: Infinity, maxx: -Infinity, maxy: -Infinity }
  constructor(paths: Path[], h = 0.01) {
    this.h = h
    for (const p of paths) for (let i = 0; i < p.length; i++) {
      const a = p[i], b = p[(i + 1) % p.length]
      const ay = a.Y / S, by = b.Y / S
      const bx = this.box
      if (a.X / S < bx.minx) bx.minx = a.X / S
      if (a.X / S > bx.maxx) bx.maxx = a.X / S
      if (ay < bx.miny) bx.miny = ay
      if (ay > bx.maxy) bx.maxy = ay
      for (let r = Math.floor(Math.min(ay, by) / h); r <= Math.floor(Math.max(ay, by) / h); r++) {
        let l = this.rows.get(r)
        if (!l) this.rows.set(r, (l = []))
        l.push([a.X / S, ay, b.X / S, by])
      }
    }
  }
  has(p: V): boolean {
    const bx = this.box
    if (p.x < bx.minx || p.x > bx.maxx || p.y < bx.miny || p.y > bx.maxy) return false
    const l = this.rows.get(Math.floor(p.y / this.h))
    if (!l) return false
    let w = 0
    for (const [ax, ay, bx, by] of l) {
      if (ay <= p.y) { if (by > p.y && (bx - ax) * (p.y - ay) - (p.x - ax) * (by - ay) > 0) w++ }
      else if (by <= p.y && (bx - ax) * (p.y - ay) - (p.x - ax) * (by - ay) < 0) w--
    }
    return w !== 0
  }
}

/** Distance queries against cut polylines, bucketed in a grid. */
class Cuts {
  private cells = new Map<number, [V, V][]>()
  constructor(private cell: number) {}
  add(pts: V[], closed: boolean) {
    const n = closed ? pts.length : pts.length - 1
    for (let i = 0; i < Math.max(n, 1); i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length] ?? a
      for (let x = Math.floor(Math.min(a.x, b.x) / this.cell); x <= Math.floor(Math.max(a.x, b.x) / this.cell); x++)
        for (let y = Math.floor(Math.min(a.y, b.y) / this.cell); y <= Math.floor(Math.max(a.y, b.y) / this.cell); y++) {
          const k = x * 1000003 + y
          const l = this.cells.get(k)
          if (l) l.push([a, b]); else this.cells.set(k, [[a, b]])
        }
    }
  }
  /** Is any cut segment nearer than d to p? (d <= cell) */
  near(p: V, d: number): boolean {
    const cx = Math.floor(p.x / this.cell), cy = Math.floor(p.y / this.cell)
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      const l = this.cells.get(x * 1000003 + y)
      if (l) for (const [a, b] of l) {
        const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy
        const t = L < 1e-24 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L))
        if (Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy) < d) return true
      }
    }
    return false
  }
}

/** Points within distance d of a set of polygons (inside, or near an edge). */
class Reach {
  private inside: Region
  private edges: Cuts
  box: { minx: number; miny: number; maxx: number; maxy: number }
  constructor(paths: Path[], private d: number) {
    this.inside = new Region(paths)
    this.edges = new Cuts(Math.max(d, 0.02))
    for (const p of paths) this.edges.add(fromPath(p), true)
    const b = this.inside.box
    this.box = { minx: b.minx - d, miny: b.miny - d, maxx: b.maxx + d, maxy: b.maxy + d }
  }
  has(p: V): boolean {
    const b = this.box
    if (p.x < b.minx || p.x > b.maxx || p.y < b.miny || p.y > b.maxy) return false
    return this.edges.near(p, this.d) || this.inside.has(p)
  }
}

/** Ground the tool sweeps along the pieces (union of swept discs). */
function sweptAll(pieces: Piece[], r: number): Path[] {
  if (!pieces.length) return []
  const co = new ClipperLib.ClipperOffset(2, 0.0004 * S)
  for (const pc of pieces) {
    const pts = pc.pts.length === 1 ? [pc.pts[0], { x: pc.pts[0].x + 1e-5, y: pc.pts[0].y }] : pc.pts
    co.AddPath(toPath(pts), ClipperLib.JoinType.jtRound, pc.closed && pts.length > 2 ? ClipperLib.EndType.etClosedLine : ClipperLib.EndType.etOpenRound)
  }
  const out: Path[] = []
  co.Execute(out, r * S)
  return out
}

const MIN_FEATURE = 0.004 // uncut ground thinner than 2x this (0.008") is a rounding sliver, not worth a whole lap

/**
 * Pick what to cut from the concentric laps (inside-out). A lap that adds nothing significant is dropped; one
 * that only clears a few corner nibbles is cut as short open runs rather than a whole extra lap. Very large ring
 * counts keep every lap. Laps stay in their inside-out order.
 */
function selectPieces(rings: V[][], region: Path[], r: number): Piece[] {
  if (rings.length < 2 || rings.length > 12) return rings.map((pts) => ({ pts, closed: true }))
  const sw = rings.map((g) => within(sweptAll([{ pts: g, closed: true }], r), region))
  const len = rings.map(perimeter)
  const order = rings.map((_, i) => i).sort((i, j) => area(sw[j]) / len[j] - area(sw[i]) / len[i])
  let covered: Path[] = []
  const chosen: { idx: number; piece: Piece }[] = []

  for (const i of order) {
    const extra = minus(sw[i], covered)
    const core = extra.length ? offset(extra, -MIN_FEATURE) : []
    if (!core.length) continue
    const sig = offset(core, MIN_FEATURE + 0.0005)
    if (area(sig) / len[i] >= 0.1 * r) {
      chosen.push({ idx: i, piece: { pts: rings[i], closed: true } })
      covered = union(covered, sw[i])
      continue
    }
    const runs = runsNear(rings[i], true, sig, r)
    for (const pc of runs) {
      chosen.push({ idx: i, piece: pc })
      covered = union(covered, within(sweptAll([pc], r), region))
    }
  }
  return chosen.sort((a, b) => a.idx - b.idx).map((c) => c.piece)
}

/** The stretches of a path that come within reach of `target` (the whole path if every stretch does). */
function runsNear(path: V[], closed: boolean, target: Path[] | Reach, r: number, tight = false): Piece[] {
  const reach = target instanceof Reach ? target : new Reach(target, r + 0.002)
  const b = reach.box
  if (!path.some((p) => p.x >= b.minx - 0.05 && p.x <= b.maxx + 0.05 && p.y >= b.miny - 0.05 && p.y <= b.maxy + 0.05)) return []
  const step = Math.min(0.04, Math.max(0.005, r / 3))
  const dense = densify(path, step, closed)
  const n = dense.length
  const near = tight ? 1 : Math.ceil(r / step) + 1
  const mark = dense.map((p) => reach.has(p))
  if (!mark.some(Boolean)) return []
  const keep = mark.map((_, k) => {
    for (let d = -near; d <= near; d++) {
      const q = closed ? (k + d + n) % n : k + d
      if (q >= 0 && q < n && mark[q]) return true
    }
    return false
  })
  if (keep.every(Boolean)) return [{ pts: path, closed }]
  const out: Piece[] = []
  if (closed) {
    let k = keep.findIndex((m, q) => m && !keep[(q - 1 + n) % n])
    for (let seen = 0; seen < n;) {
      if (!keep[k]) { k = (k + 1) % n; seen++; continue }
      const run: V[] = []
      while (keep[k] && seen < n) { run.push(dense[k]); k = (k + 1) % n; seen++ }
      run.push(dense[k]) // include the point where the run leaves reach so the last stretch is cut too
      if (run.length >= 2) out.push({ pts: simplify(run), closed: false })
    }
  } else {
    let run: V[] = []
    for (let k = 0; k < n; k++) {
      if (keep[k]) run.push(dense[k])
      else if (run.length) { if (run.length >= 2) out.push({ pts: simplify(run), closed: false }); run = [] }
    }
    if (run.length >= 2) out.push({ pts: simplify(run), closed: false })
  }
  return out
}

/**
 * A whole small lap is often more than a rest blob needs: try the open halves / thirds of the lap and keep the
 * shortest one that clears as much of the target as the full lap.
 */
function shorterRun(pc: Piece, allTarget: Path[], r: number): Piece {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const p of pc.pts) { minx = Math.min(minx, p.x); maxx = Math.max(maxx, p.x); miny = Math.min(miny, p.y); maxy = Math.max(maxy, p.y) }
  const m = r + 0.01
  const target = within(allTarget, [toPath([{ x: minx - m, y: miny - m }, { x: maxx + m, y: miny - m }, { x: maxx + m, y: maxy + m }, { x: minx - m, y: maxy + m }])])
  const full = opening(minus(target, sweptAll([pc], r)), TARGET * 0.5)
  const fullLeft = area(full)
  const pts = densify(pc.pts, Math.max(0.005, r / 4))
  const n = pts.length
  if (n < 8) return pc
  for (const frac of [1 / 3, 1 / 2, 2 / 3]) {
    const len = Math.max(2, Math.round(n * frac))
    for (let s0 = 0; s0 < n; s0 += Math.max(1, Math.floor(n / 8))) {
      const run = Array.from({ length: len + 1 }, (_, k) => pts[(s0 + k) % n])
      const cand: Piece = { pts: simplify(run), closed: false }
      const left = opening(minus(target, sweptAll([cand], r)), TARGET * 0.5)
      if (area(left) <= fullLeft + 1e-9) return cand
    }
  }
  return pc
}

/**
 * Exemption discs for the round-tool remnant in inside corners (region on the LEFT of every loop). A corner is
 * any window of the boundary starting at a joint and running at most 2r further (joints, short segments, small
 * arcs, or a smooth curve tighter than the tool), judged by its total turn T about the virtual corner where the
 * window's end tangents meet: radius r / tan(theta/2) + 0.019, theta = pi - T. A U turn gets nothing.
 */
function cornerZones(loops: Loop[], r: number): { c: V; R: number }[] {
  const out: { c: V; R: number }[] = []
  const disc = (ta: V, A: V, tb: V, B: V, T: number) => {
    const theta = Math.PI - T
    if (T <= 1e-3 || theta <= 1e-3) return
    const den = ta.x * tb.y - ta.y * tb.x
    let c = { x: (A.x + B.x) / 2, y: (A.y + B.y) / 2 }
    if (Math.abs(den) > 1e-9) {
      const t = ((B.x - A.x) * tb.y - (B.y - A.y) * tb.x) / den
      c = { x: A.x + ta.x * t, y: A.y + ta.y * t }
    }
    // a slightly smaller disc than the checker's (r / tan + 0.02) keeps the generator the stricter of the two
    out.push({ c, R: r / Math.tan(theta / 2) + 0.019 })
  }
  for (const l of loops) {
    const n = l.length
    if (n < 2) continue
    const turn = l.map((s, i) => {
      const t0 = endTangent(s), t1 = startTangent(l[(i + 1) % n])
      return Math.atan2(t0.x * t1.y - t0.y * t1.x, t0.x * t1.x + t0.y * t1.y)
    })
    const sw = l.map((s) => (s.kind === 'arc' ? (s.ccw ? 1 : -1) * arcSweep(s) : 0))
    const len = l.map(segLength)
    for (let i = 0; i < n; i++) {
      let T = turn[i], j = (i + 1) % n, run = 0
      disc(endTangent(l[i]), l[i].b, startTangent(l[j]), l[j].a, T)
      for (let g = 0; g < n - 2 && run + len[j] <= 2 * r; g++) {
        T += sw[j] + turn[j]
        run += len[j]
        j = (j + 1) % n
        disc(endTangent(l[i]), l[i].b, startTangent(l[j]), l[j].a, T)
      }
      const s = l[i]
      if (s.kind === 'arc' && s.ccw && s.r < r) disc(startTangent(s), s.a, endTangent(s), s.b, arcSweep(s))
    }
  }
  return out
}

const discPath = (c: V, R: number): Path => {
  const n = Math.max(16, Math.ceil((2 * Math.PI) / (2 * Math.acos(1 - Math.min(0.5, 0.0002 / R)))))
  // inscribed polygon: never larger than the true disc
  return toPath(Array.from({ length: n }, (_, k) => ({ x: c.x + R * Math.cos((k / n) * 2 * Math.PI), y: c.y + R * Math.sin((k / n) * 2 * Math.PI) })))
}

/**
 * Orient every piece for climb (stock on the right of travel for a clockwise spindle) from the stock present
 * when it is cut: the pocket minus everything the earlier pieces swept. Where stock is on both sides (a slot)
 * the finished wall just beyond the cutter decides; otherwise the piece keeps its orientation.
 */
function orientForClimb(pieces: Piece[], inRegion: (p: V) => boolean, isWall: (p: V) => boolean, r: number): Piece[] {
  const cuts = new Cuts(Math.max(r, 0.02))
  const out: Piece[] = []
  for (const pc of pieces) {
    const stock = (p: V) => inRegion(p) && !cuts.near(p, r)
    let right = 0, left = 0
    const n = pc.closed ? pc.pts.length : pc.pts.length - 1
    for (let i = 0; i < n; i++) {
      const a = pc.pts[i], b = pc.pts[(i + 1) % pc.pts.length]
      const L = Math.hypot(b.x - a.x, b.y - a.y)
      if (L < 1e-9) continue
      const ux = (b.x - a.x) / L, uy = (b.y - a.y) / L
      const k = Math.max(1, Math.floor(L / 0.01))
      for (let j = 0; j < k; j++) {
        const t = (j + 0.5) / k
        const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
        let R = false, Lf = false
        for (const dd of [r - 0.001, r - 0.003, 0.7 * r]) {
          if (!R && stock({ x: p.x + uy * dd, y: p.y - ux * dd })) R = true
          if (!Lf && stock({ x: p.x - uy * dd, y: p.y + ux * dd })) Lf = true
        }
        if (R && Lf) {
          const dd = r + 0.003
          R = isWall({ x: p.x + uy * dd, y: p.y - ux * dd })
          Lf = isWall({ x: p.x - uy * dd, y: p.y + ux * dd })
        }
        if (R && !Lf) right++
        else if (Lf && !R) left++
      }
    }
    const o = left > right ? { pts: [...pc.pts].reverse(), closed: pc.closed } : pc
    out.push(o)
    cuts.add(o.pts, o.closed)
  }
  return out
}

/**
 * @param outer     pocket boundary (CCW)
 * @param islands   material (or through holes) inside the pocket that must not be cut (CW)
 * @param profiles  outer profiles of EVERY part on the sheet. The tool may only leave the part
 *                  into space that no part occupies (matters on tightly nested sheets).
 * @param r         tool radius
 * @param step      stepover distance
 */
export function pocketRings(outer: Loop, islands: Loop[], profiles: Loop[], r: number, step: number): PocketResult {
  const tol = 0.0003
  const region: Path[] = [
    orient(toPath(sampleLoop(outer, tol)), true),
    ...islands.map((l) => orient(toPath(sampleLoop(l, tol)), false)),
  ]

  // Where the tool centre may go: inside the pocket, or off the part into space no part occupies.
  let allowed: Path[], free: Path[]
  if (profiles.length) {
    const P = profiles.map((l) => orient(toPath(sampleLoop(l, tol)), true))
    const band = minus(rawOffset(region, 2 * r + 0.02), P)
    free = union(region, band)
    allowed = within(offset(free, -r), rawOffset(region, r))
  } else {
    free = region
    allowed = offset(region, -r)
  }
  if (!allowed.length) return { pieces: [], error: 'Pocket is narrower than the tool.' }

  // Reach: ground no tool position can touch must be the normal remnant of an inside corner whose walls are
  // both finished material. Corners on the open part edge are not exempt (the tool can run off there).
  const freeR = new Region(free, 0.05)
  const zones = cornerZones([outer, ...islands], r).filter((z) => {
    // outside the corner (beyond the virtual corner point) must be material, not free space
    let inside = 0
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * 2 * Math.PI
      if (freeR.has({ x: z.c.x + 0.003 * Math.cos(a), y: z.c.y + 0.003 * Math.sin(a) })) inside++
    }
    return inside < 8 && inside <= 6
  })
  const zonePaths = zones.length ? union(zones.map((z) => discPath(z.c, z.R)), []) : []
  const reachable = within(rawOffset(allowed, r + 0.0005), region)
  const unreachable = minus(minus(region, reachable), zonePaths)
  if (opening(unreachable, REFUSE).length)
    return { pieces: [], error: 'Tool cannot reach all of this pocket (a neighbouring part, island or narrow section is too close for this tool).' }

  // Concentric laps, outermost first (stopping before Clipper would shrink the region past its size).
  const layers: Path[][] = []
  for (let k = 0, cur = allowed; cur.length && k < 5000; k++) {
    layers.push(cur)
    cur = offset(allowed, -(k + 1) * step)
  }
  // Inside-out; the innermost lap is kept however small.
  const rings: V[][] = []
  for (const layer of layers.reverse()) {
    for (const p of layer) {
      const pts = fromPath(p)
      if (pts.length >= 2) rings.push(pts)
    }
  }
  let pieces = selectPieces(rings, region, r)

  // Rest-machining: clear whatever the laps left, in rounds of finer candidate spacing.
  let restCount = 0
  for (const frac of ROUNDS) {
    const left = opening(minus(reachable, sweptAll(pieces, r)), TARGET)
    if (!left.length) break
    const sp = Math.max(frac * r, 0.004)
    // tool centres that can touch the uncut ground, and contours inside that set
    const D = within(rawOffset(left, r - 0.0005), allowed)
    const cands: V[][] = []
    for (let k = 1; cands.length < MAX_CANDIDATES; k++) {
      const c = offset(D, -k * sp)
      if (!c.length) break
      for (const p of c) if (p.length >= 2 && cands.length < MAX_CANDIDATES) cands.push(fromPath(p))
    }
    // a component too thin for any contour: run along its own boundary pulled in slightly
    if (!cands.length) for (const p of offset(D, -0.001)) cands.push(fromPath(p))
    let todo = left
    let reach: Reach | null = null
    for (const c of cands) {
      if (!todo.length) break
      if (!reach) reach = new Reach(todo, r + 0.002)
      const runs = runsNear(c, true, reach, r, true)
      let gained = false
      for (let pc of runs) {
        if (pc.closed) pc = shorterRun(pc, todo, r)
        const sw = sweptAll([pc], r)
        const clears = within(sw, todo)
        if (area(clears) < 1e-7) continue
        pieces = [...pieces, pc]
        restCount++
        todo = minus(todo, sw)
        gained = true
      }
      if (gained) { reach = null }
    }
  }
  const residual = minus(minus(reachable, sweptAll(pieces, r)), zonePaths)
  const res = opening(residual, REFUSE)
  if (res.length)
    return { pieces: [], error: `Could not clear all of this pocket (${(area(res) * 1000).toFixed(2)} thousandths of a sq in would be left uncut).` }

  // Direction from the stock present at cut time.
  const regionR = new Region(region, 0.05)
  pieces = orientForClimb(pieces, (p) => regionR.has(p), (p) => !freeR.has(p), r)
  return { pieces, restPieces: restCount }
}

// Identical parts on a nested sheet share one computation: results are cached relative to the
// pocket's first point, together with the neighbouring outlines that can affect it. Rotated or mirrored
// copies have different coordinates after the shift, so they get their own entries.
const cache = new Map<string, PocketResult>()
const q4 = (n: number) => n.toFixed(4)

export function pocketRingsCached(outer: Loop, islands: Loop[], profiles: Loop[], r: number, step: number): PocketResult {
  const o = outer[0].a
  const reach = 2 * r + 0.02
  const bb = loopBBox(outer)
  const near = profiles.filter((p) => {
    const b = loopBBox(p)
    return b.maxx >= bb.minx - reach && b.minx <= bb.maxx + reach && b.maxy >= bb.miny - reach && b.miny <= bb.maxy + reach
  })
  const norm = (l: Loop) => shiftLoop(l, -o.x, -o.y)
  const ser = (l: Loop) =>
    l.map((s) => s.kind === 'line'
      ? `L${q4(s.a.x)},${q4(s.a.y)},${q4(s.b.x)},${q4(s.b.y)}`
      : `A${q4(s.a.x)},${q4(s.a.y)},${q4(s.b.x)},${q4(s.b.y)},${q4(s.c.x)},${q4(s.c.y)},${q4(s.r)},${s.ccw ? 1 : 0}`).join(';')
  const nOuter = norm(outer), nIslands = islands.map(norm), nNear = near.map(norm)
  const key = [q4(r), q4(step), ser(nOuter), nIslands.map(ser).join('|'), nNear.map(ser).sort().join('|')].join('#')
  let res = cache.get(key)
  if (!res) {
    res = pocketRings(nOuter, nIslands, nNear, r, step)
    cache.set(key, res)
    if (cache.size > 400) cache.delete(cache.keys().next().value as string)
  }
  return {
    error: res.error,
    restPieces: res.restPieces,
    pieces: res.pieces.map((pc) => ({ closed: pc.closed, pts: pc.pts.map((p) => ({ x: p.x + o.x, y: p.y + o.y })) })),
  }
}
