// Pockets whose outline the STEP importer flattened from B-splines / ellipses into many short LINE segments.
import { describe, expect, it } from 'vitest'
import { pocketRings } from '../../src/cam/pocket'
import { checkPocket } from './checker'
import { flatten, slot, wavy } from '../offset/curves'

describe('dense spline-flattened pockets', () => {
  it('0.5 in spline slot pocket: cleared with every tool that fits, verified independently', { timeout: 120000 }, () => {
    const o = flatten(slot, 3)
    expect(o.length).toBeGreaterThan(300)
    for (const r of [0.0625, 0.09375, 0.125]) {
      const t = performance.now()
      const res = pocketRings(o, [], [], r, 2 * r)
      const ms = performance.now() - t
      expect(`${res.error}`, `r=${r}`).toBe('undefined')
      const c = checkPocket(o, [], r, res.pieces)
      expect([c.uncut, c.leaves, c.wrongPieces]).toEqual([null, 0, 0])
      expect(ms).toBeLessThan(2000)
    }
    expect(pocketRings(o, [], [], 0.16, 0.32).error).toBeDefined() // wider than the slot
  })
  it('4 in wavy pocket with thousands of segments', { timeout: 120000 }, () => {
    const o = flatten(wavy, 4)
    expect(o.length).toBeGreaterThan(2000)
    const t = performance.now()
    const res = pocketRings(o, [], [], 0.125, 0.25)
    const ms = performance.now() - t
    expect(`${res.error}`).toBe('undefined')
    const c = checkPocket(o, [], 0.125, res.pieces)
    expect([c.uncut, c.leaves, c.wrongPieces]).toEqual([null, 0, 0])
    expect(ms).toBeLessThan(5000)
    console.log(`wavy pocket (${o.length} segments): ${ms.toFixed(0)} ms, ${res.pieces.length} pieces`)
  })
})
