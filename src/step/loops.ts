// Exact 2D checks on boundary loops made of lines and arcs: signed area, crossings and touching.

import { Arc, arcSweep, isFullCircle, Line, Loop, pointInPoly, sampleLoop, Seg, V } from '../geom'

const TAU = Math.PI * 2
/** Two boundaries closer than this are touching. */
export const TOUCH_TOL = 1e-7

const mod = (a: number) => ((a % TAU) + TAU) % TAU

/** Exact signed area (CCW positive) of a closed loop of lines and arcs. */
export function loopArea(loop: Loop): number {
  let A = 0
  for (const s of loop) {
    A += (s.a.x * s.b.y - s.b.x * s.a.y) / 2
    if (s.kind === 'arc') {
      const th = arcSweep(s)
      A += ((s.ccw ? 1 : -1) * s.r * s.r * (th - Math.sin(th))) / 2
    }
  }
  return A
}

export interface Box { x0: number; y0: number; x1: number; y1: number }
export function segBox(s: Seg): Box {
  if (s.kind === 'line')
    return { x0: Math.min(s.a.x, s.b.x), y0: Math.min(s.a.y, s.b.y), x1: Math.max(s.a.x, s.b.x), y1: Math.max(s.a.y, s.b.y) }
  return { x0: s.c.x - s.r, y0: s.c.y - s.r, x1: s.c.x + s.r, y1: s.c.y + s.r }
}

function onArc(s: Arc, p: V, tol = TOUCH_TOL): boolean {
  if (isFullCircle(s)) return true
  if (Math.hypot(p.x - s.a.x, p.y - s.a.y) <= tol || Math.hypot(p.x - s.b.x, p.y - s.b.y) <= tol) return true
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const ap = Math.atan2(p.y - s.c.y, p.x - s.c.x)
  const d = s.ccw ? mod(ap - a0) : mod(a0 - ap)
  const tolA = tol / Math.max(s.r, 1e-12)
  return d <= arcSweep(s) + tolA
}

function arcMid(s: Arc): V {
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const t = a0 + ((s.ccw ? 1 : -1) * arcSweep(s)) / 2
  return { x: s.c.x + s.r * Math.cos(t), y: s.c.y + s.r * Math.sin(t) }
}

function lineLine(p: Line, q: Line): V[] {
  const dx = p.b.x - p.a.x, dy = p.b.y - p.a.y
  const ex = q.b.x - q.a.x, ey = q.b.y - q.a.y
  const L1 = Math.hypot(dx, dy), L2 = Math.hypot(ex, ey)
  if (L1 < 1e-15 || L2 < 1e-15) return []
  const den = dx * ey - dy * ex
  const wx = q.a.x - p.a.x, wy = q.a.y - p.a.y
  if (Math.abs(den) <= 1e-12 * L1 * L2) {
    // parallel
    if (Math.abs(dx * wy - dy * wx) / L1 > TOUCH_TOL) return []
    const t0 = (wx * dx + wy * dy) / (L1 * L1)
    const t1 = ((q.b.x - p.a.x) * dx + (q.b.y - p.a.y) * dy) / (L1 * L1)
    const lo = Math.max(0, Math.min(t0, t1)), hi = Math.min(1, Math.max(t0, t1))
    const e = TOUCH_TOL / L1
    if (hi < lo - e) return []
    const at = (t: number): V => ({ x: p.a.x + dx * t, y: p.a.y + dy * t })
    return hi - lo > e ? [at(lo), at(hi), at((lo + hi) / 2)] : [at((lo + hi) / 2)]
  }
  const t = (wx * ey - wy * ex) / den
  const u = (wx * dy - wy * dx) / den
  const e1 = TOUCH_TOL / L1, e2 = TOUCH_TOL / L2
  if (t < -e1 || t > 1 + e1 || u < -e2 || u > 1 + e2) return []
  return [{ x: p.a.x + dx * t, y: p.a.y + dy * t }]
}

function lineArc(p: Line, s: Arc): V[] {
  const dx = p.b.x - p.a.x, dy = p.b.y - p.a.y
  const L = Math.hypot(dx, dy)
  if (L < 1e-15) return []
  const ux = dx / L, uy = dy / L
  const t0 = (s.c.x - p.a.x) * ux + (s.c.y - p.a.y) * uy // foot of the perpendicular
  const h = Math.abs((s.c.x - p.a.x) * uy - (s.c.y - p.a.y) * ux)
  if (h > s.r + TOUCH_TOL) return []
  const ts = h >= s.r - TOUCH_TOL ? [t0] : [t0 - Math.sqrt(s.r * s.r - h * h), t0 + Math.sqrt(s.r * s.r - h * h)]
  const out: V[] = []
  for (const t of ts) {
    if (t < -TOUCH_TOL || t > L + TOUCH_TOL) continue
    const q = { x: p.a.x + ux * t, y: p.a.y + uy * t }
    if (onArc(s, q)) out.push(q)
  }
  return out
}

function arcArc(s: Arc, q: Arc): V[] {
  const dx = q.c.x - s.c.x, dy = q.c.y - s.c.y
  const d = Math.hypot(dx, dy)
  if (d < 1e-12) {
    if (Math.abs(s.r - q.r) > TOUCH_TOL) return []
    // same circle: shared points are end points and possibly whole stretches
    const out: V[] = []
    for (const p of [q.a, q.b]) if (onArc(s, p)) out.push(p)
    for (const p of [s.a, s.b]) if (onArc(q, p)) out.push(p)
    const m1 = arcMid(q), m2 = arcMid(s)
    if (onArc(s, m1)) out.push(m1)
    if (onArc(q, m2)) out.push(m2)
    if (isFullCircle(s) || isFullCircle(q)) out.push(isFullCircle(s) ? m1 : m2)
    return out
  }
  if (d > s.r + q.r + TOUCH_TOL || d < Math.abs(s.r - q.r) - TOUCH_TOL) return []
  const a = (d * d + s.r * s.r - q.r * q.r) / (2 * d)
  const h2 = s.r * s.r - a * a
  const h = h2 > 0 ? Math.sqrt(h2) : 0
  const px = s.c.x + (a * dx) / d, py = s.c.y + (a * dy) / d
  const pts = h < TOUCH_TOL ? [{ x: px, y: py }] : [
    { x: px - (h * dy) / d, y: py + (h * dx) / d }, { x: px + (h * dy) / d, y: py - (h * dx) / d },
  ]
  return pts.filter((p) => onArc(s, p) && onArc(q, p))
}

/** All points the two segments share (touching counts; overlaps return several points). */
export function segIntersections(s: Seg, q: Seg): V[] {
  if (s.kind === 'line' && q.kind === 'line') return lineLine(s, q)
  if (s.kind === 'line' && q.kind === 'arc') return lineArc(s, q)
  if (s.kind === 'arc' && q.kind === 'line') return lineArc(q, s)
  return arcArc(s as Arc, q as Arc)
}

const near = (p: V, q: V, tol: number) => Math.hypot(p.x - q.x, p.y - q.y) <= tol

interface Item { s: Seg; box: Box; loop: number; idx: number }

/**
 * Find a point where loops cross or touch: within one loop (apart from the shared end point of neighbouring
 * segments) or between two loops. Returns null when all loops are simple and disjoint.
 */
export function findContact(loops: Loop[]): { at: V; loops: [number, number] } | null {
  const items: Item[] = []
  loops.forEach((l, li) => l.forEach((s, idx) => items.push({ s, box: segBox(s), loop: li, idx })))
  items.sort((p, q) => p.box.x0 - q.box.x0)
  const tolBox = TOUCH_TOL * 2
  for (let i = 0; i < items.length; i++) {
    const A = items[i]
    for (let j = i + 1; j < items.length; j++) {
      const B = items[j]
      if (B.box.x0 > A.box.x1 + tolBox) break
      if (B.box.y0 > A.box.y1 + tolBox || A.box.y0 > B.box.y1 + tolBox) continue
      const pts = segIntersections(A.s, B.s)
      if (!pts.length) continue
      const allowed: V[] = []
      if (A.loop === B.loop) {
        const n = loops[A.loop].length
        const lo = Math.min(A.idx, B.idx), hi = Math.max(A.idx, B.idx)
        if (hi === lo + 1) allowed.push(loops[A.loop][lo].b)
        if (lo === 0 && hi === n - 1) allowed.push(loops[A.loop][hi].b)
      }
      const tolV = 1e-6
      const bad = pts.find((p) => !allowed.some((q) => near(p, q, tolV)))
      if (bad) return { at: bad, loops: [A.loop, B.loop] }
    }
  }
  return null
}

/** A point strictly inside the region bounded by a simple loop (on the material side away from the edge). */
export function insidePoint(loop: Loop): V {
  const poly = sampleLoop(loop, 1e-4)
  // centroid if inside, else midpoint of a horizontal chord through the middle
  let cx = 0, cy = 0
  for (const q of poly) { cx += q.x; cy += q.y }
  const c = { x: cx / poly.length, y: cy / poly.length }
  if (pointInPoly(c, poly)) return c
  const ys = poly.map((q) => q.y)
  const y = (Math.min(...ys) + Math.max(...ys)) / 2 + 1e-7
  const xs: number[] = []
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length]
    if ((a.y > y) !== (b.y > y)) xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
  }
  xs.sort((m, n) => m - n)
  let best = 0, at = c
  for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > best) { best = xs[i + 1] - xs[i]; at = { x: (xs[i] + xs[i + 1]) / 2, y } }
  return at
}

/** Is p inside the region bounded by the loop (sampled finely; p must not be on the boundary)? */
export function insideLoop(p: V, loop: Loop): boolean {
  return pointInPoly(p, sampleLoop(loop, 1e-4))
}
