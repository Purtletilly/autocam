import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../src/step/parser'
import { detectFeatures } from '../src/cam/features'
import { generate, defaultSettings } from '../src/cam/toolpath'
import { materials, paramsFor, tools } from '../src/cam/library'
import { pocketRings } from '../src/cam/pocket'
import { Loop, V, v } from '../src/geom'
import { postOpenSBP } from '../src/post/opensbp'

const det = detectFeatures(parseStep(readFileSync('public/samples/counterbore-plate.step', 'utf8')))
const rect = (x0: number, y0: number, x1: number, y1: number, ccw = true): Loop => {
  const p = [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)]
  const l: Loop = p.map((a, i) => ({ kind: 'line', a, b: p[(i + 1) % 4] }))
  return ccw ? l : l.map((s) => ({ kind: 'line' as const, a: s.b, b: s.a })).reverse()
}

/** Densify closed polygons so a point-to-point distance check approximates point-to-path. */
const dense = (pieces: { pts: V[]; closed: boolean }[]) => pieces.flatMap(({ pts: r, closed }) => r.flatMap((a, i) => {
  if (!closed && i === r.length - 1) return [a]
  const b = r[(i + 1) % r.length]
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.004))
  return Array.from({ length: n }, (_, k) => v(a.x + ((b.x - a.x) * k) / n, a.y + ((b.y - a.y) * k) / n))
}))
const near = (pts: V[], p: V) => Math.min(...pts.map((q) => Math.hypot(q.x - p.x, q.y - p.y)))

describe('counterbore plate', () => {
  it('detects plate, 4 + 1 through holes and one round pocket with an island', () => {
    expect(det.parts[0].thickness).toBeCloseTo(0.25, 5)
    const b = det.parts[0].bbox
    expect(b.maxx - b.minx).toBeCloseTo(5, 3)
    expect(b.minx).toBeCloseTo(-2.5, 3) // file is centred on the origin
    const holes = det.features.filter((f) => f.kind === 'hole').map((f) => +(f.diameter!).toFixed(4)).sort()
    expect(holes).toEqual([0.25, 0.25, 0.25, 0.25, 3])
    const pockets = det.features.filter((f) => f.kind === 'pocket')
    expect(pockets).toHaveLength(1)
    expect(pockets[0].label).toMatch(/Round pocket Ø4\.0000" × 0\.1250" deep/)
    expect(pockets[0].islands).toHaveLength(1)
    expect(det.features.filter((f) => f.kind === 'profile')).toHaveLength(1)
    expect(det.warnings).toEqual([])
  })

  it('pocket rings cover the whole 1.5"-2.0" annulus and never leave it', { timeout: 60000 }, () => {
    const f = det.features.find((x) => x.kind === 'pocket')!
    const r = 0.0625
    const res = pocketRings(f.loop, f.islands!, [], r, 0.125)
    expect(res.error).toBeUndefined()
    const path = dense(res.pieces)
    for (const q of path) {
      const d = Math.hypot(q.x, q.y)
      expect(d).toBeGreaterThan(1.5 + r - 0.002) // keeps off the bore wall
      expect(d).toBeLessThan(2.0 - r + 0.002)    // and the pocket wall
    }
    let worst = 0
    for (let a = 0; a < 360; a += 6) for (let rad = 1.5; rad <= 2.0; rad += 0.05) {
      const p = v(rad * Math.cos((a * Math.PI) / 180), rad * Math.sin((a * Math.PI) / 180))
      worst = Math.max(worst, near(path, p))
    }
    expect(worst).toBeLessThanOrEqual(r + 0.003)
  })

  it('program order: pocket, holes, profile; 1/8" bit; sane G-code', () => {
    const tool = tools[0], mat = materials[0]
    const prog = generate(det, tool.diameter, paramsFor(tool, mat), defaultSettings, new Set(det.features.map((f) => f.id)))
    expect(prog.warnings.filter((w) => !/plunge/.test(w))).toEqual([])
    // screw holes (the four 1/4" holes) -> pocket -> the 3" bore -> outline
    expect(prog.ops.map((o) => o.name.replace(/\(.*\)/, '').replace(/ Ø[\d.]+" × [\d.]+" deep/, '').trim()))
      .toEqual(['Hole Ø0.2500"', 'Hole Ø0.2500"', 'Hole Ø0.2500"', 'Hole Ø0.2500"', 'Round pocket', 'Hole Ø3.0000"', 'Outer profile'])
    const pocket = prog.ops.find((o) => o.kind === 'pocket')!.cmds
    const zs = [...new Set(pocket.filter((c) => c.t === 'plunge').map((c) => (c as { z: number }).z))]
    expect(zs).toHaveLength(1)               // 0.125" deep, polycarbonate stepdown 0.125"
    expect(zs[0]).toBeCloseTo(-0.125, 4)     // floor, no overcut on a pocket
    const ngc = postOpenSBP(prog, { part: 'cb', tool: '1/8"', material: 'Polycarbonate', toolNumber: 1 })
    expect(ngc).toContain("' Round pocket")
    // aluminum: 50% stepdown => 2 pocket passes
    const al = generate(det, tool.diameter, paramsFor(tool, materials[1]), defaultSettings, new Set(det.features.map((f) => f.id)))
    expect(al.ops.find((o) => o.kind === 'pocket')!.passes).toBe(2)
  })

  it('1/4" tool: pocket still fits (0.5" wide ring), 1/4" holes plunged with no warning', () => {
    const tool = tools[2]
    const prog = generate(det, tool.diameter, paramsFor(tool, materials[0]), defaultSettings, new Set(det.features.map((f) => f.id)))
    expect(prog.ops.some((o) => o.kind === 'pocket')).toBe(true)
    expect(prog.warnings.some((w) => /same size|plunge/.test(w))).toBe(false)
    expect(prog.ops.filter((o) => o.kind === 'hole' && o.cmds.some((c) => c.t === 'arc' || c.t === 'cut'))).toHaveLength(1) // only the 3" bore is contoured
  })
})

describe('shoulder (pocket open to the part edge)', () => {
  const profile = rect(0, 0, 4, 4)
  const strip = rect(0, 0, 4, 1) // full-width shoulder along the bottom edge
  const r = 0.0625

  it('tool runs off the edge so the edge is cut clean; never cuts into the wall above', { timeout: 60000 }, () => {
    const res = pocketRings(strip, [], [profile], r, 0.125)
    expect(res.error).toBeUndefined()
    const path = dense(res.pieces)
    expect(Math.min(...path.map((p) => p.y))).toBeLessThan(-r + 0.01)  // reaches r outside the edge
    // The wall above the shoulder (y > 1, inside the part) must stay untouched by the tool disc.
    for (let x = 0.05; x <= 3.95; x += 0.05) for (let y = 1.004; y <= 1.5; y += 0.05)
      expect(near(path, v(x, y))).toBeGreaterThanOrEqual(r - 0.003)
    let worst = 0
    for (let x = 0; x <= 4; x += 0.05) for (let y = 0; y <= 1; y += 0.025) worst = Math.max(worst, near(path, v(x, y)))
    expect(worst).toBeLessThanOrEqual(r + 0.003)
  })

  it('without the profile the edge strip would be left uncut (why the rule exists)', () => {
    const path = dense(pocketRings(strip, [], [], r, 0.125).pieces)
    expect(near(path, v(2, 0))).toBeGreaterThan(r - 0.002)
  })

  it('too narrow for the tool reports an error', () => {
    expect(pocketRings(rect(0, 0, 2, 0.1), [], [], r, 0.125).error).toMatch(/narrower/)
  })
})
