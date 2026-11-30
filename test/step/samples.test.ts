// The three real samples import with no errors and exactly the features the pre-rebuild importer found
// (snapshot taken from the recovered code before any change, rounded to 1e-7 in).
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { detectFeatures } from '../../src/cam/features'
import { parseStep } from '../../src/step/parser'
import { circle, multi, plate, rect, roundRect, SolidSpec } from './fixture'

const snap = JSON.parse(readFileSync('test/step/samples.snapshot.json', 'utf8'))
const round = (x: unknown): unknown =>
  typeof x === 'number' ? Math.round(x * 1e7) / 1e7
    : Array.isArray(x) ? x.map(round)
      : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).filter(([, v]) => v !== undefined).map(([k, v]) => [k, round(v)])) : x

describe('real samples', () => {
  for (const f of ['l-plate', 'counterbore-plate', 'nested-sheet']) {
    const text = readFileSync(`public/samples/${f}.step`, 'utf8')
    it(`${f}: no errors, no warnings, same features as before`, () => {
      const m = parseStep(text)
      expect(m.errors).toEqual([])
      expect(m.warnings).toEqual([])
      const d = detectFeatures(m)
      expect(d.errors).toEqual([])
      const now = round({ unitName: d.unitName, warnings: d.warnings, parts: d.parts, features: d.features })
      expect(JSON.stringify(now)).toBe(JSON.stringify(snap[f]))
    })
  }
  it('nested sheet (690 KB) parses in well under a second', () => {
    const text = readFileSync('public/samples/nested-sheet.step', 'utf8')
    expect(text.length).toBeGreaterThan(680_000)
    parseStep(text) // warm up
    const t0 = performance.now()
    const m = parseStep(text)
    const ms = performance.now() - t0
    expect(m.solids.length).toBe(20)
    expect(ms).toBeLessThan(1000)
  })
  it('a 700 KB file of spline-edged parts parses in under a second', () => {
    const specs: SolidSpec[] = []
    for (let i = 0; i < 60; i++) {
      const x = (i % 10) * 5, y = Math.floor(i / 10) * 5
      const top = { curve: { k: 'bspline' as const, degree: 3, pts: [[x + 4, y + 3], [x + 3, y + 4], [x + 1, y + 2.5], [x, y + 3]] as [number, number][] } }
      specs.push(plate({
        name: `P${i}`,
        outline: [{ curve: { k: 'line', a: [x, y], b: [x + 4, y] } }, { curve: { k: 'line', a: [x + 4, y], b: [x + 4, y + 3] } }, top, { curve: { k: 'line', a: [x, y + 3], b: [x, y] } }],
        holes: [circle(x + 1, y + 1, 0.2), circle(x + 2, y + 1, 0.2), circle(x + 3, y + 1, 0.2), roundRect(x + 1.5, y + 1.6, x + 2.5, y + 2.2, 0.1)],
        pockets: [{ loop: rect(x + 0.5, y + 0.3, x + 3.5, y + 0.6), depth: 0.1 }],
        t: 0.5,
      }))
    }
    const text = multi(specs)
    expect(text.length).toBeGreaterThan(500_000)
    const t0 = performance.now()
    const m = parseStep(text)
    const ms = performance.now() - t0
    expect(m.errors).toEqual([])
    expect(m.solids).toHaveLength(60)
    expect(ms * (700_000 / text.length)).toBeLessThan(1000)
  })
  it('parsing is deterministic (S11)', () => {
    const text = readFileSync('public/samples/counterbore-plate.step', 'utf8')
    expect(JSON.stringify(parseStep(text))).toBe(JSON.stringify(parseStep(text)))
  })
})
