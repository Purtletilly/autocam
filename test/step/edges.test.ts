// Exact edge curves read from handcrafted STEP files.
import { describe, expect, it } from 'vitest'
import { Arc, asCircle } from '../../src/geom'
import { loopArea } from '../../src/step/loops'
import { CHORD_BOUND } from '../../src/step/parser'
import {
  C2, circle, curveAt, L, Loop2, plate, polygon, rect, roundRect, Seg2, segEnd, segStart, single, StepWriter, V2,
} from './fixture'
import { closedLoop, detect, hausdorff, ok, refuse, runBetween, topFace } from './helpers'

/** Outline: a box whose top side is the given segment (running right to left). */
function withTop(seg: Seg2): Loop2 {
  const s = segStart(seg), e = segEnd(seg)
  return [L([e[0], 0], [s[0], 0]), L([s[0], 0], s), seg, L(e, [e[0], 0])]
}
const fileWithTop = (seg: Seg2, t = 0.5) => single(plate({ outline: withTop(seg), t }))

/** The flattened run of the top side, checked against the exact curve. */
function checkTop(seg: Seg2, maxErr = CHORD_BOUND) {
  const m = ok(fileWithTop(seg))
  const outer = topFace(m).loops[0]
  closedLoop(outer)
  const run = runBetween(outer, segStart(seg), segEnd(seg))
  const r0 = seg.range?.[0] ?? 0, r1 = seg.range?.[1] ?? 1
  const at = (s: number) => curveAt(seg.curve, seg.rev ? r1 + (r0 - r1) * s : r0 + (r1 - r0) * s)
  expect(hausdorff(at, run)).toBeLessThanOrEqual(maxErr + 1e-9)
  for (let i = 1; i + 2 < run.length; i++) expect(Math.hypot(run[i + 1][0] - run[i][0], run[i + 1][1] - run[i][1])).toBeGreaterThanOrEqual(1e-4 - 1e-12)
  return { m, run }
}

const bulge: C2 = { k: 'bspline', degree: 3, pts: [[4, 2], [3, 3], [1, 3], [0, 2]] }

describe('lines and circles', () => {
  it('a full circle hole is one exact arc and becomes a hole feature', () => {
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [circle(1.25, 1.5, 0.3)], t: 0.5 })))
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.diameter).toBeCloseTo(0.6, 14)
    expect(h.center).toEqual({ x: 1.25, y: 1.5 })
  })
  it('rounded corners are exact arcs with the right centre, radius and direction', () => {
    const m = ok(single(plate({ outline: roundRect(0, 0, 4, 3, 0.5), t: 0.5 })))
    const arcs = topFace(m).loops[0].filter((s) => s.kind === 'arc') as Arc[]
    expect(arcs).toHaveLength(4)
    for (const a of arcs) { expect(a.r).toBe(0.5); expect(a.ccw).toBe(true) }
    expect(arcs.map((a) => [a.c.x, a.c.y]).sort()).toEqual([[0.5, 0.5], [0.5, 2.5], [3.5, 0.5], [3.5, 2.5]])
  })
  it('circles written about -Z (clockwise parameter) give the same hole', () => {
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [circle(1, 1, 0.25, true)], t: 0.5 })))
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.diameter).toBe(0.5)
    expect((h.loop[0] as Arc).ccw).toBe(false) // material-left: holes run clockwise
  })
  it('a partial arc whose CIRCLE runs clockwise (about -Z) is traversed correctly', () => {
    // top side: half circle bulging up from (4,2) to (0,2) about (2,2); curve param CW from (4,2)
    const seg: Seg2 = { curve: { k: 'arc', a: [4, 2], b: [0, 2], c: [2, 2], ccw: true } }
    const m1 = ok(fileWithTop(seg))
    const segCw: Seg2 = { curve: { k: 'arc', a: [0, 2], b: [4, 2], c: [2, 2], ccw: false }, rev: true }
    const m2 = ok(fileWithTop(segCw))
    const a1 = topFace(m1).loops[0].find((s) => s.kind === 'arc') as Arc
    const a2 = topFace(m2).loops[0].find((s) => s.kind === 'arc') as Arc
    expect(a1).toEqual(a2)
    expect(loopArea(topFace(m1).loops[0])).toBeCloseTo(8 + Math.PI * 2, 12)
  })
  it('loops are closed exactly and the outline is CCW on the top face, CW on the bottom', () => {
    const m = ok(single(plate({ outline: roundRect(0, 0, 4, 3, 0.5), holes: [circle(2, 1.5, 0.4)], t: 0.25 })))
    for (const f of m.solids[0].faces) for (const l of f.loops) closedLoop(l)
    const top = topFace(m), bot = m.solids[0].faces.find((f) => f.nz === -1)!
    expect(Math.sign(loopArea(top.loops[0]))).toBe(1)
    expect(Math.sign(loopArea(bot.loops[0]))).toBe(-1)
  })
  it('a near-zero-length edge (1e-6 in) is absorbed instead of refusing the part', () => {
    const det = detect(single(plate({ outline: polygon([[0, 0], [4, 0], [4, 2], [4 - 1e-6, 2], [0, 2]]), t: 0.5 })))
    const prof = det.features.find((f) => f.kind === 'profile')!
    expect(prof.loop).toHaveLength(4)
    closedLoop(prof.loop)
  })
  it('a POLYLINE edge gives exact straight segments', () => {
    const seg: Seg2 = { curve: { k: 'polyline', pts: [[4, 2], [3, 2.5], [1, 2.5], [0, 2]] } }
    const m = ok(fileWithTop(seg))
    const run = runBetween(topFace(m).loops[0], [4, 2], [0, 2])
    expect(run).toEqual([[4, 2], [3, 2.5], [1, 2.5], [0, 2]])
  })
})

describe('B-splines (Bezier pieces, proven chord bound)', () => {
  it('cubic B_SPLINE_CURVE_WITH_KNOTS', () => { checkTop({ curve: bulge }) })
  it('quadratic', () => { checkTop({ curve: { k: 'bspline', degree: 2, pts: [[4, 2], [2, 4], [0, 2]] } }) })
  it('degree 4 with interior knots', () => {
    checkTop({ curve: { k: 'bspline', degree: 4, pts: [[4, 2], [3.5, 3], [3, 2.2], [2, 3.5], [1, 2.4], [0.5, 3], [0, 2]] } })
  })
  it('degree 5', () => { checkTop({ curve: { k: 'bspline', degree: 5, pts: [[4, 2], [3.2, 3], [2.5, 2.1], [1.5, 3.4], [0.8, 2.3], [0, 2]] } }) })
  it('degree 1 B-spline is exact', () => {
    const { run } = checkTop({ curve: { k: 'bspline', degree: 1, pts: [[4, 2], [2, 3], [0, 2]] } }, 0)
    expect(run).toEqual([[4, 2], [2, 3], [0, 2]])
  })
  it('non-uniform knots with a double interior knot', () => {
    checkTop({ curve: { k: 'bspline', degree: 3, pts: [[4, 2], [3.5, 3], [2.5, 2.5], [2, 3.2], [1, 2.6], [0, 2]], knots: [0, 0, 0, 0, 0.4, 0.4, 1, 1, 1, 1] } })
  })
  it('complex-entity (BOUNDED_CURVE B_SPLINE_CURVE ...) form', () => { checkTop({ curve: { ...bulge, form: 'complex' } }) })
  it('BEZIER_CURVE form, one piece', () => { checkTop({ curve: { ...bulge, form: 'bezier' } }) })
  it('BEZIER_CURVE form, piecewise (7 points, degree 3)', () => {
    checkTop({ curve: { k: 'bspline', degree: 3, form: 'bezier', pts: [[4, 2], [3.6, 3], [3, 3], [2, 2.6], [1, 2.2], [0.4, 3], [0, 2]] } })
  })
  it('UNIFORM_CURVE (unclamped: the curve does not start at a control point)', () => {
    const c: C2 = { k: 'bspline', degree: 3, form: 'uniform', pts: [[5, 1], [4, 2.5], [3, 3], [1, 3], [0, 2.5], [-1, 1]] }
    const s = curveAt(c, 0), e = curveAt(c, 1)
    expect(s[0]).not.toBe(5)
    const { run } = checkTop({ curve: c })
    expect(run[0]).toEqual([s[0], s[1]])
    expect(run[run.length - 1]).toEqual([e[0], e[1]])
  })
  it('QUASI_UNIFORM_CURVE', () => {
    checkTop({ curve: { k: 'bspline', degree: 3, form: 'quasi', pts: [[4, 2], [3.5, 3], [2.5, 2.5], [1.5, 3.2], [0.5, 2.6], [0, 2]] } })
  })
  it('rational spline that is not a circle: lines within the bound', () => {
    checkTop({ curve: { ...bulge, form: 'complex', weights: [1, 3, 0.4, 1] } })
  })
  it('an edge using only part of its spline (vertex mid-curve)', () => {
    const { run } = checkTop({ curve: bulge, range: [0.3, 1] })
    const p = curveAt(bulge, 0.3)
    expect(run[0]).toEqual([p[0], p[1]])
  })
  it('an edge using the middle of its spline, travelled against the curve', () => {
    const c: C2 = { k: 'bspline', degree: 3, pts: [[0, 2], [1, 3], [3, 3], [4, 2]] }
    checkTop({ curve: c, rev: true, range: [0.1, 0.85] })
  })
  it('a spline travelled against its direction (same_sense .F.)', () => {
    const c: C2 = { k: 'bspline', degree: 3, pts: [[0, 2], [1, 3], [3, 3], [4, 2]] }
    const a = ok(fileWithTop({ curve: c, rev: true }))
    const b = ok(fileWithTop({ curve: bulge }))
    const ra = runBetween(topFace(a).loops[0], [4, 2], [0, 2]), rb = runBetween(topFace(b).loops[0], [4, 2], [0, 2])
    expect(hausdorff((s) => curveAt(bulge, s), ra)).toBeLessThanOrEqual(CHORD_BOUND)
    expect(hausdorff((s) => curveAt(bulge, s), rb)).toBeLessThanOrEqual(CHORD_BOUND)
  })
  it('a closed spline hole (one edge, one vertex) is a cutout within the bound', () => {
    const hole: C2 = { k: 'bspline', degree: 3, pts: [[2, 1], [3, 1], [3, 2], [2, 2.5], [1, 2], [1, 1], [2, 1]] }
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole }]], t: 0.5 })))
    const cut = det.features.find((f) => f.kind === 'cutout')!
    const pts = [[cut.loop[0].a.x, cut.loop[0].a.y], ...cut.loop.map((s) => [s.b.x, s.b.y])]
    expect(hausdorff((s) => curveAt(hole, 1 - s), pts)).toBeLessThanOrEqual(CHORD_BOUND)
  })
  it('a closed spline whose vertex is mid-curve wraps around the seam', () => {
    const hole: C2 = { k: 'bspline', degree: 3, pts: [[2, 1], [3, 1], [3, 2], [2, 2.5], [1, 2], [1, 1], [2, 1]] }
    const a = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole }]], t: 0.5 })))
    const b = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole, range: [0.4, 0.4] }]], t: 0.5 })))
    const la = a.features.find((f) => f.kind === 'cutout')!.loop, lb = b.features.find((f) => f.kind === 'cutout')!.loop
    expect(Math.abs(loopArea(la) - loopArea(lb))).toBeLessThan(2e-4 * 6)
    const p = curveAt(hole, 0.4)
    expect(lb.some((s) => s.a.x === p[0] && s.a.y === p[1])).toBe(true)
  })
})

describe('rational splines that are exactly circles become arcs', () => {
  const w = Math.SQRT1_2
  it('rounded corners written as rational quadratic splines are exact arcs', () => {
    const q = (c: V2, a: V2, b: V2): Seg2 => {
      const corner: V2 = [a[0] + b[0] - c[0], a[1] + b[1] - c[1]]
      return { curve: { k: 'bspline', degree: 2, form: 'complex', pts: [a, corner, b], weights: [1, w, 1] } }
    }
    const r = 0.5
    const outline: Loop2 = [
      L([0.5, 0], [3.5, 0]), q([3.5, 0.5], [3.5, 0], [4, 0.5]), L([4, 0.5], [4, 2.5]), q([3.5, 2.5], [4, 2.5], [3.5, 3]),
      L([3.5, 3], [0.5, 3]), q([0.5, 2.5], [0.5, 3], [0, 2.5]), L([0, 2.5], [0, 0.5]), q([0.5, 0.5], [0, 0.5], [0.5, 0]),
    ]
    const m = ok(single(plate({ outline, t: 0.5 })))
    const ref = ok(single(plate({ outline: roundRect(0, 0, 4, 3, r), t: 0.5 })))
    const arcs = topFace(m).loops[0].filter((s) => s.kind === 'arc') as Arc[]
    const want = topFace(ref).loops[0].filter((s) => s.kind === 'arc') as Arc[]
    expect(arcs).toHaveLength(4)
    arcs.forEach((a, i) => {
      expect(a.r).toBeCloseTo(want[i].r, 12)
      expect(a.c.x).toBeCloseTo(want[i].c.x, 12)
      expect(a.c.y).toBeCloseTo(want[i].c.y, 12)
      expect(a.ccw).toBe(true)
    })
  })
  it('a 9-point rational circle hole is detected as a round hole', () => {
    const c: V2 = [2, 1.5], r = 0.4
    const pts: V2[] = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0]].map(([x, y]) => [c[0] + r * x, c[1] + r * y])
    const hole: C2 = { k: 'bspline', degree: 2, form: 'complex', pts, weights: [1, w, 1, w, 1, w, 1, w, 1], knots: [0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 4] }
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole }]], t: 0.5 })))
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h).toBeDefined()
    expect(h.diameter!).toBeCloseTo(0.8, 12)
    expect(h.center!.x).toBeCloseTo(2, 12)
    expect(h.center!.y).toBeCloseTo(1.5, 12)
  })
  it('a 7-point rational circle (three 120 degree pieces) is a round hole', () => {
    const c: V2 = [2, 1.5], r = 0.5
    const P = (ang: number, k = 1): V2 => [c[0] + k * r * Math.cos(ang), c[1] + k * r * Math.sin(ang)]
    const t = Math.PI * 2 / 3
    const pts = [P(0), P(t / 2, 2), P(t), P(1.5 * t, 2), P(2 * t), P(2.5 * t, 2), P(0)]
    const hole: C2 = { k: 'bspline', degree: 2, form: 'complex', pts, weights: [1, 0.5, 1, 0.5, 1, 0.5, 1], knots: [0, 0, 0, 1, 1, 2, 2, 3, 3, 3] }
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole }]], t: 0.5 })))
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.diameter!).toBeCloseTo(1, 12)
    expect(asCircle(h.loop)).not.toBeNull()
  })
  it('zero or negative weights are refused with the entity named', () => {
    refuse(fileWithTop({ curve: { ...bulge, form: 'complex', weights: [1, -1, 1, 1] } }), /edge #\d+ \(BOUNDED_CURVE.*#\d+\).*weight/)
    refuse(fileWithTop({ curve: { ...bulge, form: 'complex', weights: [1, 0, 1, 1] } }), /weight/)
  })
})

describe('ellipses', () => {
  it('equal semi-axes give an exact circle (round hole)', () => {
    const hole: C2 = { k: 'ellipse', c: [2, 1.5], ra: 0.3, rb: 0.3, rot: 0.3, t0: 0, t1: 2 * Math.PI }
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: hole }]], t: 0.5 })))
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.diameter).toBeCloseTo(0.6, 12)
  })
  it('a full ellipse hole is a cutout within the bound and of the right area', () => {
    const e: C2 = { k: 'ellipse', c: [2, 1.5], ra: 1.2, rb: 0.5, rot: 0.4, t0: 0, t1: 2 * Math.PI }
    const det = detect(single(plate({ outline: rect(0, 0, 4, 3), holes: [[{ curve: e }]], t: 0.5 })))
    const cut = det.features.find((f) => f.kind === 'cutout')!
    const pts = [[cut.loop[0].a.x, cut.loop[0].a.y], ...cut.loop.map((s) => [s.b.x, s.b.y])]
    expect(hausdorff((s) => curveAt(e, 1 - s), pts)).toBeLessThanOrEqual(CHORD_BOUND)
    expect(Math.abs(Math.abs(loopArea(cut.loop)) - Math.PI * 1.2 * 0.5)).toBeLessThan(6 * 2e-4)
  })
  it('a half-ellipse top side', () => {
    checkTop({ curve: { k: 'ellipse', c: [2, 2], ra: 2, rb: 0.7, rot: 0, t0: 0, t1: Math.PI } })
  })
  it('a rotated elliptic arc', () => {
    const c: C2 = { k: 'ellipse', c: [2, 1.6], ra: 2.1, rb: 0.6, rot: 0.15, t0: 0.05, t1: Math.PI - 0.1 }
    checkTop({ curve: c })
  })
})

describe('trimmed and surface curves are read through to the basis curve', () => {
  const base = ok(fileWithTop({ curve: bulge }))
  const baseRun = runBetween(topFace(base).loops[0], [4, 2], [0, 2])
  for (const wrap of ['trimmed', 'trimmedRev', 'surface', 'seam'] as const)
    it(`${wrap}`, () => {
      const m = ok(fileWithTop({ curve: bulge, wrap }))
      expect(runBetween(topFace(m).loops[0], [4, 2], [0, 2])).toEqual(baseRun)
    })
  it('a trimmed circle arc', () => {
    const m = ok(fileWithTop({ curve: { k: 'arc', a: [4, 2], b: [0, 2], c: [2, 2], ccw: true }, wrap: 'trimmed' }))
    expect(topFace(m).loops[0].filter((s) => s.kind === 'arc')).toHaveLength(1)
  })
})

describe('curves that cannot be represented exactly are refused by name', () => {
  const raw = (text: (w: StepWriter, z: number) => string): Seg2 => ({ curve: { k: 'raw', a: [4, 2], b: [0, 2], text } })
  const lineAt = (w: StepWriter, z: number, dy = 0) => w.e(`LINE('',${w.pt(4, 2 + dy, z)},${w.e(`VECTOR('',${w.dir(-1, 0, 0)},4.)`)})`)
  it('OFFSET_CURVE_3D', () => {
    refuse(fileWithTop(raw((w, z) => w.e(`OFFSET_CURVE_3D('',${lineAt(w, z)},0.1,.F.,${w.dir(0, 0, 1)})`))), /edge #\d+ \(OFFSET_CURVE_3D #\d+\).*cannot be represented exactly/)
  })
  it('a curve given only in a surface parameter space (PCURVE)', () => {
    refuse(fileWithTop(raw((w) => w.e(`PCURVE('',#1,#2)`))), /parameter space/)
  })
  it('HYPERBOLA and other conics we do not model', () => {
    refuse(fileWithTop(raw((w, z) => w.e(`HYPERBOLA('',${w.ax([2, 2, z])},1.,1.)`))), /HYPERBOLA.*cannot be represented/)
  })
  it('a vertex that is not on its LINE', () => {
    refuse(fileWithTop(raw((w, z) => lineAt(w, z, 0.001))), /vertex lies .* off its line/)
  })
  it('a vertex that is not on its CIRCLE', () => {
    refuse(fileWithTop(raw((w, z) => w.e(`CIRCLE('',${w.ax([2, 2, z])},2.001)`))), /off its circle/)
  })
  it('a vertex that is not on its spline', () => {
    refuse(fileWithTop({ curve: bulge, range: [0, 1], endAt: [0, 2.01] }), /off its curve|gap/)
  })
  it('a spline that leaves the plane of its flat face', () => {
    refuse(fileWithTop(raw((w, z) => w.e(`B_SPLINE_CURVE_WITH_KNOTS('',3,(${w.pt(4, 2, z)},${w.pt(3, 3, z + 0.01)},${w.pt(1, 3, z)},${w.pt(0, 2, z)}),.UNSPECIFIED.,.F.,.F.,(4,4),(0.,1.),.UNSPECIFIED.)`))), /leaves the face's plane/)
  })
  it('a circle standing up in a flat face', () => {
    refuse(fileWithTop(raw((w, z) => w.e(`CIRCLE('',${w.ax([2, 2, z], [0, 1, 0], [1, 0, 0])},2.)`))), /does not lie in the face's plane/)
  })
})
