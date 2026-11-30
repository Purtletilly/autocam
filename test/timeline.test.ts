import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../src/step/parser'
import { detectFeatures } from '../src/cam/features'
import { defaultSettings, generate } from '../src/cam/toolpath'
import { materials, paramsFor, tools } from '../src/cam/library'
import { buildTimeline, stateAt } from '../src/cam/timeline'

const prog = (file: string, ti = 0, mi = 0) => {
  const det = detectFeatures(parseStep(readFileSync(`public/samples/${file}`, 'utf8')))
  return generate(det, tools[ti].diameter, paramsFor(tools[ti], materials[mi]), defaultSettings, new Set(det.features.map((f) => f.id)))
}

describe('timeline', () => {
  for (const file of ['l-plate.step', 'counterbore-plate.step', 'nested-sheet.step']) {
    it(`${file}: total time equals the cut-time estimate`, () => {
      const p = prog(file)
      const tl = buildTimeline(p)
      expect(tl.total).toBeGreaterThan(0)
      expect(Math.abs(tl.total / 60 - p.minutes) / p.minutes).toBeLessThan(0.002)
    })
  }

  it('segments are contiguous in time and in space, and every operation starts in order', () => {
    const tl = buildTimeline(prog('counterbore-plate.step'))
    tl.segs.forEach((s, i) => {
      if (i === 0) return
      const q = tl.segs[i - 1]
      expect(s.t0).toBeCloseTo(q.t1, 9)
      expect(Math.hypot(s.x0 - q.x1, s.y0 - q.y1, s.z0 - q.z1)).toBeLessThan(1e-9)
    })
    expect(tl.opStart).toHaveLength(tl.opName.length)
    expect([...tl.opStart].sort((a, b) => a - b)).toEqual(tl.opStart)
    expect(tl.opStart[0]).toBe(0)
  })

  it('starts raised at the origin and ends raised', () => {
    const p = prog('l-plate.step')
    const tl = buildTimeline(p)
    const a = stateAt(tl, 0)
    expect([a.x, a.y]).toEqual([0, 0])
    expect(a.z).toBeCloseTo(p.settings.clearHeight, 9)
    expect(stateAt(tl, tl.total).z).toBeCloseTo(p.settings.clearHeight, 9)
    expect(stateAt(tl, -5).idx).toBe(0)                       // clamps
    expect(stateAt(tl, tl.total + 99).z).toBeCloseTo(p.settings.clearHeight, 9)
  })

  it('on a full-circle hole the tool stays on the circle and reaches the far side at half time', () => {
    const p = prog('l-plate.step')                          // 3/16" holes, 1/8" tool: contour radius 0.03125
    const tl = buildTimeline(p)
    const seg = tl.segs.find((s) => s.arc)!
    const mid = (seg.t0 + seg.t1) / 2
    for (const f of [0.1, 0.25, 0.5, 0.8]) {
      const st = stateAt(tl, seg.t0 + (seg.t1 - seg.t0) * f)
      expect(Math.hypot(st.x - seg.arc!.cx, st.y - seg.arc!.cy)).toBeCloseTo(seg.arc!.r, 6)
    }
    const half = stateAt(tl, mid)
    expect(half.x).toBeCloseTo(2 * seg.arc!.cx - seg.x0, 6)  // opposite point of a full circle
    expect(half.y).toBeCloseTo(2 * seg.arc!.cy - seg.y0, 6)
    expect(Math.abs(seg.arc!.sweep)).toBeCloseTo(Math.PI * 2, 9)
  })

  it('plunges move only in Z, cuts stay at constant depth, and cutting runs below Z0', () => {
    const tl = buildTimeline(prog('nested-sheet.step'))
    for (const s of tl.segs) {
      if (s.kind === 'plunge') { expect(s.x1).toBe(s.x0); expect(s.y1).toBe(s.y0); expect(s.z1).toBeLessThan(s.z0) }
      if (s.kind === 'cut') { expect(s.z1).toBe(s.z0); expect(s.z0).toBeLessThan(0) }
    }
  })

  it('stateAt agrees with the segment it reports', () => {
    const tl = buildTimeline(prog('nested-sheet.step'))
    for (const f of [0.001, 0.2, 0.5, 0.77, 0.999]) {
      const t = tl.total * f
      const st = stateAt(tl, t)
      expect(tl.segs[st.idx].t0).toBeLessThanOrEqual(t)
      expect(tl.segs[st.idx].t1).toBeGreaterThanOrEqual(t)
    }
  })
})
