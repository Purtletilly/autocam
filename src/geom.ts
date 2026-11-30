// 2D geometry for flat-sheet (2.5D) CAM. All lengths are inches.

export interface V { x: number; y: number }
export interface Line { kind: 'line'; a: V; b: V }
/** a === b means a full circle. */
export interface Arc { kind: 'arc'; a: V; b: V; c: V; r: number; ccw: boolean }
export type Seg = Line | Arc
export type Loop = Seg[]

export const EPS = 1e-6
const TAU = Math.PI * 2

export const v = (x: number, y: number): V => ({ x, y })
export const sub = (p: V, q: V): V => v(p.x - q.x, p.y - q.y)
export const add = (p: V, q: V): V => v(p.x + q.x, p.y + q.y)
export const mul = (p: V, k: number): V => v(p.x * k, p.y * k)
export const dot = (p: V, q: V) => p.x * q.x + p.y * q.y
export const cross = (p: V, q: V) => p.x * q.y - p.y * q.x
export const len = (p: V) => Math.hypot(p.x, p.y)
export const dist = (p: V, q: V) => Math.hypot(p.x - q.x, p.y - q.y)
export const unit = (p: V): V => { const l = len(p); return l < 1e-12 ? v(0, 0) : v(p.x / l, p.y / l) }
export const same = (p: V, q: V, tol = 1e-5) => dist(p, q) <= tol

const mod = (a: number) => ((a % TAU) + TAU) % TAU

export function isFullCircle(s: Seg): boolean {
  return s.kind === 'arc' && same(s.a, s.b)
}

/** Absolute angular sweep of an arc, 0..2π (full circle = 2π). */
export function arcSweep(s: Arc): number {
  if (isFullCircle(s)) return TAU
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
  return s.ccw ? mod(a1 - a0) : mod(a0 - a1)
}

export function segLength(s: Seg): number {
  return s.kind === 'line' ? dist(s.a, s.b) : s.r * arcSweep(s)
}

export function startTangent(s: Seg): V {
  if (s.kind === 'line') return unit(sub(s.b, s.a))
  const rad = sub(s.a, s.c)
  return unit(s.ccw ? v(-rad.y, rad.x) : v(rad.y, -rad.x))
}

export function endTangent(s: Seg): V {
  if (s.kind === 'line') return unit(sub(s.b, s.a))
  const rad = sub(s.b, s.c)
  return unit(s.ccw ? v(-rad.y, rad.x) : v(rad.y, -rad.x))
}

export function reverseSeg(s: Seg): Seg {
  return s.kind === 'line'
    ? { kind: 'line', a: s.b, b: s.a }
    : { kind: 'arc', a: s.b, b: s.a, c: s.c, r: s.r, ccw: !s.ccw }
}

export function reverseLoop(l: Loop): Loop {
  return l.map(reverseSeg).reverse()
}

/** Polyline approximation of a loop; chord error <= tol. */
export function sampleLoop(loop: Loop, tol = 0.001): V[] {
  const pts: V[] = []
  for (const s of loop) {
    if (s.kind === 'line') { pts.push(s.a); continue }
    const sweep = arcSweep(s)
    const step = 2 * Math.acos(Math.max(0, 1 - tol / Math.max(s.r, tol)))
    const n = Math.max(2, Math.ceil(sweep / Math.max(step, 1e-3)))
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    for (let i = 0; i < n; i++) {
      const t = a0 + (s.ccw ? 1 : -1) * (sweep * i) / n
      pts.push(v(s.c.x + s.r * Math.cos(t), s.c.y + s.r * Math.sin(t)))
    }
  }
  return pts
}

/** Signed area, CCW positive. */
export function polyArea(p: V[]): number {
  let a = 0
  for (let i = 0; i < p.length; i++) a += cross(p[i], p[(i + 1) % p.length])
  return a / 2
}

export function pointInPoly(pt: V, p: V[]): boolean {
  let inside = false
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[i], b = p[j]
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

/** A point strictly inside a simple polygon (centroid if inside, else a scanline midpoint). */
export function interiorPoint(p: V[]): V {
  let cx = 0, cy = 0
  for (const q of p) { cx += q.x; cy += q.y }
  const c = v(cx / p.length, cy / p.length)
  if (pointInPoly(c, p)) return c
  const ys = p.map((q) => q.y)
  const y = (Math.min(...ys) + Math.max(...ys)) / 2
  const xs: number[] = []
  for (let i = 0; i < p.length; i++) {
    const a = p[i], b = p[(i + 1) % p.length]
    if ((a.y > y) !== (b.y > y)) xs.push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
  }
  xs.sort((m, n) => m - n)
  return v((xs[0] + xs[1]) / 2, y)
}

/**
 * Exact bounding box: segment endpoints plus, for every arc, each of the 0/90/180/270 degree extremes that lies
 * inside its sweep (CW, CCW and full circles).
 */
export function loopBBox(loop: Loop) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  const put = (x: number, y: number) => {
    if (x < minx) minx = x
    if (x > maxx) maxx = x
    if (y < miny) miny = y
    if (y > maxy) maxy = y
  }
  for (const s of loop) {
    put(s.a.x, s.a.y)
    put(s.b.x, s.b.y)
    if (s.kind !== 'arc') continue
    const sweep = arcSweep(s)
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2
      // angular distance from the start to this extreme, in the direction of travel
      const rel = s.ccw ? mod(ang - a0) : mod(a0 - ang)
      if (rel <= sweep) put(s.c.x + s.r * [1, 0, -1, 0][k], s.c.y + s.r * [0, 1, 0, -1][k])
    }
  }
  return { minx, miny, maxx, maxy }
}

/** If the loop is one or more arcs forming a single full circle, return it as a one-segment loop. */
export function asCircle(loop: Loop): Arc | null {
  if (!loop.length || !loop.every((s) => s.kind === 'arc')) return null
  const arcs = loop as Arc[]
  const f = arcs[0]
  if (!arcs.every((s) => same(s.c, f.c, 1e-5) && Math.abs(s.r - f.r) < 1e-5 && s.ccw === f.ccw)) return null
  if (arcs.length === 1) return isFullCircle(f) ? f : null
  const sweep = arcs.reduce((t, s) => t + arcSweep(s), 0)
  if (Math.abs(sweep - TAU) > 1e-4) return null
  return { kind: 'arc', a: f.a, b: f.a, c: f.c, r: f.r, ccw: f.ccw }
}

export function shiftLoop(l: Loop, dx: number, dy: number): Loop {
  return l.map((s): Seg => s.kind === 'line'
    ? { kind: 'line', a: v(s.a.x + dx, s.a.y + dy), b: v(s.b.x + dx, s.b.y + dy) }
    : { kind: 'arc', a: v(s.a.x + dx, s.a.y + dy), b: v(s.b.x + dx, s.b.y + dy), c: v(s.c.x + dx, s.c.y + dy), r: s.r, ccw: s.ccw })
}
