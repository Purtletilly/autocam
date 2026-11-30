// Pocket clearing: concentric offset laps, inside-out, built with Clipper.
//
// Where a pocket opens onto the part edge (a shoulder / rabbet) the tool is allowed to run off the part,
// but only into space that no part on the sheet occupies, so tightly nested neighbours are never touched.
// The result is checked: if the tool cannot reach the whole pocket the caller gets an error, not a half-cut pocket.

import ClipperLib from 'clipper-lib'
import { Loop, loopBBox, sampleLoop, shiftLoop, V } from '../geom'

const S = 100000 // clipper works in integers: 1 unit = 0.00001 in
type Path = { X: number; Y: number }[]

const toPath = (pts: V[]): Path => pts.map((p) => ({ X: Math.round(p.x * S), Y: Math.round(p.y * S) }))
const fromPath = (p: Path): V[] => p.map((q) => ({ x: q.X / S, y: q.Y / S }))
const orient = (p: Path, ccw: boolean): Path => (ClipperLib.Clipper.Orientation(p) === ccw ? p : [...p].reverse())
const area = (ps: Path[]) => ps.reduce((t, p) => t + ClipperLib.Clipper.Area(p), 0) / (S * S)

function offset(paths: Path[], delta: number): Path[] {
  const co = new ClipperLib.ClipperOffset(2, 0.0004 * S)
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon)
  const out: Path[] = []
  co.Execute(out, delta * S)
  return out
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
const minus = (a: Path[], b: Path[]) => boolOp(a, b, ClipperLib.ClipType.ctDifference)
const within = (a: Path[], b: Path[]) => boolOp(a, b, ClipperLib.ClipType.ctIntersection)

/** One tool path: a closed lap, or an open run that clears just part of a lap. */
export interface Piece { pts: V[]; closed: boolean }

export interface PocketResult {
  /** Climb direction for a clockwise spindle (outer laps CCW, island laps CW). */
  pieces: Piece[]
  error?: string
}

const perimeter = (g: V[]) => g.reduce((t, q, k) => t + Math.hypot(q.x - g[(k + 1) % g.length].x, q.y - g[(k + 1) % g.length].y), 0)

function densify(g: V[], maxStep: number): V[] {
  const out: V[] = []
  for (let i = 0; i < g.length; i++) {
    const a = g[i], b = g[(i + 1) % g.length]
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / maxStep))
    for (let k = 0; k < n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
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

const inPaths = (paths: Path[], p: V) => {
  const pt = { X: Math.round(p.x * S), Y: Math.round(p.y * S) }
  return paths.filter((q) => ClipperLib.Clipper.PointInPolygon(pt, q) !== 0).length % 2 === 1
}

/** Ground the tool sweeps along a closed lap or an open run, clipped to the pocket. */
function swept(pts: V[], closed: boolean, region: Path[], r: number): Path[] {
  const co = new ClipperLib.ClipperOffset(2, 0.0004 * S)
  co.AddPath(toPath(pts), ClipperLib.JoinType.jtRound, closed ? ClipperLib.EndType.etClosedLine : ClipperLib.EndType.etOpenRound)
  const band: Path[] = []
  co.Execute(band, r * S)
  return within(band, region)
}

const MIN_FEATURE = 0.004 // uncut ground thinner than 2x this (0.008") is a rounding sliver, not worth a pass

/**
 * Pick what to cut from the candidate laps. Laps are considered most-useful-per-inch first. A lap that adds
 * nothing significant is dropped; one that only clears a few corner nibbles is cut as short open runs rather
 * than a whole extra lap. Very large ring counts (big pockets, small stepover) keep every lap.
 */
function selectPieces(rings: V[][], region: Path[], r: number): Piece[] {
  if (rings.length < 2 || rings.length > 12) return rings.map((pts) => ({ pts, closed: true }))
  const sw = rings.map((g) => swept(g, true, region, r))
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
    // Only a few nibbles to clear: keep just the stretches of this lap that reach them.
    const reach = offset(sig, r + 0.002)
    const dense = densify(rings[i], 0.04)
    const n = dense.length
    const near = Math.ceil(r / 0.04)
    const mark = dense.map((p) => inPaths(reach, p))
    const keep = mark.map((_, k) => { for (let d = -near; d <= near; d++) if (mark[(k + d + n) % n]) return true; return false })
    if (keep.every(Boolean)) {
      chosen.push({ idx: i, piece: { pts: rings[i], closed: true } })
      covered = union(covered, sw[i])
      continue
    }
    let k = keep.findIndex((m, q) => m && !keep[(q - 1 + n) % n])
    for (let seen = 0; seen < n;) {
      if (!keep[k]) { k = (k + 1) % n; seen++; continue }
      const run: V[] = []
      while (keep[k] && seen < n) { run.push(dense[k]); k = (k + 1) % n; seen++ }
      const pts = simplify(run)
      chosen.push({ idx: i, piece: { pts, closed: false } })
      covered = union(covered, swept(pts, false, region, r))
    }
  }
  return chosen.sort((a, b) => a.idx - b.idx).map((c) => c.piece)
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

  let allowed: Path[]
  if (profiles.length) {
    const P = profiles.map((l) => orient(toPath(sampleLoop(l, tol)), true))
    const band = minus(offset(region, 2 * r + 0.02), P)
    const free = union(region, band)
    allowed = within(offset(free, -r), offset(region, r))
  } else {
    allowed = offset(region, -r)
  }
  if (!allowed.length) return { pieces: [], error: 'Pocket is narrower than the tool.' }

  // Can the tool actually reach the whole pocket? Sharp inside corners always leave a tiny
  // remnant; anything wider than that means neighbours or islands are too close for this tool.
  const uncut = minus(region, offset(allowed, r + 0.0005))
  if (uncut.length && offset(uncut, -0.3 * r).length)
    return { pieces: [], error: 'Tool cannot reach all of this pocket (a neighbouring part or island is too close for this tool).' }

  const layers: Path[][] = []
  let cur = allowed
  for (let k = 1; cur.length && k < 5000; k++) {
    layers.push(cur)
    cur = offset(allowed, -k * step)
  }

  // Find how far the last layer can still shrink; if its inradius exceeds the tool radius, add a
  // final pass along its centre so nothing is left uncut.
  const last = layers[layers.length - 1]
  let lo = 0, hi = step
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2
    if (offset(last, -mid).length) lo = mid; else hi = mid
  }
  if (lo > r + 1e-4) layers.push(offset(last, -lo * 0.98))

  const rings: V[][] = []
  for (const layer of layers.reverse()) {
    for (const p of layer) {
      const pts = fromPath(p)
      if (pts.length >= 3 && perimeter(pts) > 0.01) rings.push(pts)
    }
  }
  return { pieces: selectPieces(rings, region, r) }
}

// Identical parts on a nested sheet share one computation: results are cached relative to the
// pocket's first point, together with the neighbouring outlines that can affect it.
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
      : `A${q4(s.a.x)},${q4(s.a.y)},${q4(s.b.x)},${q4(s.b.y)},${q4(s.c.x)},${q4(s.c.y)},${s.ccw ? 1 : 0}`).join(';')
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
    pieces: res.pieces.map((pc) => ({ closed: pc.closed, pts: pc.pts.map((p) => ({ x: p.x + o.x, y: p.y + o.y })) })),
  }
}
