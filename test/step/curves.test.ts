import { describe, expect, it } from 'vitest'
import {
  bezAsArc, bsplineToBezier, checkWeights, closestParam, ellipsePieces, evalAt, evalBez, flatten, restrict, splitBez, thin, toH,
} from '../../src/step/curves'
import { apply, compose, det, invertRigid, QUARTER_TO_Z } from '../../src/step/math'
import { CHORD_BOUND } from '../../src/step/parser'
import { deBoor, domain, rng, V2 } from './fixture'

type BS = { k: 'bspline'; pts: V2[]; degree: number; knots?: number[]; weights?: number[]; form?: 'knots' | 'uniform' | 'quasi' | 'bezier' }

const pieces = (c: BS) => {
  const knots = (() => {
    const n = c.pts.length, p = c.degree
    if (c.knots) return c.knots
    if (c.form === 'uniform') return Array.from({ length: n + p + 1 }, (_, i) => i - p)
    const inner = n - p - 1
    return [...Array(p + 1).fill(0), ...Array.from({ length: inner }, (_, i) => i + 1), ...Array(p + 1).fill(inner + 1)]
  })()
  return bsplineToBezier(c.degree, toH(c.pts.map((p) => [p[0], p[1], 0]), c.weights ?? null), knots)
}

/** Distance queries to a polyline through a uniform grid of its segments. */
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
    for (let x = cx - 1; x <= cx + 1; x++) for (let y = cy - 1; y <= cy + 1; y++) {
      for (const i of grid.get(`${x},${y}`) ?? []) {
        const [ax, ay] = pts[i], [bx, by] = pts[i + 1]
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy
        let t = l2 ? ((q[0] - ax) * dx + (q[1] - ay) * dy) / l2 : 0
        t = Math.max(0, Math.min(1, t))
        best = Math.min(best, Math.hypot(q[0] - ax - t * dx, q[1] - ay - t * dy))
      }
    }
    return best
  }
}

/** Two-sided check of a polyline against an exact curve sampled densely. */
function hausdorff(curve: (u: number) => V2, u0: number, u1: number, poly: number[][], n = 4000) {
  const dense: number[][] = []
  for (let i = 0; i <= n; i++) dense.push(curve(u0 + ((u1 - u0) * i) / n))
  const toPoly = polyIndex(poly), toDense = polyIndex(dense)
  let a = 0
  for (const q of dense) a = Math.max(a, toPoly(q as V2))
  let b = 0
  for (let i = 0; i + 1 < poly.length; i++)
    for (let k = 0; k <= 8; k++) {
      const q: V2 = [poly[i][0] + ((poly[i + 1][0] - poly[i][0]) * k) / 8, poly[i][1] + ((poly[i + 1][1] - poly[i][1]) * k) / 8]
      b = Math.max(b, toDense(q))
    }
  return Math.max(a, b)
}

describe('Bezier extraction', () => {
  const cases: [string, BS][] = [
    ['clamped cubic', { k: 'bspline', degree: 3, pts: [[0, 0], [1, 2], [2, -1], [3, 3], [4, 0], [5, 1]] }],
    ['clamped quadratic', { k: 'bspline', degree: 2, pts: [[0, 0], [1, 1], [2, 0], [3, 2]] }],
    ['degree 5', { k: 'bspline', degree: 5, pts: [[0, 0], [1, 3], [2, -2], [3, 2], [4, -1], [5, 1], [6, 0], [7, 2]] }],
    ['unclamped uniform cubic', { k: 'bspline', degree: 3, form: 'uniform', pts: [[0, 0], [1, 2], [2, -1], [3, 3], [4, 0], [5, 1]] }],
    ['non-uniform with a double knot', { k: 'bspline', degree: 3, pts: [[0, 0], [1, 2], [2, -1], [3, 3], [4, 0], [5, 1], [6, 2]], knots: [0, 0, 0, 0, 0.3, 0.5, 0.5, 1, 1, 1, 1] }],
    ['rational cubic', { k: 'bspline', degree: 3, pts: [[0, 0], [1, 2], [2, -1], [3, 3], [4, 0]], weights: [1, 2, 0.5, 3, 1] }],
  ]
  for (const [name, c] of cases)
    it(`${name}: pieces reproduce the spline exactly (de Boor)`, () => {
      const ps = pieces(c)
      const [u0, u1] = domain({ ...c, knots: c.knots ?? (c.form === 'uniform' ? Array.from({ length: c.pts.length + c.degree + 1 }, (_, i) => i - c.degree) : undefined) })
      for (let i = 0; i <= 50; i++) {
        const u = u0 + ((u1 - u0) * i) / 50
        const p = evalAt(ps, u)
        const q = deBoor({ ...c, knots: c.knots ?? (c.form === 'uniform' ? Array.from({ length: c.pts.length + c.degree + 1 }, (_, j) => j - c.degree) : undefined) }, u)
        expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeLessThan(1e-12)
      }
    })

  it('rejects malformed knot vectors and degrees', () => {
    const P = toH([[0, 0, 0], [1, 1, 0], [2, 0, 0]], null)
    expect(() => bsplineToBezier(2, P, [0, 0, 0, 1, 1])).toThrow(/knot vector has/)
    expect(() => bsplineToBezier(2, P, [0, 0, 1, 0, 1, 1])).toThrow(/non-decreasing/)
    expect(() => bsplineToBezier(0, P, [0, 0, 0, 1])).toThrow(/degree/)
    expect(() => bsplineToBezier(3, P, [0, 0, 0, 0, 1, 1, 1])).toThrow(/too few/)
  })

  it('non-positive weights are refused', () => {
    const ps = bsplineToBezier(2, toH([[0, 0, 0], [1, 1, 0], [2, 0, 0]], [1, -0.5, 1]), [0, 0, 0, 1, 1, 1])
    expect(() => checkWeights(ps)).toThrow(/weight/)
    const pz = bsplineToBezier(2, toH([[0, 0, 0], [1, 1, 0], [2, 0, 0]], [1, 0, 1]), [0, 0, 0, 1, 1, 1])
    expect(() => checkWeights(pz)).toThrow(/weight/)
  })

  it('split and restrict keep the curve and the parameter', () => {
    const ps = pieces(cases[0][1])
    const [l, r] = splitBez(ps[1], 0.3)
    expect(l.t1).toBeCloseTo(r.t0, 15)
    for (const s of [0, 0.5, 1]) {
      const a = evalBez(l, s), b = evalAt(ps, l.t0 + (l.t1 - l.t0) * s)
      expect(Math.hypot(a[0] - b[0], a[1] - b[1])).toBeLessThan(1e-12)
    }
    const sub = restrict(ps, 0.7, 2.2)
    expect(sub[0].t0).toBeCloseTo(0.7, 12)
    expect(sub[sub.length - 1].t1).toBeCloseTo(2.2, 12)
    const p = evalBez(sub[0], 0), q = evalAt(ps, 0.7)
    expect(Math.hypot(p[0] - q[0], p[1] - q[1])).toBeLessThan(1e-12)
  })
})

describe('proven chord bound', () => {
  it('flatten + thin stays within CHORD_BOUND (0.0002 in) both ways on 40 random splines', () => {
    expect(CHORD_BOUND).toBeLessThanOrEqual(0.0002)
    const R = rng(7)
    let worst = 0
    for (let t = 0; t < 40; t++) {
      const degree = 1 + Math.floor(R() * 5)
      const n = degree + 1 + Math.floor(R() * 6)
      const pts: V2[] = Array.from({ length: n }, (_, i) => [i * (0.2 + R()), (R() - 0.5) * 3 * R()])
      const weights = R() < 0.5 ? pts.map(() => 0.2 + R() * 3) : undefined
      const c: BS = { k: 'bspline', degree, pts, weights }
      const ps = pieces(c)
      const poly = thin(flatten(ps, 1e-4), 1e-4)
      const [u0, u1] = [ps[0].t0, ps[ps.length - 1].t1]
      const h = hausdorff((u) => deBoor(c, u), u0, u1, poly, 8000)
      worst = Math.max(worst, h)
      // no interior segment shorter than the thinning distance
      for (let i = 1; i + 2 < poly.length; i++) expect(Math.hypot(poly[i + 1][0] - poly[i][0], poly[i + 1][1] - poly[i][1])).toBeGreaterThanOrEqual(1e-4 - 1e-12)
    }
    expect(worst).toBeLessThanOrEqual(CHORD_BOUND + 1e-9)
  }, 60000)

  it('a straight degree-3 spline flattens to one segment; degree 1 is exact', () => {
    const ps = pieces({ k: 'bspline', degree: 3, pts: [[0, 0], [1, 1], [2, 2], [3, 3]] })
    expect(flatten(ps, 1e-4)).toHaveLength(2)
    const pl = pieces({ k: 'bspline', degree: 1, pts: [[0, 0], [1, 0], [1, 1], [0, 2]] })
    expect(flatten(pl, 1e-4).map((p) => [p[0], p[1]])).toEqual([[0, 0], [1, 0], [1, 1], [0, 2]])
  })

  it('thin keeps both ends and drops only points closer than the distance', () => {
    const pts: [number, number, number][] = [[0, 0, 0], [0.00005, 0, 0], [1, 0, 0], [1.00002, 0, 0], [2, 0, 0], [2.00001, 0, 0]]
    expect(thin(pts, 1e-4).map((p) => p[0])).toEqual([0, 1, 2.00001])
  })
})

describe('rational circles and ellipses', () => {
  const w = Math.SQRT1_2
  it('quarter circle (weights 1, √2/2, 1) is an exact arc', () => {
    const ps = bsplineToBezier(2, toH([[1, 0, 0], [1, 1, 0], [0, 1, 0]], [1, w, 1]), [0, 0, 0, 1, 1, 1])
    const a = bezAsArc(ps[0])!
    expect(a).not.toBeNull()
    expect(a.r).toBeCloseTo(1, 12)
    expect(a.c[0]).toBeCloseTo(0, 12)
    expect(a.c[1]).toBeCloseTo(0, 12)
    expect(a.ccw).toBe(true)
  })
  it('a clockwise 120 degree rational arc is detected with its direction', () => {
    // arc from angle 90 to -30 degrees CW about (2,3), r = 1.5; control point at the tangent intersection, w = cos 60
    const c = [2, 3], r = 1.5
    const P0 = [c[0], c[1] + r], P2 = [c[0] + r * Math.cos(-Math.PI / 6), c[1] + r * Math.sin(-Math.PI / 6)]
    const m = [c[0] + (r / Math.cos(Math.PI / 3)) * Math.cos(Math.PI / 6), c[1] + (r / Math.cos(Math.PI / 3)) * Math.sin(Math.PI / 6)]
    const ps = bsplineToBezier(2, toH([[P0[0], P0[1], 0], [m[0], m[1], 0], [P2[0], P2[1], 0]], [1, 0.5, 1]), [0, 0, 0, 1, 1, 1])
    const a = bezAsArc(ps[0])!
    expect(a.ccw).toBe(false)
    expect(a.r).toBeCloseTo(r, 10)
    expect(a.c[0]).toBeCloseTo(2, 10)
    expect(a.c[1]).toBeCloseTo(3, 10)
  })
  it('a perturbed weight is not taken for a circle', () => {
    const ps = bsplineToBezier(2, toH([[1, 0, 0], [1, 1, 0], [0, 1, 0]], [1, w + 1e-4, 1]), [0, 0, 0, 1, 1, 1])
    expect(bezAsArc(ps[0])).toBeNull()
    const pp = bsplineToBezier(2, toH([[1, 0, 0], [1, 1, 0], [0, 1, 0]], null), [0, 0, 0, 1, 1, 1])
    expect(bezAsArc(pp[0])).toBeNull()
  })
  it('ellipse pieces lie exactly on the ellipse', () => {
    const ps = ellipsePieces([1, 2, 0], [Math.cos(0.4), Math.sin(0.4), 0], [-Math.sin(0.4), Math.cos(0.4), 0], 3, 1, 0.2, 0.2 + 2 * Math.PI)
    expect(ps).toHaveLength(4)
    for (const pc of ps)
      for (let i = 0; i <= 10; i++) {
        const p = evalBez(pc, i / 10)
        const dx = p[0] - 1, dy = p[1] - 2
        const u = dx * Math.cos(0.4) + dy * Math.sin(0.4), v = -dx * Math.sin(0.4) + dy * Math.cos(0.4)
        expect((u / 3) ** 2 + v ** 2).toBeCloseTo(1, 12)
      }
  })
})

describe('closest parameter', () => {
  it('finds interior points and prefers the requested end of a closed curve', () => {
    const c: BS = { k: 'bspline', degree: 3, pts: [[0, 0], [1, 2], [2, -1], [3, 3], [4, 0], [5, 1]] }
    const ps = pieces(c)
    for (const u of [0, 0.37, 1.5, 2.999]) {
      const q = deBoor(c, u)
      const r = closestParam(ps, [q[0], q[1], 0])
      expect(r.d).toBeLessThan(1e-8)
      expect(r.t).toBeCloseTo(u, 6)
    }
    const loop = bsplineToBezier(1, toH([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 0, 0]], null), [0, 0, 1, 2, 3, 3])
    expect(closestParam(loop, [0, 0, 0]).t).toBe(0)
    expect(closestParam(loop, [0, 0, 0], true).t).toBe(3)
  })
})

describe('placement math', () => {
  it('quarter turns are exact rotations onto +Z', () => {
    const want: Record<string, [number, number, number]> = { '+X': [1, 0, 0], '-X': [-1, 0, 0], '+Y': [0, 1, 0], '-Y': [0, -1, 0] }
    for (const [k, d] of Object.entries(want)) {
      expect(apply(QUARTER_TO_Z[k], d)).toEqual([0, 0, 1].map((x, i) => x + (0 * i)))
      expect(det(QUARTER_TO_Z[k])).toBe(1)
    }
  })
  it('compose with the inverse is the identity', () => {
    const m = { r: [Math.cos(0.3), -Math.sin(0.3), 0, Math.sin(0.3), Math.cos(0.3), 0, 0, 0, 1], t: [1, 2, 3] as [number, number, number] }
    const i = compose(m, invertRigid(m))
    i.r.forEach((x, k) => expect(x).toBeCloseTo([1, 0, 0, 0, 1, 0, 0, 0, 1][k], 14))
    i.t.forEach((x) => expect(x).toBeCloseTo(0, 14))
  })
})
