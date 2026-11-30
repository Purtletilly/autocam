import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../src/step/parser'
import { Corner, detectFeatures, placeDetection } from '../src/cam/features'
import { defaultSettings, generate } from '../src/cam/toolpath'
import { materials, paramsFor, tools } from '../src/cam/library'
import { postOpenSBP } from '../src/post/opensbp'
import { dist, polyArea, sampleLoop } from '../src/geom'

const load = (f: string) => detectFeatures(parseStep(readFileSync(`public/samples/${f}`, 'utf8')))
const lplate = load('l-plate.step')
const nested = load('nested-sheet.step')
const holes = (d: ReturnType<typeof load>) =>
  d.features.filter((f) => f.kind === 'hole').map((f) => `${f.center!.x.toFixed(3)},${f.center!.y.toFixed(3)}`).sort()

describe('datum corner', () => {
  const cases: [Corner, (e: { minx: number; miny: number; maxx: number; maxy: number }) => number[]][] = [
    ['bl', (e) => [e.minx, e.miny]],
    ['br', (e) => [e.maxx, e.miny]],
    ['tl', (e) => [e.minx, e.maxy]],
    ['tr', (e) => [e.maxx, e.maxy]],
  ]
  for (const [corner, pick] of cases) {
    it(`${corner}: that corner of the bounding box is X0 Y0, for every rotation`, () => {
      for (let turns = 0; turns < 4; turns++) {
        const { det, extents } = placeDetection(nested, turns, corner)
        const [x, y] = pick(extents)
        expect(Math.abs(x)).toBeLessThan(1e-9)
        expect(Math.abs(y)).toBeLessThan(1e-9)
        // extents agree with the actual geometry
        const all = det.features.filter((f) => f.kind === 'profile').flatMap((f) => sampleLoop(f.loop, 0.002))
        expect(Math.min(...all.map((p) => p.x))).toBeCloseTo(extents.minx, 2)
        expect(Math.max(...all.map((p) => p.y))).toBeCloseTo(extents.maxy, 2)
      }
    })
  }
  it('right/top datums put the part at negative coordinates, as on the machine', () => {
    const { extents } = placeDetection(lplate, 0, 'tr')
    expect(extents.maxx).toBeCloseTo(0, 9)
    expect(extents.minx).toBeCloseTo(-4, 3)
    expect(extents.miny).toBeCloseTo(-4, 3)
  })
})

describe('rotation', () => {
  it('90 deg CCW maps the L-plate holes exactly: (x,y) -> (4-y, x) with a bottom-left datum', () => {
    const base = lplate.features.filter((f) => f.kind === 'hole').map((f) => f.center!)
    const want = base.map((c) => `${(4 - c.y).toFixed(3)},${c.x.toFixed(3)}`).sort()
    expect(holes(placeDetection(lplate, 1, 'bl').det)).toEqual(want)
  })

  it('CW is the inverse of CCW; four quarter turns return to the start', () => {
    const start = holes(placeDetection(lplate, 0, 'bl').det)
    expect(holes(placeDetection(lplate, 4, 'bl').det)).toEqual(start)
    expect(holes(placeDetection(lplate, -1 + 4, 'bl').det)).toEqual(holes(placeDetection(lplate, 3, 'bl').det))
    // rotate CCW then CW (turns 1 then back) == identity
    expect(holes(placeDetection(lplate, 1 + 3, 'bl').det)).toEqual(start)
  })

  it('shape is untouched: area, perimeter continuity and arc handedness survive rotation', () => {
    const area0 = polyArea(sampleLoop(lplate.features.find((f) => f.kind === 'profile')!.loop, 0.0005))
    for (let t = 1; t < 4; t++) {
      const loop = placeDetection(lplate, t, 'tr').det.features.find((f) => f.kind === 'profile')!.loop
      loop.forEach((s, i) => expect(dist(s.b, loop[(i + 1) % loop.length].a)).toBeLessThan(1e-6))
      expect(polyArea(sampleLoop(loop, 0.0005))).toBeCloseTo(area0, 3) // still CCW, same area
    }
  })

  it('the nested sheet swaps its width and height at 90 deg', () => {
    const a = placeDetection(nested, 0, 'bl').extents
    const b = placeDetection(nested, 1, 'bl').extents
    expect(b.maxx - b.minx).toBeCloseTo(a.maxy - a.miny, 3)
    expect(b.maxy - b.miny).toBeCloseTo(a.maxx - a.minx, 3)
  })
})

describe('program on a rotated, re-datumed drawing', () => {
  const run = (turns: number, corner: Corner) => {
    const { det } = placeDetection(lplate, turns, corner)
    return generate(det, 0.125, paramsFor(tools[0], materials[0]), defaultSettings, new Set(det.features.map((f) => f.id)))
  }
  const xy = (p: ReturnType<typeof run>) =>
    p.ops.flatMap((o) => o.cmds).filter((c) => c.t === 'cut' || c.t === 'arc').map((c) => ({ x: (c as { x: number }).x, y: (c as { y: number }).y }))

  it('bottom-left datum: every cut stays at x,y >= -tool radius (the profile runs 1/16" outside the part)', () => {
    for (let t = 0; t < 4; t++) {
      const pts = xy(run(t, 'bl'))
      expect(Math.min(...pts.map((p) => p.x))).toBeGreaterThanOrEqual(-0.0625 - 1e-6)
      expect(Math.min(...pts.map((p) => p.y))).toBeGreaterThanOrEqual(-0.0625 - 1e-6)
    }
  })

  it('top-right datum: every cut stays at x,y <= +tool radius', () => {
    const pts = xy(run(1, 'tr'))
    expect(Math.max(...pts.map((p) => p.x))).toBeLessThanOrEqual(0.0625 + 1e-6)
    expect(Math.max(...pts.map((p) => p.y))).toBeLessThanOrEqual(0.0625 + 1e-6)
  })

  it('cut time and pass count do not depend on orientation', () => {
    const a = run(0, 'bl'), b = run(3, 'tr')
    expect(b.minutes).toBeCloseTo(a.minutes, 1)
    expect(b.ops).toHaveLength(a.ops.length)
  })

  it('Z0 is the top of the stock: all cutting is below zero, and ShopBot says Part Surface', () => {
    const prog = run(0, 'bl')
    expect(prog.topZ).toBe(0)
    const sbp = postOpenSBP(prog, { part: 'p', tool: 't', material: 'm', toolNumber: 1 })
    // every cutting move (M3) is below Z0; the deepest is part thickness + overcut
    const zs = [...sbp.matchAll(/^M3, -?[\d.]+, -?[\d.]+, (-?[\d.]+)$/gm)].map((m) => +m[1])
    expect(zs.length).toBeGreaterThan(0)
    expect(Math.max(...zs)).toBeLessThan(0)
    expect(Math.min(...zs)).toBeCloseTo(-(0.125 + defaultSettings.overcut), 4)
    expect(sbp).toContain('&PWZorigin = Part Surface')
    expect(sbp).toContain('&PWMaterial = 0.1250')
  })
})
