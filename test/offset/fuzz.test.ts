// 600 random filleted outlines x 3 tools: every loop offsetRight returns must pass the independent validator.
import { describe, expect, it } from 'vitest'
import { offsetRight } from '../../src/cam/offset'
import type { Loop } from '../../src/geom'
import { checkOffset } from './validate'
import { filleted, P, polygon, reverse, rng } from '../pocket/shapes'

const TOOLS = [0.0625, 0.09375, 0.125]

/** Notches / tabs of the last kind-2 outline (for diagnosing refusals). */
export const lastMeta: { feats: { x0: number; x1: number; dep: number }[]; hole: boolean; filleted: boolean } = { feats: [], hole: false, filleted: false }

export function outline(seed: number): Loop {
  const R = rng(seed)
  lastMeta.feats = []
  const kind = seed % 4
  let pts
  if (kind === 0 || kind === 1) {
    // star-shaped polygon (always simple): sorted angles, random radii
    const n = R.int(4, 14)
    // stratified angles keep every gap below 180 degrees, so the radial polygon is simple
    const angs = Array.from({ length: n }, (_, i) => ((i + R.range(-0.4, 0.4)) * Math.PI * 2) / n)
    pts = angs.map((a) => { const rad = R.range(0.25, 2); return P(rad * Math.cos(a), rad * Math.sin(a)) })
  } else if (kind === 2) {
    // rectangle with notches / tabs of random width on the top edge (some narrower than the tool)
    const w = R.range(1.5, 4), h = R.range(0.8, 2)
    pts = [P(0, 0), P(w, 0), P(w, h)]
    let x = w - R.range(0.1, 0.4)
    while (x > 0.4) {
      const nw = R.range(0.04, 0.5), dep = R.range(0.05, 0.6) * (R.next() < 0.6 ? -1 : 1)
      if (x - nw < 0.2) break
      pts.push(P(x, h), P(x, h + dep), P(x - nw, h + dep), P(x - nw, h))
      lastMeta.feats.push({ x0: x - nw, x1: x, dep })
      x -= nw + R.range(0.1, 0.6)
    }
    pts.push(P(0, h))
  } else {
    // polygon with near-tangent kinks and very short edges
    const n = R.int(6, 16)
    const angs = Array.from({ length: n }, (_, i) => (i / n) * Math.PI * 2)
    pts = angs.flatMap((a) => {
      const rad = R.range(0.8, 1.6)
      const p = P(rad * Math.cos(a), rad * Math.sin(a))
      if (R.next() < 0.4) {
        const e = [1e-6, 3e-6, 2e-5, 1e-4, 3e-4][R.int(0, 4)]
        return [p, P(p.x + e * Math.cos(a + 1.7), p.y + e * Math.sin(a + 1.7))]
      }
      return [p]
    })
  }
  const radii = pts.map(() => (R.next() < 0.3 ? 0 : [R.range(0.005, 0.05), R.range(0.05, 0.15), R.range(0.15, 0.5)][R.int(0, 2)]))
  lastMeta.filleted = R.next() < 0.5
  const l = lastMeta.filleted ? filleted(pts, radii) : polygon(pts)
  lastMeta.hole = R.next() >= 0.5
  return lastMeta.hole ? reverse(l) : l // profiles (CCW) and holes (CW)
}

describe.skipIf(!!process.env.NOFUZZ)('offset fuzz', () => {
  it('600 outlines x 3 tools: every returned loop is valid', { timeout: 120000 }, () => {
    let ok = 0, refused = 0
    const bad: string[] = []
    const reasons = new Map<string, number>()
    for (let seed = 1; seed <= 600; seed++) {
      const src = outline(seed)
      for (const d of TOOLS) {
        const res = offsetRight(src, d)
        if (!res.loop) {
          refused++
          const k = `kind ${seed % 4}: ` + (res.error ?? '').replace(/[\d.]+"/g, '#').slice(0, 90)
          reasons.set(k, (reasons.get(k) ?? 0) + 1)
          continue
        }
        const p = checkOffset(src, res.loop, d)
        if (p.length) bad.push(`seed ${seed} r=${d}: ${p.join('; ')}`)
        else ok++
      }
    }
    console.log(`offset fuzz: ${ok} valid, ${refused} refused, ${bad.length} INVALID`)
    console.log([...reasons].map(([k, n]) => `  ${n}x ${k}`).join('\n'))
    expect(bad.slice(0, 10)).toEqual([])
    expect(ok).toBeGreaterThan(900)
  })
})
