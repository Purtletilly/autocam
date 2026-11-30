// Exact (arc-preserving) offset of a closed loop of lines and arcs.
//
// offsetRight(loop, d) moves every segment d to the right of its direction of travel.
// With the material-on-the-left convention that is where the tool centre has to be, both
// outside a part profile and inside a hole: one function covers both.
//
// The construction is local (offset each segment, join neighbours); a local construction cannot see global
// problems such as a neck narrower than the tool, so every result is checked by validateOffset and refused when
// it is not provably a clean offset (fail closed).
//
// Rules (docs/REBUILD.md W3):
// - input edges shorter than DROP_EDGE are dropped (neighbours join across them);
// - a left turn (the right-hand offsets drift apart) is rounded about the source vertex, except near-tangent
//   turns < MITER_TURN, which are mitred (exact to ~d*theta^2/8): a fill arc there would be so short that its
//   ends round to the same 4-decimal point, which the post / controller would read as a FULL circle;
// - a right turn trims both neighbours at their intersection; a concave arc whose radius is below d vanishes and
//   its neighbours join at their intersection; any element that flips is dropped and its neighbours re-joined;
// - segments shorter than MIN_SEG are merged away; joint ends closer than MIN_SEG are snapped together;
// - a slot narrower than the tool is refused, never bridged; a neck whose true offset would be two loops is
//   refused.

import {
  arcSweep, cross, dist, dot, endTangent, isFullCircle, Loop, loopBBox, mul, add, sampleLoop, polyArea, Seg,
  segLength, startTangent, sub, unit, v, V,
} from '../geom'

export interface OffsetResult { loop?: Loop; error?: string }

/** No segment of an offset loop may be shorter than this (inches). */
export const MIN_SEG = 2e-4
/** Input edges shorter than this are dropped before offsetting. */
export const DROP_EDGE = 1e-5
/** Left turns below this (radians) are mitred instead of rounded. */
export const MITER_TURN = 0.05
/** validateOffset: the path may come no nearer than d - NEAR_TOL to the source... */
export const NEAR_TOL = 5e-4
/** ...and no point of it may be farther than d + FAR_TOL from the source. */
export const FAR_TOL = 1.5e-3

const TAU = Math.PI * 2
const mod = (a: number) => ((a % TAU) + TAU) % TAU

const TOO_SMALL = 'Feature too small for this tool'

// ---------------------------------------------------------------------------------------------- intersections

interface Carrier { kind: 'line' | 'arc'; p: V; u: V; c: V; r: number }

function carrierOf(s: Seg): Carrier {
  if (s.kind === 'line') return { kind: 'line', p: s.a, u: unit(sub(s.b, s.a)), c: s.a, r: 0 }
  return { kind: 'arc', p: s.a, u: v(0, 0), c: s.c, r: s.r }
}

/** Intersections of the full carriers (infinite line / whole circle). */
function intersectCarriers(A: Carrier, B: Carrier): V[] {
  if (A.kind === 'line' && B.kind === 'line') {
    const den = cross(A.u, B.u)
    if (Math.abs(den) < 1e-12) return []
    const t = cross(sub(B.p, A.p), B.u) / den
    return [add(A.p, mul(A.u, t))]
  }
  if (A.kind === 'arc' && B.kind === 'line') return intersectCarriers(B, A)
  if (A.kind === 'line') {
    const f = sub(A.p, B.c)
    const b = dot(f, A.u), c = dot(f, f) - B.r * B.r
    const disc = b * b - c
    if (disc < 0) return []
    const s = Math.sqrt(disc)
    return [add(A.p, mul(A.u, -b - s)), add(A.p, mul(A.u, -b + s))]
  }
  const d = dist(A.c, B.c)
  if (d < 1e-12 || d > A.r + B.r + 1e-12 || d < Math.abs(A.r - B.r) - 1e-12) return []
  const a = (A.r * A.r - B.r * B.r + d * d) / (2 * d)
  const h = Math.sqrt(Math.max(0, A.r * A.r - a * a))
  const dir = unit(sub(B.c, A.c))
  const m = add(A.c, mul(dir, a))
  const n = v(-dir.y, dir.x)
  return [add(m, mul(n, h)), add(m, mul(n, -h))]
}

/** Is point p (known to be on the carrier of s) within the segment? */
function onSeg(s: Seg, p: V, tol = 1e-9): boolean {
  if (s.kind === 'line') {
    const d = sub(s.b, s.a), L = dot(d, d)
    const t = dot(sub(p, s.a), d) / (L || 1)
    const lt = tol / Math.sqrt(L || 1)
    return t >= -lt && t <= 1 + lt
  }
  if (isFullCircle(s)) return true
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const ap = Math.atan2(p.y - s.c.y, p.x - s.c.x)
  const rel = s.ccw ? mod(ap - a0) : mod(a0 - ap)
  const at = tol / Math.max(s.r, 1e-12)
  return rel <= arcSweep(s) + at || rel >= TAU - at
}

function ptSeg(p: V, s: Seg): number {
  if (s.kind === 'line') {
    const d = sub(s.b, s.a), L = dot(d, d)
    const t = L < 1e-24 ? 0 : Math.max(0, Math.min(1, dot(sub(p, s.a), d) / L))
    return dist(p, add(s.a, mul(d, t)))
  }
  if (onSeg(s, add(s.c, mul(unit(sub(p, s.c)), s.r)), 0)) return Math.abs(dist(p, s.c) - s.r)
  return Math.min(dist(p, s.a), dist(p, s.b))
}

/** Exact minimum distance between two segments. */
function segSegDist(A: Seg, B: Seg): number {
  for (const x of intersectCarriers(carrierOf(A), carrierOf(B))) if (onSeg(A, x) && onSeg(B, x)) return 0
  let best = Math.min(ptSeg(A.a, B), ptSeg(A.b, B), ptSeg(B.a, A), ptSeg(B.b, A))
  // interior critical points: arc points along the common normal
  const crit = (P: Seg, Q: Seg) => {
    if (P.kind !== 'arc') return
    const dirs: V[] = []
    if (Q.kind === 'line') { const u = unit(sub(Q.b, Q.a)); dirs.push(v(-u.y, u.x), v(u.y, -u.x)) }
    else if (dist(P.c, Q.c) > 1e-12) { const u = unit(sub(Q.c, P.c)); dirs.push(u, mul(u, -1)) }
    for (const u of dirs) {
      const p = add(P.c, mul(u, P.r))
      if (onSeg(P, p, 0)) best = Math.min(best, ptSeg(p, Q))
    }
  }
  crit(A, B); crit(B, A)
  return best
}

type BBox = { minx: number; miny: number; maxx: number; maxy: number }
function segBox(s: Seg): BBox {
  if (s.kind === 'line') return { minx: Math.min(s.a.x, s.b.x), miny: Math.min(s.a.y, s.b.y), maxx: Math.max(s.a.x, s.b.x), maxy: Math.max(s.a.y, s.b.y) }
  return loopBBox([s])
}
const boxGap = (a: BBox, b: BBox) => Math.hypot(Math.max(0, a.minx - b.maxx, b.minx - a.maxx), Math.max(0, a.miny - b.maxy, b.miny - a.maxy))
const ptBoxGap = (p: V, b: BBox) => Math.hypot(Math.max(0, b.minx - p.x, p.x - b.maxx), Math.max(0, b.miny - p.y, p.y - b.maxy))

/** Uniform grid over segment boxes: nearest-distance queries within a search radius. */
class SegIndex {
  private cells = new Map<number, number[]>()
  private boxes: BBox[]
  constructor(private segs: Seg[], private cell: number) {
    this.boxes = segs.map(segBox)
    this.boxes.forEach((b, i) => {
      for (let x = Math.floor(b.minx / cell); x <= Math.floor(b.maxx / cell); x++)
        for (let y = Math.floor(b.miny / cell); y <= Math.floor(b.maxy / cell); y++) {
          const k = x * 1000003 + y
          const l = this.cells.get(k)
          if (l) l.push(i); else this.cells.set(k, [i])
        }
    })
  }
  /** Indices of segments whose boxes come within `reach` of box b. */
  candidates(b: BBox, reach: number): number[] {
    const c = this.cell
    const out = new Set<number>()
    for (let x = Math.floor((b.minx - reach) / c); x <= Math.floor((b.maxx + reach) / c); x++)
      for (let y = Math.floor((b.miny - reach) / c); y <= Math.floor((b.maxy + reach) / c); y++) {
        const l = this.cells.get(x * 1000003 + y)
        if (l) for (const i of l) if (!out.has(i) && boxGap(b, this.boxes[i]) <= reach) out.add(i)
      }
    return [...out]
  }
  box(i: number) { return this.boxes[i] }
  /** Distance from p to the nearest segment, or Infinity when none is within `reach`. */
  nearest(p: V, reach: number): number {
    let best = Infinity
    const c = this.cell
    const seen = new Set<number>()
    for (let x = Math.floor((p.x - reach) / c); x <= Math.floor((p.x + reach) / c); x++)
      for (let y = Math.floor((p.y - reach) / c); y <= Math.floor((p.y + reach) / c); y++) {
        const l = this.cells.get(x * 1000003 + y)
        if (l) for (const i of l) {
          if (seen.has(i)) continue
          seen.add(i)
          if (ptBoxGap(p, this.boxes[i]) >= Math.min(best, reach + 1e-12)) continue
          best = Math.min(best, ptSeg(p, this.segs[i]))
        }
      }
    return best <= reach ? best : Infinity
  }
}

// ---------------------------------------------------------------------------------------------- validation

/**
 * Check that `off` is a clean offset of `src` by d (to the right of travel). Returns undefined when it is, or the
 * reason it must be refused. Rejects when unsure: open loops, segments shorter than MIN_SEG, arcs whose ends round
 * to the same 4-decimal point, self-intersection / touching / hairpins, any point nearer than d - NEAR_TOL to the
 * source or farther than d + FAR_TOL from it, and a signed area that did not grow.
 */
export function validateOffset(source: Loop, off: Loop, d: number): string | undefined {
  if (!off.length) return 'empty offset'
  // in a loop of several segments an arc whose ends coincide is a near-zero arc, not a full circle
  const src: Loop = source.length > 1 ? source.map((s): Seg => isFullCircle(s) ? { kind: 'line', a: s.a, b: s.b } : s) : source
  const m = off.length
  const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4)
  if (m === 1) {
    if (!isFullCircle(off[0])) return 'offset is not closed'
  } else {
    for (let i = 0; i < m; i++) {
      const s = off[i], n = off[(i + 1) % m]
      if (dist(s.b, n.a) > 1e-9) return 'offset is not closed'
      if (segLength(s) < MIN_SEG) return `offset has a segment shorter than ${MIN_SEG}"`
      if (s.kind === 'arc') {
        if (isFullCircle(s)) return 'offset has a full circle inside a longer loop'
        if (f4(s.a.x) === f4(s.b.x) && f4(s.a.y) === f4(s.b.y)) return 'offset has an arc whose ends round to the same point'
        if (Math.abs(dist(s.a, s.c) - s.r) > 1.5e-4 || Math.abs(dist(s.b, s.c) - s.r) > 1.5e-4) return 'offset arc endpoints are off their circle'
      }
      // hairpin: the path doubles back on itself at a joint
      if (dot(endTangent(s), startTangent(n)) < -0.999) return `${TOO_SMALL}: the offset path doubles back (hairpin).`
    }
  }
  const cellSize = Math.max(2 * d, 0.05)
  const offIdx = new SegIndex(off, cellSize)
  const srcIdx = new SegIndex(src, cellSize)

  // simple: no two segments cross or touch, except neighbours at their shared end
  for (let i = 0; i < m; i++) for (const j of offIdx.candidates(offIdx.box(i), 1e-5)) {
    if (j <= i) continue
    const adj = j === i + 1 || (i === 0 && j === m - 1)
    if (!adj) {
      if (segSegDist(off[i], off[j]) < 1e-5) return `${TOO_SMALL}: the offset path would cross itself (a neck or gap is narrower than the tool).`
      continue
    }
    // neighbours may only meet at their shared end
    const shared = j === i + 1 ? off[i].b : off[j].b
    for (const x of intersectCarriers(carrierOf(off[i]), carrierOf(off[j])))
      if (dist(x, shared) > 1e-6 && onSeg(off[i], x) && onSeg(off[j], x))
        return `${TOO_SMALL}: the offset path would cross itself.`
  }

  // never nearer than d - NEAR_TOL to the source
  for (let i = 0; i < m; i++) for (const k of srcIdx.candidates(offIdx.box(i), d)) {
    const g = segSegDist(off[i], src[k])
    if (g < d - NEAR_TOL) return `${TOO_SMALL}: the tool path would come within ${g.toFixed(4)}" of the wall (needs ${d.toFixed(4)}").`
  }

  // never farther than d + FAR_TOL from the source (catches bridged slots and stray joins)
  const far = d + FAR_TOL
  for (const s of off) {
    const n = Math.max(2, Math.ceil(segLength(s) / 0.01))
    for (let k = 0; k <= n; k++) {
      const p = pointAt(s, k / n)
      if (srcIdx.nearest(p, far) === Infinity) return `${TOO_SMALL}: the tool path strays more than ${far.toFixed(4)}" from the wall (a slot or notch is narrower than the tool).`
    }
  }

  // Every point of the source is touched by the tool (within d + COVER_TOL of the path), except the normal
  // remnant in a concave corner. Anything else is a slot / notch the path bridges instead of entering.
  if (src.length > 1) {
    const zones = remnantZones(src, d)
    const cover = d + COVER_TOL
    for (const s of src) {
      const n = Math.max(1, Math.ceil(segLength(s) / 0.005))
      for (let k = 0; k <= n; k++) {
        const p = pointAt(s, k / n)
        if (offIdx.nearest(p, cover) !== Infinity) continue
        if (zones.some((z) => dist(p, z.c) <= z.R)) continue
        return `${TOO_SMALL}: the tool cannot reach into a slot or notch at (${p.x.toFixed(3)}, ${p.y.toFixed(3)}) (narrower than the tool).`
      }
    }
  }

  const a0 = polyArea(sampleLoop(src, 1e-4)), a1 = polyArea(sampleLoop(off, 1e-4))
  if (Math.sign(a1) !== Math.sign(a0) || !(a1 > a0)) return `${TOO_SMALL}: the offset loop collapsed or turned inside out.`
  return undefined
}

/** A skipped concave stretch whose total turn is within this of a U turn (walls facing each other) is a slot. */
export const SLOT_TURN = 0.35

/** Source points farther than this beyond d from the path must lie in a concave-corner remnant zone. */
export const COVER_TOL = 2e-3

/**
 * Remnant zones (offset to the right by d): ground the tool cannot reach in a concave corner. A corner is any
 * window of the source starting at a joint and running at most 2d further along it (several joints, short
 * segments, arcs, or a smooth curve tighter than the tool), judged by its total turn T about the virtual corner
 * where the window's end tangents meet: a disc of radius d / tan(theta/2) + 0.02, theta = pi - |T|. A U turn
 * (theta ~ 0: a slot end, or a slot narrower than the tool) gets no zone.
 */
function remnantZones(src: Loop, d: number): { c: V; R: number }[] {
  const zones: { c: V; R: number }[] = []
  const n = src.length
  const turns = src.map((_, i) => { const t1 = endTangent(src[i]), t2 = startTangent(src[(i + 1) % n]); return Math.atan2(cross(t1, t2), dot(t1, t2)) })
  const sweeps = src.map((s) => (s.kind === 'arc' ? (s.ccw ? 1 : -1) * arcSweep(s) : 0))
  const lens = src.map(segLength)
  const zone = (inSeg: Seg, outSeg: Seg, T: number) => {
    const theta = Math.PI + T
    if (T > -1e-3 || theta <= 1e-3) return
    const t1 = endTangent(inSeg), t2 = startTangent(outSeg)
    const den = cross(t1, t2)
    let c = inSeg.b
    if (Math.abs(den) > 1e-9) { const t = cross(sub(outSeg.a, inSeg.b), t2) / den; c = add(inSeg.b, mul(t1, t)) }
    zones.push({ c, R: d / Math.tan(theta / 2) + 0.02 })
  }
  for (let i = 0; i < n; i++) {
    let T = turns[i], j = (i + 1) % n, run = 0
    zone(src[i], src[j], T)
    for (let g = 0; g < n - 2 && run + lens[j] <= 2 * d; g++) {
      T += sweeps[j] + turns[j]
      run += lens[j]
      j = (j + 1) % n
      zone(src[i], src[j], T)
    }
    // a concave arc on its own (window inside the arc)
    const s = src[i]
    if (s.kind === 'arc' && !s.ccw && s.r < d) zone({ kind: 'line', a: sub(s.a, startTangent(s)), b: s.a }, { kind: 'line', a: s.b, b: add(s.b, endTangent(s)) }, -arcSweep(s))
  }
  return zones
}

function pointAt(s: Seg, t: number): V {
  if (s.kind === 'line') return add(s.a, mul(sub(s.b, s.a), t))
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const ang = a0 + (s.ccw ? 1 : -1) * arcSweep(s) * t
  return v(s.c.x + s.r * Math.cos(ang), s.c.y + s.r * Math.sin(ang))
}

// ---------------------------------------------------------------------------------------------- construction

/** Raw offset of one source segment. A concave arc smaller than d inverts: it becomes a reversed chord that the
 *  global trim removes (it is nearer than d to the source), so its neighbours end up joined at their crossing. */
function rawOffset(s: Seg, d: number): Seg | null {
  if (s.kind === 'line') {
    const u = unit(sub(s.b, s.a))
    const n = v(u.y, -u.x)
    return { kind: 'line', a: add(s.a, mul(n, d)), b: add(s.b, mul(n, d)) }
  }
  const r = s.ccw ? s.r + d : s.r - d
  const k = r / s.r
  const a = add(s.c, mul(sub(s.a, s.c), k)), b = add(s.c, mul(sub(s.b, s.c), k))
  if (r > 1e-6) return { kind: 'arc', a, b, c: s.c, r, ccw: s.ccw }
  return dist(a, b) > 1e-9 ? { kind: 'line', a, b } : null
}

export function offsetRight(loop: Loop, d: number): OffsetResult {
  if (!loop.length) return { error: 'Empty loop.' }
  if (!(d >= 0)) return { error: 'Negative offsets are not supported.' }

  // Single full circle.
  if (loop.length === 1) {
    const s = loop[0]
    if (!isFullCircle(s) || s.kind !== 'arc') return { error: 'Loop is not closed.' }
    const r = s.ccw ? s.r + d : s.r - d
    if (r < MIN_SEG) return { error: `${TOO_SMALL} (hole Ø${(2 * s.r).toFixed(4)}" is not larger than the tool).` }
    const a = add(s.c, mul(sub(s.a, s.c), r / s.r))
    return { loop: [{ kind: 'arc', a, b: a, c: s.c, r, ccw: s.ccw }] }
  }
  for (let i = 0; i < loop.length; i++)
    if (dist(loop[i].b, loop[(i + 1) % loop.length].a) > 2e-5) return { error: 'Loop is not closed.' }

  // Drop near-zero input edges. (In a loop of several segments an arc whose ends coincide is a near-zero arc,
  // not a full circle.)
  const src = simplifyLines(loop.filter((s) => !isFullCircle(s) && segLength(s) >= DROP_EDGE))
  if (src.length < 2) return { error: `${TOO_SMALL} (degenerate loop).` }
  const n = src.length

  // Raw offsets, then join each to the next in loop order. A join only ever trims within the current extents,
  // so nothing flips: whatever is wrong locally is removed by the global trim below.
  const raw = src.map((s) => rawOffset(s, d))
  let idx = raw.map((_, i) => i).filter((i) => raw[i])
  idx = dropConsumed(raw, idx, d)
  if (idx.length < 2) return { error: `${TOO_SMALL} (the feature collapses at this tool size).` }
  const cur: Seg[] = idx.map((i) => ({ ...raw[i]! }) as Seg)
  const after: (Seg | null)[] = cur.map(() => null) // connector after element k
  const m = cur.length
  for (let k = 0; k < m; k++) {
    const A = cur[k], B = cur[(k + 1) % m]
    const iA = idx[k], iB = idx[(k + 1) % m]
    if (dist(A.b, B.a) < 1e-9) { B.a = A.b; continue }
    const mid = mul(add(A.b, B.a), 0.5)
    const xs = intersectCarriers(carrierOf(A), carrierOf(B)).filter((x) => onSeg(A, x) && onSeg(B, x))
    if (xs.length) {
      xs.sort((p, q) => dist(p, mid) - dist(q, mid))
      A.b = xs[0]; B.a = xs[0]
      continue
    }
    // turn between the source segments (across any dropped / vanished ones)
    const t1 = endTangent(src[iA]), t2 = startTangent(src[(iA + 1) % n])
    const adjacent = (iA + 1) % n === iB
    const turn = Math.atan2(cross(t1, t2), dot(t1, t2))
    const gap = dist(A.b, B.a)
    if (adjacent && turn > 0) {
      if (turn < MITER_TURN) {
        // near-tangent left turn: mitre (extend both to their crossing) when it is close by
        const near = intersectCarriers(carrierOf(A), carrierOf(B)).filter((p) => dist(p, mid) < 4 * d * Math.tan(turn) + 1e-6)
        if (near.length) { near.sort((p, q) => dist(p, mid) - dist(q, mid)); A.b = near[0]; B.a = near[0]; continue }
      }
      if (gap < MIN_SEG) { after[k] = { kind: 'line', a: A.b, b: B.a }; continue } // merged away after the trim
      const vtx = mul(add(src[iA].b, src[(iA + 1) % n].a), 0.5)
      after[k] = { kind: 'arc', a: A.b, b: B.a, c: vtx, r: d, ccw: true }
      continue
    }
    after[k] = { kind: 'line', a: A.b, b: B.a } // connector; removed by the global trim if it is invalid
  }
  let out: Seg[] = []
  const tags: Tag[] = []
  for (let k = 0; k < m; k++) {
    const s = cur[k]
    // the closing join may have moved the first element's start
    if (segLength(s) > 1e-9 && !(s.kind === 'arc' && dist(s.a, s.b) < 1e-9)) { out.push(s); tags.push({ fill: s.kind === 'arc' && s.ccw, i: idx[k] }) }
    const f = after[k]
    if (f) { out.push({ ...f, a: s.b, b: cur[(k + 1) % m].a } as Seg); tags.push({ fill: f.kind === 'arc', i: idx[k], corner: true }) }
  }
  // make the loop exactly closed
  for (let k = 0; k < out.length; k++) out[k] = { ...out[k], a: out[(k - 1 + out.length) % out.length].b } as Seg
  if (out.length < 2) return { error: `${TOO_SMALL} (the feature collapses at this tool size).` }
  // Global trim: a local construction cannot see crossings between segments that are not neighbours (a V valley
  // that swallows a whole corner, a neck). Split at every crossing, drop the pieces that come nearer than d to the
  // source and re-link the rest. More than one loop left = the true offset is several loops: refuse.
  const trimmed = globalTrim(src, out, tags, d)
  if (typeof trimmed === 'string') return { error: trimmed }
  out = trimmed.segs
  // Slots are refused, not bridged. Where the rounds of two different convex corners (corner fills or convex
  // arcs of the source) meet, the concave stretch of the source between them is skipped. That is the normal
  // inside-corner remnant when the stretch turns less than a U (checked by validateOffset's remnant zones), a
  // sliver when it stays within 0.002" of the line between the corners, and otherwise a slot / notch whose
  // walls face each other: refused.
  const turnAt = (i: number) => { const t1 = endTangent(src[i]), t2 = startTangent(src[(i + 1) % n]); return Math.atan2(cross(t1, t2), dot(t1, t2)) }
  for (const j of trimmed.junctions) {
    if (!j.a.fill || !j.b.fill || j.a.i === j.b.i) continue
    // the skipped stretch runs from the end of the first convex element to the start of the second
    const bFill = !!j.b.corner
    const va = src[j.a.i].b, vb = bFill ? src[j.b.i].b : src[j.b.i].a
    const first = (j.a.i + 1) % n, stop = bFill ? (j.b.i + 1) % n : j.b.i
    let dev = 0, T = 0
    for (let q = first, g = 0; q !== stop && g < n; q = (q + 1) % n, g++) {
      const sq = src[q]
      for (let t = 0; t <= 8; t++) dev = Math.max(dev, ptSeg(pointAt(sq, t / 8), { kind: 'line', a: va, b: vb }))
      if (sq.kind === 'arc') T += sq.ccw ? arcSweep(sq) : -arcSweep(sq)
      const tq = turnAt(q)
      if ((q + 1) % n !== stop || tq < 0) T += tq
    }
    const tIn = turnAt((first - 1 + n) % n)
    if (tIn < 0) T += tIn
    if (dev > 0.002 && T < -(Math.PI - SLOT_TURN))
      return { error: `${TOO_SMALL}: a slot or notch is narrower than the tool (its opening is ${dist(va, vb).toFixed(4)}").` }
  }

  // Merge segments shorter than MIN_SEG: neighbours meet at its midpoint (moves the path by < MIN_SEG / 2 per
  // joint; validateOffset re-checks the distance bounds afterwards). Linear passes, so dense spline-flattened
  // outlines stay fast.
  out = mergeShort(out)

  const bad = validateOffset(loop, out, d)
  if (bad) return { error: bad.startsWith(TOO_SMALL) ? bad : `Offset check failed: ${bad}.` }
  return { loop: out }
}


/**
 * Short straight offsets swallowed by a concave (right-turn) corner: trimmed at both ends by their neighbours'
 * crossings they would run backwards. Drop them (worst first) so the neighbours meet directly; otherwise the
 * sequential join would leave a zig-zag that the global trim cannot see (overlaps are not crossings).
 */
function dropConsumed(raw: (Seg | null)[], idx: number[], d: number): number[] {
  let ids = [...idx]
  for (let guard = 0; guard < idx.length && ids.length > 2; guard++) {
    const m = ids.length
    const joint: (V | null)[] = new Array(m).fill(null)
    for (let k = 0; k < m; k++) {
      const A = raw[ids[k]]!, B = raw[ids[(k + 1) % m]]!
      if (dist(A.b, B.a) < 1e-9 || cross(endTangent(A), startTangent(B)) >= 0) continue
      const mid = mul(add(A.b, B.a), 0.5)
      const xs = intersectCarriers(carrierOf(A), carrierOf(B)).filter((x) => dist(x, mid) < d)
      if (!xs.length) continue
      xs.sort((p, q) => dist(p, mid) - dist(q, mid))
      joint[k] = xs[0]
    }
    let worst = -1, wv = 0
    for (let k = 0; k < m; k++) {
      const e = raw[ids[k]]!
      if (e.kind !== 'line' || segLength(e) >= d) continue
      const a = joint[(k - 1 + m) % m] ?? e.a, b = joint[k] ?? e.b
      const ex = dot(sub(b, a), unit(sub(e.b, e.a)))
      if (ex < 0 && ex < wv) { wv = ex; worst = k }
    }
    if (worst < 0) break
    ids = ids.filter((_, k) => k !== worst)
  }
  return ids
}

/** Runs of straight segments that stay within this of one chord are offset as that one chord. */
export const SIMPLIFY_TOL = 5e-6

/**
 * Greedy chord simplification of runs of LINE segments (spline / ellipse edges flattened by the importer into
 * thousands of short lines): every dropped vertex is within SIMPLIFY_TOL of the chord that replaces it, so the
 * geometry moves by at most that. Far fewer, longer segments make the offset fast and free of zig-zags.
 */
export function simplifyLines(segs: Seg[]): Seg[] {
  const n = segs.length
  if (n < 4) return segs
  // start at a non-line segment or a sharp corner so runs do not wrap
  let start = segs.findIndex((s) => s.kind === 'arc')
  if (start < 0) start = 0
  const order = Array.from({ length: n }, (_, k) => segs[(start + k) % n])
  const out: Seg[] = []
  let i = 0
  while (i < n) {
    const s = order[i]
    if (s.kind !== 'line') { out.push(s); i++; continue }
    let j = i // extend the chord order[i].a -> order[j].b as far as it stays within tolerance
    for (let k = i + 1; k < n && order[k].kind === 'line'; k++) {
      const a = s.a, b = order[k].b
      const L = dist(a, b)
      if (L < 1e-12) break
      let okk = true
      for (let q = i; q < k; q++) {
        const p = order[q].b
        if (Math.abs(cross(sub(b, a), sub(p, a))) / L > SIMPLIFY_TOL || dot(sub(p, a), sub(b, a)) < 0 || dot(sub(p, b), sub(a, b)) < 0) { okk = false; break }
      }
      if (!okk) break
      j = k
      if (k - i > 400) break
    }
    out.push(j === i ? s : { kind: 'line', a: s.a, b: order[j].b })
    i = j + 1
  }
  return out.length >= 2 ? out : segs
}

function mergeShort(segs: Seg[]): Seg[] {
  let out = segs
  for (let pass = 0; pass < 6 && out.length > 2; pass++) {
    if (!out.some((s) => segLength(s) < MIN_SEG)) break
    const res: Seg[] = []
    let carry: V | null = null
    for (const s0 of out) {
      const s: Seg = carry ? ({ ...s0, a: carry } as Seg) : s0
      carry = null
      if (res.length && segLength(s) < MIN_SEG) {
        const mid: V = s.kind === 'line' ? mul(add(s.a, s.b), 0.5) : pointAt(s, 0.5)
        res[res.length - 1] = { ...res[res.length - 1], b: mid } as Seg
        carry = mid
        continue
      }
      res.push(s)
    }
    if (carry) res[0] = { ...res[0], a: carry } as Seg
    // a short first segment: fold it into the last one
    if (res.length > 2 && segLength(res[0]) < MIN_SEG) {
      const f = res[0]
      const mid = f.kind === 'line' ? mul(add(f.a, f.b), 0.5) : pointAt(f, 0.5)
      res.shift()
      res[res.length - 1] = { ...res[res.length - 1], b: mid } as Seg
      res[0] = { ...res[0], a: mid } as Seg
    }
    // exact closure
    for (let k = 0; k < res.length; k++) res[k] = { ...res[k], a: res[(k - 1 + res.length) % res.length].b } as Seg
    out = res
  }
  return out
}

// ---------------------------------------------------------------------------------------------- global trim

function splitSeg(s: Seg, a: V, b: V): Seg {
  return s.kind === 'line' ? { kind: 'line', a, b } : { kind: 'arc', a, b, c: s.c, r: s.r, ccw: s.ccw }
}

/** Position of p along s (0..1 for lines; 0..sweep for arcs). */
function paramOn(s: Seg, p: V): number {
  if (s.kind === 'line') { const d = sub(s.b, s.a); return dot(sub(p, s.a), d) / (dot(d, d) || 1) }
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const ap = Math.atan2(p.y - s.c.y, p.x - s.c.x)
  const rel = s.ccw ? mod(ap - a0) : mod(a0 - ap)
  return rel > TAU - 1e-9 ? 0 : rel
}

interface Tag { fill: boolean; i: number; corner?: boolean }
interface Junction { a: Tag; b: Tag; at: V }

function globalTrim(src: Loop, out: Seg[], tags: Tag[], d: number): { segs: Seg[]; junctions: Junction[] } | string {
  const m = out.length
  if (m < 2) return { segs: out, junctions: [] }
  const cellSize = Math.max(2 * d, 0.05)
  const outIdx = new SegIndex(out, cellSize)
  const splits: { t: number; p: V }[][] = out.map(() => [])
  let any = false
  for (let i = 0; i < m; i++) for (const j of outIdx.candidates(outIdx.box(i), 1e-7)) {
    if (j <= i) continue
    const adjNext = j === i + 1, adjPrev = i === 0 && j === m - 1
    for (const x of intersectCarriers(carrierOf(out[i]), carrierOf(out[j]))) {
      if (!onSeg(out[i], x, 1e-9) || !onSeg(out[j], x, 1e-9)) continue
      if (adjNext && dist(x, out[i].b) < 1e-7) continue
      if (adjPrev && dist(x, out[i].a) < 1e-7) continue
      splits[i].push({ t: paramOn(out[i], x), p: x })
      splits[j].push({ t: paramOn(out[j], x), p: x })
      any = true
    }
  }
  if (!any) return { segs: out, junctions: [] }

  // Walk the loop, cutting it into pieces at the crossing nodes.
  interface Piece { segs: Seg[]; tags: Tag[]; start: V; end: V; ok: boolean; used: boolean; ord: number }
  const subs: { seg: Seg; tag: Tag; nodeAtEnd: boolean }[] = []
  for (let i = 0; i < m; i++) {
    const s = out[i]
    const sp = splits[i].sort((a, b) => a.t - b.t)
    let from = s.a
    for (const q of sp) {
      if (dist(q.p, from) > 1e-9) subs.push({ seg: splitSeg(s, from, q.p), tag: tags[i], nodeAtEnd: true })
      else if (subs.length) subs[subs.length - 1].nodeAtEnd = true
      from = q.p
    }
    if (dist(from, s.b) > 1e-9) subs.push({ seg: splitSeg(s, from, s.b), tag: tags[i], nodeAtEnd: false })
    else if (sp.length && subs.length) subs[subs.length - 1].nodeAtEnd = true
  }
  const first = subs.findIndex((x) => x.nodeAtEnd)
  if (first < 0) return { segs: out, junctions: [] }
  const pieces: Piece[] = []
  let cur: Seg[] = [], curT: Tag[] = []
  for (let k = 1; k <= subs.length; k++) {
    const x = subs[(first + k) % subs.length]
    cur.push(x.seg); curT.push(x.tag)
    if (x.nodeAtEnd) {
      pieces.push({ segs: cur, tags: curT, start: cur[0].a, end: cur[cur.length - 1].b, ok: true, used: false, ord: pieces.length })
      cur = []; curT = []
    }
  }
  // A piece is kept only if no part of it comes nearer than d to the source (exact segment distances).
  const srcIdx = new SegIndex(src, cellSize)
  const clear = (s: Seg) => {
    for (const q of srcIdx.candidates(segBox(s), d)) if (segSegDist(s, src[q]) < d - 1e-5) return false
    return true
  }
  for (const pc of pieces) pc.ok = pc.segs.every(clear)

  // Re-link the kept pieces at the nodes. Where two kept pieces leave one node (the path touches itself), keep
  // following the original order; validateOffset then refuses a loop that touches itself.
  const loops: Seg[][] = []
  const junctions: Junction[] = []
  for (const startPc of pieces) {
    if (!startPc.ok || startPc.used) continue
    const segs: Seg[] = []
    let pc: Piece = startPc
    for (;;) {
      pc.used = true
      segs.push(...pc.segs)
      const end: V = pc.end
      const next = pieces.filter((q) => q.ok && dist(q.start, end) < 1e-7 && (!q.used || q === startPc))
      if (!next.length) return `${TOO_SMALL}: the offset path does not close after trimming.`
      const succ = pieces[(pc.ord + 1) % pieces.length]
      const nx = next.includes(succ) ? succ : next[0]
      if (nx !== succ) junctions.push({ a: pc.tags[pc.tags.length - 1], b: nx.tags[0], at: end })
      pc = nx
      if (pc === startPc) break
      if (pc.used) return `${TOO_SMALL}: the offset path does not close after trimming.`
    }
    loops.push(segs)
  }
  if (loops.length === 0) return `${TOO_SMALL} (the feature collapses at this tool size).`
  if (loops.length > 1) return `${TOO_SMALL}: the tool path would split into ${loops.length} separate loops (a neck or gap is narrower than the tool).`
  // keep the exact shared endpoints
  const res = loops[0]
  for (let k = 0; k < res.length; k++) res[k] = { ...res[k], a: k === 0 ? res[res.length - 1].b : res[k - 1].b } as Seg
  return { segs: res, junctions }
}
