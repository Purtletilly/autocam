import { expect } from 'vitest'
import { detectFeatures } from '../../src/cam/features'
import { Loop, Seg } from '../../src/geom'
import { parseStep, ParsedStep, PlanarFace } from '../../src/step/parser'
import { V2 } from './fixture'

export function ok(text: string): ParsedStep {
  const m = parseStep(text)
  expect(m.errors, m.errors.join('\n')).toEqual([])
  return m
}

export function refuse(text: string, re: RegExp): ParsedStep {
  const m = parseStep(text)
  expect(m.errors.length, 'expected a blocking error').toBeGreaterThan(0)
  expect(m.errors.some((e) => re.test(e)), `no error matches ${re}:\n${m.errors.join('\n')}`).toBe(true)
  return m
}

export const detect = (text: string) => detectFeatures(ok(text))

export const topFace = (m: ParsedStep, solid = 0): PlanarFace => {
  const up = m.solids[solid].faces.filter((f) => f.nz === 1)
  return up.reduce((a, b) => (b.z > a.z ? b : a))
}
export const bottomFace = (m: ParsedStep, solid = 0): PlanarFace => {
  const d = m.solids[solid].faces.filter((f) => f.nz === -1)
  return d.reduce((a, b) => (b.z < a.z ? b : a))
}

export function bboxOf(loops: Loop[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const l of loops) for (const s of l) for (const p of pointsOf(s)) {
    x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]); y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1])
  }
  return { x0, y0, x1, y1 }
}

/** Points along a segment (arcs sampled finely). */
export function pointsOf(s: Seg, n = 64): V2[] {
  if (s.kind === 'line') return [[s.a.x, s.a.y], [s.b.x, s.b.y]]
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  let a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
  const full = Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) < 1e-9
  if (full) a1 = a0 + (s.ccw ? 2 : -2) * Math.PI
  else if (s.ccw) { while (a1 <= a0) a1 += 2 * Math.PI } else { while (a1 >= a0) a1 -= 2 * Math.PI }
  return Array.from({ length: n + 1 }, (_, i) => {
    const t = a0 + ((a1 - a0) * i) / n
    return [s.c.x + s.r * Math.cos(t), s.c.y + s.r * Math.sin(t)] as V2
  })
}

export function closedLoop(l: Loop, tol = 1e-12) {
  l.forEach((s, i) => {
    const n = l[(i + 1) % l.length]
    expect(Math.hypot(s.b.x - n.a.x, s.b.y - n.a.y)).toBeLessThanOrEqual(tol)
  })
}

/** The run of segments of loop from point a to point b (inclusive), as a polyline. */
export function runBetween(l: Loop, a: V2, b: V2): number[][] {
  const near = (p: { x: number; y: number }, q: V2) => Math.hypot(p.x - q[0], p.y - q[1]) < 1e-9
  const i0 = l.findIndex((s) => near(s.a, a))
  expect(i0).toBeGreaterThanOrEqual(0)
  const pts: number[][] = [[l[i0].a.x, l[i0].a.y]]
  for (let k = 0; k < l.length; k++) {
    const s = l[(i0 + k) % l.length]
    expect(s.kind).toBe('line')
    pts.push([s.b.x, s.b.y])
    if (near(s.b, b)) return pts
  }
  throw new Error('run not found')
}

function polyIndex(pts: number[][], cell = 0.05) {
  const grid = new Map<string, number[]>()
  for (let i = 0; i + 1 < pts.length; i++) {
    const x0 = Math.floor(Math.min(pts[i][0], pts[i + 1][0]) / cell), x1 = Math.floor(Math.max(pts[i][0], pts[i + 1][0]) / cell)
    const y0 = Math.floor(Math.min(pts[i][1], pts[i + 1][1]) / cell), y1 = Math.floor(Math.max(pts[i][1], pts[i + 1][1]) / cell)
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      const k = `${x},${y}`
      const l = grid.get(k) ?? []
      l.push(i)
      grid.set(k, l)
    }
  }
  return (q: V2) => {
    let best = Infinity
    const cx = Math.floor(q[0] / cell), cy = Math.floor(q[1] / cell)
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++)
      for (const i of grid.get(`${x},${y}`) ?? []) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1]
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
        let t = l2 ? ((q[0] - ax) * dx + (q[1] - ay) * dy) / l2 : 0
        t = Math.max(0, Math.min(1, t))
        best = Math.min(best, Math.hypot(q[0] - ax - t * dx, q[1] - ay - t * dy))
      }
    return best
  }
}

/** Two-sided distance between a polyline and an exact curve s -> point, s in [0, 1]. */
export function hausdorff(curve: (s: number) => V2, poly: number[][], n = 6000) {
  const dense: number[][] = []
  for (let i = 0; i <= n; i++) dense.push(curve(i / n))
  const toPoly = polyIndex(poly), toDense = polyIndex(dense)
  let a = 0
  for (const q of dense) a = Math.max(a, toPoly(q as V2))
  let b = 0
  for (let i = 0; i + 1 < poly.length; i++)
    for (let k = 0; k <= 6; k++)
      b = Math.max(b, toDense([poly[i][0] + ((poly[i + 1][0] - poly[i][0]) * k) / 6, poly[i][1] + ((poly[i + 1][1] - poly[i][1]) * k) / 6]))
  return Math.max(a, b)
}
