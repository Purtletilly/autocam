// Reproductions of the known offset / geometry bugs (docs/REBUILD.md "Known bugs").
import { describe, expect, it } from 'vitest'
import { offsetRight } from '../../src/cam/offset'
import { loopBBox } from '../../src/geom'
import { checkOffset } from './validate'
import { circle, filleted, P, polygon, rect, reverse } from '../pocket/shapes'

const TOOLS = [0.0625, 0.09375, 0.125]

describe('S-2: a neck narrower than the tool', () => {
  // Dumbbell-shaped hole (CW, material outside): two 0.5" lobes joined by a 0.1" neck.
  const dumbbell = (neck: number) => reverse(polygon([
    P(0, 0), P(0.5, 0), P(0.5, 0.25 - neck / 2), P(1.0, 0.25 - neck / 2), P(1.0, 0), P(1.5, 0),
    P(1.5, 0.5), P(1.0, 0.5), P(1.0, 0.25 + neck / 2), P(0.5, 0.25 + neck / 2), P(0.5, 0.5), P(0, 0.5),
  ]))
  it('is refused, never returned as a loop through the wall', () => {
    for (const d of TOOLS) {
      const res = offsetRight(dumbbell(0.1), d)
      expect(res.loop, `tool r=${d}`).toBeUndefined()
      expect(res.error).toMatch(/too (small|narrow)/)
    }
  })
  it('a neck wider than the tool is fine', () => {
    const res = offsetRight(dumbbell(0.3), 0.0625)
    expect(res.error).toBeUndefined()
    expect(checkOffset(dumbbell(0.3), res.loop!, 0.0625)).toEqual([])
  })
  it('an outer notch narrower than the tool is refused, not bridged', () => {
    const notched = polygon([P(0, 0), P(2, 0), P(2, 1), P(1.05, 1), P(1.05, 0.5), P(0.95, 0.5), P(0.95, 1), P(0, 1)])
    const res = offsetRight(notched, 0.0625)
    expect(res.loop).toBeUndefined()
  })
})

describe('S-3: a tiny corner kink must not become a full-circle arc at 4 decimals', () => {
  for (const kink of [1e-6, 1e-5, 1e-4, 1e-3, 0.01, 0.03, 0.049, 0.051, 0.06]) {
    it(`kink ${kink} rad`, () => {
      // square profile whose top edge bends by `kink` radians at its middle (a left turn: convex)
      const e = Math.tan(kink / 2)
      const sq = polygon([P(0, 0), P(2, 0), P(2, 2), P(1, 2 + e), P(0, 2)])
      for (const d of TOOLS) {
        const res = offsetRight(sq, d)
        expect(res.error).toBeUndefined()
        expect(checkOffset(sq, res.loop!, d), `kink ${kink} r=${d}`).toEqual([])
      }
    })
  }
})

describe('M-9: an inside fillet smaller than the tool radius vanishes from the offset', () => {
  it('rounded-rectangle hole with 0.03" corners, 1/8" .. 1/4" tools', () => {
    const hole = reverse(filleted([P(0, 0), P(1, 0), P(1, 1), P(0, 1)], [0.03, 0.03, 0.03, 0.03]))
    for (const d of TOOLS) {
      const res = offsetRight(hole, d)
      expect(res.error, `r=${d}`).toBeUndefined()
      expect(checkOffset(hole, res.loop!, d)).toEqual([])
    }
  })
  it('outline with an inside (concave) fillet smaller than the tool', () => {
    const l = filleted([P(0, 0), P(2, 0), P(2, 1), P(1, 1), P(1, 2), P(0, 2)], [0, 0, 0, 0.04, 0, 0])
    for (const d of TOOLS) {
      const res = offsetRight(l, d)
      expect(res.error, `r=${d}`).toBeUndefined()
      expect(checkOffset(l, res.loop!, d)).toEqual([])
    }
  })
})

describe('L: near-zero-length edges', () => {
  it('an edge shorter than 1e-5 does not refuse the part', () => {
    const l = polygon([P(0, 0), P(2 - 5e-6, 0), P(2, 5e-6), P(2, 2), P(0, 2)])
    const res = offsetRight(l, 0.0625)
    expect(res.error).toBeUndefined()
    expect(checkOffset(l, res.loop!, 0.0625)).toEqual([])
  })
  it('an edge of 1e-4 leaves no segment shorter than 2e-4', () => {
    const l = polygon([P(0, 0), P(2, 0), P(2, 1), P(1.5, 1), P(1.5, 1 + 1e-4), P(0, 1.0001)])
    const res = offsetRight(l, 0.0625)
    expect(res.error).toBeUndefined()
    expect(checkOffset(l, res.loop!, 0.0625)).toEqual([])
  })
  it('a hole with a 3e-5 edge', () => {
    const l = reverse(polygon([P(0, 0), P(1, 0), P(1, 1), P(1 - 3e-5, 1), P(0, 1)]))
    const res = offsetRight(l, 0.125)
    expect(res.error).toBeUndefined()
    expect(checkOffset(l, res.loop!, 0.125)).toEqual([])
  })
})

describe('loopBBox is exact', () => {
  it('full circle not starting on an axis', () => {
    const a = P(Math.cos(0.3), Math.sin(0.3))
    for (const ccw of [true, false]) {
      const b = loopBBox([{ kind: 'arc', a, b: a, c: P(0, 0), r: 1, ccw }])
      expect(b.maxy).toBeCloseTo(1, 10); expect(b.miny).toBeCloseTo(-1, 10)
      expect(b.maxx).toBeCloseTo(1, 10); expect(b.minx).toBeCloseTo(-1, 10)
    }
  })
  it('partial arcs, CCW and CW, across the 90 / 180 degree extremes', () => {
    const c = P(0, 0), pt = (deg: number) => P(Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180))
    // CCW 80 -> 100 degrees passes the top
    let b = loopBBox([{ kind: 'arc', a: pt(80), b: pt(100), c, r: 1, ccw: true }, { kind: 'line', a: pt(100), b: pt(80) }])
    expect(b.maxy).toBeCloseTo(1, 10)
    // CW 100 -> 80 passes the top too
    b = loopBBox([{ kind: 'arc', a: pt(100), b: pt(80), c, r: 1, ccw: false }, { kind: 'line', a: pt(80), b: pt(100) }])
    expect(b.maxy).toBeCloseTo(1, 10)
    // CW 80 -> 100 goes the long way round: passes 0, 270 and 180 degrees
    b = loopBBox([{ kind: 'arc', a: pt(80), b: pt(100), c, r: 1, ccw: false }, { kind: 'line', a: pt(100), b: pt(80) }])
    expect(b.maxx).toBeCloseTo(1, 10); expect(b.miny).toBeCloseTo(-1, 10); expect(b.minx).toBeCloseTo(-1, 10)
    expect(b.maxy).toBeCloseTo(Math.sin((80 * Math.PI) / 180), 10)
  })
  it('round outline datum: the bbox of a 4" disc is exactly 4" wide', () => {
    const b = loopBBox(circle(P(3, 3), 2))
    expect(b.maxx - b.minx).toBeCloseTo(4, 10)
    const r = loopBBox(rect(0, 0, 1, 2))
    expect(r).toEqual({ minx: 0, miny: 0, maxx: 1, maxy: 2 })
  })
})
