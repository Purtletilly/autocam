// Shape builders and a seeded PRNG for the offset / pocket tests. Independent of src/cam/**.
import type { Arc, Loop, Seg, V } from '../../src/geom'

export const P = (x: number, y: number): V => ({ x, y })

export function rng(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  return { next, range: (lo: number, hi: number) => lo + (hi - lo) * next(), int: (lo: number, hi: number) => lo + Math.floor((hi - lo + 1) * next()) }
}

export const line = (a: V, b: V): Seg => ({ kind: 'line', a, b })
export const circle = (c: V, r: number, ccw = true): Loop => {
  const a = P(c.x + r, c.y)
  return [{ kind: 'arc', a, b: a, c, r, ccw }]
}

export function polygon(pts: V[]): Loop {
  return pts.map((a, i) => line(a, pts[(i + 1) % pts.length]))
}

export const rect = (x0: number, y0: number, x1: number, y1: number): Loop => polygon([P(x0, y0), P(x1, y0), P(x1, y1), P(x0, y1)])

export function reverse(l: Loop): Loop {
  return l.map((s): Seg => s.kind === 'line' ? { kind: 'line', a: s.b, b: s.a } : { ...s, a: s.b, b: s.a, ccw: !s.ccw }).reverse()
}

export function signedArea(pts: V[]): number {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length]
    a += p.x * q.y - q.x * p.y
  }
  return a / 2
}

/**
 * Polygon with a fillet of radius radii[i] at vertex i (0 = sharp). Works for both turn directions; radii are
 * clamped so the tangent points stay inside each edge (at most 45% of its length).
 */
export function filleted(pts: V[], radii: number[]): Loop {
  const n = pts.length
  const corner: { t0: V; t1: V; arc?: Arc }[] = []
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n], p = pts[i], p1 = pts[(i + 1) % n]
    const u0 = norm(P(p.x - p0.x, p.y - p0.y)), u1 = norm(P(p1.x - p.x, p1.y - p.y))
    const turn = Math.atan2(u0.x * u1.y - u0.y * u1.x, u0.x * u1.x + u0.y * u1.y)
    let rad = radii[i] ?? 0
    if (rad <= 0 || Math.abs(turn) < 1e-6) { corner.push({ t0: p, t1: p }); continue }
    const lim = 0.45 * Math.min(Math.hypot(p.x - p0.x, p.y - p0.y), Math.hypot(p1.x - p.x, p1.y - p.y))
    let t = rad * Math.tan(Math.abs(turn) / 2)
    if (t > lim) { t = lim; rad = t / Math.tan(Math.abs(turn) / 2) }
    const t0 = P(p.x - u0.x * t, p.y - u0.y * t), t1 = P(p.x + u1.x * t, p.y + u1.y * t)
    const left = turn > 0
    const nrm = left ? P(-u0.y, u0.x) : P(u0.y, -u0.x)
    const c = P(t0.x + nrm.x * rad, t0.y + nrm.y * rad)
    corner.push({ t0, t1, arc: { kind: 'arc', a: t0, b: t1, c, r: rad, ccw: left } })
  }
  const out: Seg[] = []
  for (let i = 0; i < n; i++) {
    const k = corner[i]
    if (k.arc) out.push(k.arc)
    const nx = corner[(i + 1) % n]
    out.push(line(k.t1, nx.t0))
  }
  return out
}

function norm(p: V): V { const l = Math.hypot(p.x, p.y); return P(p.x / l, p.y / l) }

export function rotateLoop(l: Loop, ang: number, about = P(0, 0)): Loop {
  const c = Math.cos(ang), s = Math.sin(ang)
  const f = (p: V) => P(about.x + (p.x - about.x) * c - (p.y - about.y) * s, about.y + (p.x - about.x) * s + (p.y - about.y) * c)
  return l.map((g): Seg => g.kind === 'line' ? { kind: 'line', a: f(g.a), b: f(g.b) } : { ...g, a: f(g.a), b: f(g.b), c: f(g.c) })
}
