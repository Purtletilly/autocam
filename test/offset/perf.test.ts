import { describe, expect, it } from 'vitest'
import { offsetRight } from '../../src/cam/offset'
import { filleted, P, reverse } from '../pocket/shapes'
import { checkOffset } from './validate'

describe('offset performance', () => {
  it('a 100-segment filleted outline offsets in < 50 ms', () => {
    const n = 50
    const pts = Array.from({ length: n }, (_, i) => {
      const a = (i / n) * Math.PI * 2, rad = i % 2 ? 2 : 2.6
      return P(rad * Math.cos(a), rad * Math.sin(a))
    })
    const loop = filleted(pts, pts.map((_, i) => (i % 2 ? 0.05 : 0.08)))
    expect(loop.length).toBe(100)
    for (const l of [loop, reverse(loop)]) for (const d of [0.0625, 0.125]) {
      const times: number[] = []
      let res = offsetRight(l, d) // warm up
      for (let k = 0; k < 5; k++) {
        const t = performance.now()
        res = offsetRight(l, d)
        times.push(performance.now() - t)
      }
      const ms = times.sort((a, b) => a - b)[2] // median
      expect(res.error).toBeUndefined()
      expect(checkOffset(l, res.loop!, d)).toEqual([])
      expect(ms).toBeLessThan(50)
    }
  })
})
