// Reproductions of the known pocket bugs (docs/REBUILD.md "Known bugs"), judged by the independent checker.
import { describe, expect, it } from 'vitest'
import { pocketRings } from '../../src/cam/pocket'
import { checkPocket } from './checker'
import { circle, filleted, P, polygon, rect, reverse } from './shapes'

const clean = (c: ReturnType<typeof checkPocket>) => ({ uncut: c.uncut === null, leaves: c.leaves === 0, wrongPieces: c.wrongPieces })

describe('M-2: the innermost lap is kept however small', () => {
  it('square pocket just wider than the tool', () => {
    for (const side of [0.126, 0.127, 0.13, 0.135]) {
      const o = rect(0, 0, side, side)
      const res = pocketRings(o, [], [], 0.0625, 0.125)
      expect(res.error).toBeUndefined()
      expect(res.pieces.length, `side ${side}`).toBeGreaterThan(0)
      expect(clean(checkPocket(o, [], 0.0625, res.pieces))).toEqual({ uncut: true, leaves: true, wrongPieces: 0 })
    }
  })
})

describe('M-3: no standing wall / cusp left in L-shapes, islands, plain rectangles', () => {
  const cases: [string, ReturnType<typeof rect>, ReturnType<typeof rect>[], number][] = [
    ['L-shape', polygon([P(0, 0), P(1.5, 0), P(1.5, 0.6), P(0.6, 0.6), P(0.6, 1.5), P(0, 1.5)]), [], 0.0625],
    ['L-shape narrow', polygon([P(0, 0), P(1.2, 0), P(1.2, 0.45), P(0.45, 0.45), P(0.45, 1.2), P(0, 1.2)]), [], 0.0625],
    ['rect island', rect(0, 0, 2, 1.2), [reverse(rect(0.4, 0.4, 1.0, 0.8))], 0.0625],
    ['disc with offset round island', circle(P(0, 0), 1), [reverse(circle(P(0.3, 0), 0.3))], 0.0625],
    ['square, 1/4" tool', rect(0, 0, 1, 1), [], 0.125],
  ]
  for (const [name, o, isl, r] of cases) {
    it(name, () => {
      const res = pocketRings(o, isl, [], r, 2 * r)
      expect(res.error).toBeUndefined()
      expect(clean(checkPocket(o, isl, r, res.pieces))).toEqual({ uncut: true, leaves: true, wrongPieces: 0 })
    })
  }
})

describe('M-4: the reach check refuses any unreachable strip wider than a sliver', () => {
  it('island 0.03" from the wall (narrower than 0.6 r)', () => {
    const o = rect(0, 0, 2, 1), isl = [reverse(rect(0.03, 0.3, 1.0, 0.7))]
    const res = pocketRings(o, isl, [], 0.0625, 0.125)
    expect(res.error).toMatch(/cannot reach/)
  })
})

describe('inside corners smaller than the tool radius are the normal remnant', () => {
  it('pocket with 0.03" inside corner radii is not refused (1/8 .. 1/4 tools)', () => {
    const o = filleted([P(0, 0), P(1, 0), P(1, 1), P(0, 1)], [0.03, 0.03, 0.03, 0.03])
    for (const r of [0.0625, 0.09375, 0.125]) {
      const res = pocketRings(o, [], [], r, 2 * r)
      expect(res.error, `r=${r}`).toBeUndefined()
      expect(clean(checkPocket(o, [], r, res.pieces))).toEqual({ uncut: true, leaves: true, wrongPieces: 0 })
    }
  })
})

describe('corners on the open part edge are cut, not exempted', () => {
  it('L-shaped shoulder round a part corner', () => {
    const part = rect(0, 0, 4, 4)
    const sh = polygon([P(0, 0), P(4, 0), P(4, 0.5), P(0.5, 0.5), P(0.5, 4), P(0, 4)])
    const res = pocketRings(sh, [], [part], 0.0625, 0.125)
    expect(res.error).toBeUndefined()
    // only the one inside corner at (0.5, 0.5) is a wall-wall corner, and it is reflex: no exemption at all
    const c = checkPocket(sh, [], 0.0625, res.pieces, { exempt: [], mayLeave: true })
    expect(c.uncut).toBeNull()
  })
  it('end of a strip shoulder (wall on one side only)', () => {
    const part = rect(0, 0, 4, 4)
    const sh = rect(0, 0, 4, 0.7)
    const res = pocketRings(sh, [], [part], 0.0625, 0.125)
    expect(res.error).toBeUndefined()
    expect(checkPocket(sh, [], 0.0625, res.pieces, { exempt: [], mayLeave: true }).uncut).toBeNull()
  })
})
