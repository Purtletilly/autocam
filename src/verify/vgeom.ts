// The verifier's own small geometry kit. Deliberately NOT src/geom.ts (the generator's): a bug there must not
// be able to hide itself by appearing on both sides of the comparison. Only the Loop/Seg *types* are shared,
// because they are the shape of parseStep's output.

import type { Loop, Seg } from '../geom'

export interface P { x: number; y: number }

const TAU = Math.PI * 2
const posMod = (a: number) => ((a % TAU) + TAU) % TAU

/** Full circle: start and end coincide. */
const isFull = (s: Seg) => s.kind === 'arc' && Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) <= 1e-9

/** Signed sweep of a STEP arc (positive = CCW), full circles = +-2pi. */
export function segSweep(s: Seg): number {
  if (s.kind !== 'arc') return 0
  if (isFull(s)) return s.ccw ? TAU : -TAU
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
  return s.ccw ? posMod(a1 - a0) : -posMod(a0 - a1)
}

/** Polyline of one segment without its last point; chord error <= tol. */
function segPoints(s: Seg, tol: number, out: P[]) {
  if (s.kind === 'line') { out.push({ x: s.a.x, y: s.a.y }); return }
  const sw = segSweep(s)
  const r = s.r
  const step = r > tol ? 2 * Math.acos(1 - tol / r) : Math.PI / 2
  const n = Math.max(2, Math.ceil(Math.abs(sw) / step))
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  out.push({ x: s.a.x, y: s.a.y })
  for (let k = 1; k < n; k++) {
    const t = a0 + (sw * k) / n
    out.push({ x: s.c.x + r * Math.cos(t), y: s.c.y + r * Math.sin(t) })
  }
}

/** Closed polygon (no repeated last point) approximating a loop with chord error <= tol. */
export function loopPolygon(loop: Loop, tol = 5e-5): P[] {
  const out: P[] = []
  for (const s of loop) segPoints(s, tol, out)
  return out
}

/** Open polyline of one segment including both ends. */
export function segPolyline(s: Seg, tol = 5e-5): P[] {
  const out: P[] = []
  segPoints(s, tol, out)
  out.push({ x: s.b.x, y: s.b.y })
  return out
}

export function polyArea(p: P[]): number {
  let a = 0
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) a += p[j].x * p[i].y - p[i].x * p[j].y
  return a / 2
}

export function inPoly(x: number, y: number, p: P[]): boolean {
  let inside = false
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[i], b = p[j]
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

export interface Box { minx: number; miny: number; maxx: number; maxy: number }
export const emptyBox = (): Box => ({ minx: Infinity, miny: Infinity, maxx: -Infinity, maxy: -Infinity })
export function growBox(b: Box, x: number, y: number) {
  if (x < b.minx) b.minx = x
  if (x > b.maxx) b.maxx = x
  if (y < b.miny) b.miny = y
  if (y > b.maxy) b.maxy = y
}

/**
 * Exact bounding box of an arc given by centre, radius, start angle and signed sweep:
 * the end points plus every axis extreme (0, 90, 180, 270 degrees) inside the sweep.
 */
export function arcBox(b: Box, cx: number, cy: number, r: number, a0: number, sweep: number) {
  growBox(b, cx + r * Math.cos(a0), cy + r * Math.sin(a0))
  growBox(b, cx + r * Math.cos(a0 + sweep), cy + r * Math.sin(a0 + sweep))
  const lo = Math.min(a0, a0 + sweep), hi = Math.max(a0, a0 + sweep)
  for (let k = Math.ceil(lo / (Math.PI / 2) - 1e-12); k * (Math.PI / 2) <= hi + 1e-12; k++) {
    const q = ((k % 4) + 4) % 4
    growBox(b, cx + (q === 0 ? r : q === 2 ? -r : 0), cy + (q === 1 ? r : q === 3 ? -r : 0))
  }
}

/** Exact bounding box of a loop of lines and arcs. */
export function loopBox(loop: Loop, b: Box = emptyBox()): Box {
  for (const s of loop) {
    if (s.kind === 'line') { growBox(b, s.a.x, s.a.y); growBox(b, s.b.x, s.b.y); continue }
    arcBox(b, s.c.x, s.c.y, s.r, Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x), segSweep(s))
  }
  return b
}

/** Distance from (x, y) to the segment a-b. */
export function distSeg(x: number, y: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((x - ax) * dx + (y - ay) * dy) / l2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(x - (ax + t * dx), y - (ay + t * dy))
}
