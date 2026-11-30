// Outlines the STEP importer produces from B-splines / ellipses: thousands of short LINE segments, some only
// 0.0001 in long. offsetRight must return valid loops, without false refusals, in reasonable time.
import { describe, expect, it } from 'vitest'
import { offsetRight } from '../../src/cam/offset'
import type { Loop } from '../../src/geom'
import { checkOffset } from './validate'
import { P, polygon, reverse, rng } from '../pocket/shapes'

/** Closed curve sampled into segments whose lengths vary between 0.0001 and 0.003 in. */
export function flatten(f: (t: number) => { x: number; y: number }, seed: number): Loop {
  const R = rng(seed)
  const pts = []
  let t = 0
  while (t < 1) {
    pts.push(f(t))
    const p = f(t), q = f(Math.min(1, t + 1e-4))
    const speed = Math.hypot(q.x - p.x, q.y - p.y) / 1e-4
    t += (R.next() < 0.3 ? 0.0001 : R.range(0.0005, 0.003)) / speed
  }
  return polygon(pts.map((p) => P(p.x, p.y)))
}

// 4 in wavy "spline" outline (an ellipse with ripples)
export const wavy = (t: number) => {
  const a = t * 2 * Math.PI, rr = 1 + 0.08 * Math.sin(5 * a)
  return { x: 2 * rr * Math.cos(a), y: 1.3 * rr * Math.sin(a) }
}
// 0.5 in long slot, 0.3 in wide, its round ends flattened as an ellipse-ish spline
export const slot = (t: number) => {
  const a = t * 2 * Math.PI, c = Math.cos(a), s = Math.sin(a)
  const x = 0.25 * Math.sign(c) * Math.pow(Math.abs(c), 0.6) + 0.1 * c
  return { x, y: 0.15 * s }
}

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
