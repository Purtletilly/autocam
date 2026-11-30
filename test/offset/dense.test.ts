// Outlines the STEP importer produces from B-splines / ellipses: thousands of short LINE segments, some only
// 0.0001 in long. offsetRight must return valid loops, without false refusals, in reasonable time.
import { describe, expect, it } from 'vitest'
import { offsetRight } from '../../src/cam/offset'
import { checkOffset } from './validate'
import { reverse } from '../pocket/shapes'
import { flatten, slot, wavy } from './curves'

describe('dense spline-flattened outlines', () => {
  it('4 in wavy outline with thousands of tiny segments: profile and hole', { timeout: 60000 }, () => {
    const l = flatten(wavy, 1)
    expect(l.length).toBeGreaterThan(2000)
    for (const loop of [l, reverse(l)]) for (const d of [0.0625, 0.125]) {
      const t = performance.now()
      const res = offsetRight(loop, d)
      const ms = performance.now() - t
      expect(`${res.error} ${ms.toFixed(0)}`).toMatch(/^undefined/)
      expect(checkOffset(loop, res.loop!, d)).toEqual([])
      expect(ms).toBeLessThan(1500)
    }
  })
  it('0.5 in spline slot (hole): valid with tools that fit, refused only when the slot is narrower', { timeout: 60000 }, () => {
    const hole = reverse(flatten(slot, 2))
    expect(hole.length).toBeGreaterThan(300)
    for (const d of [0.0625, 0.09375, 0.125]) {
      const res = offsetRight(hole, d)
      expect(`${res.error}`).toMatch(/^undefined/)
      expect(checkOffset(hole, res.loop!, d)).toEqual([])
      expect(res.loop!.every((s) => s.kind === 'line' || Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) > 1.5e-4)).toBe(true)
    }
    expect(offsetRight(hole, 0.16).error).toMatch(/too small/)
  })
})
