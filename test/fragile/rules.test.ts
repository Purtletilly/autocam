// Fragile geometry: negatives, threshold boundaries, off switches, invariance, settings, generate() hook, speed.
import { describe, expect, it } from 'vitest'
import { Detection, placeDetection, rotateDetection, translateDetection } from '../../src/cam/features'
import { analyzeFragile, clearFragileCache, validateFragileSettings } from '../../src/cam/fragile'
import { materials, paramsFor, tools } from '../../src/cam/library'
import { defaultSettings, generate, Settings, validateSettings } from '../../src/cam/toolpath'
import { Loop } from '../../src/geom'
import { circle, polygon, rect, rng, roundRect } from '../step/fixture'
import { checkMessage, circL, handDet, partDet, rectL, run, S0, sampleDet } from './helpers'

const SAMPLES = ['l-plate', 'counterbore-plate', 'nested-sheet']
const FRAGILE_RE = /thin |floor skin|small-part|fragile/

describe('normal parts report nothing', () => {
  it('the three samples report nothing (analysis and generate, every tool)', () => {
    for (const n of SAMPLES) {
      const det = sampleDet(n)
      expect(run(det).findings, n).toEqual([])
      for (const t of tools) {
        const p = generate(det, t.diameter, paramsFor(t, materials[0]), defaultSettings, new Set(det.features.map((f) => f.id)))
        expect([...p.errors, ...p.warnings].filter((m) => FRAGILE_RE.test(m)), `${n} ${t.name}`).toEqual([])
      }
    }
  })
  it('convex corners are not thin: square, rounded and 60/90/120 degree corners', () => {
    expect(run(partDet({ outline: rect(0, 0, 2, 2), t: 0.25 })).findings).toEqual([])
    expect(run(partDet({ outline: roundRect(0, 0, 2, 2, 0.01), t: 0.25 })).findings).toEqual([])
    expect(run(partDet({ outline: roundRect(0, 0, 2, 2, 0.03), t: 0.25 })).findings).toEqual([])
    // triangle with a 60 degree corner, a pentagon-ish part with a 120 degree corner
    expect(run(partDet({ outline: polygon([[0, 0], [3, 0], [1.5, 1.5 * Math.sqrt(3)]]), t: 0.25 })).findings).toEqual([])
    expect(run(partDet({ outline: polygon([[0, 0], [3, 0], [3, 2], [1.5, 2.87], [0, 2]]), t: 0.25 })).findings).toEqual([])
    // square cutout corners (inside the part) and a 45 degree point of a cutout
    expect(run(partDet({ outline: rect(0, 0, 4, 4), holes: [rect(1, 1, 3, 3), polygon([[0.3, 3.3], [0.8, 3.3], [0.3, 3.8]])], t: 0.25 })).findings).toEqual([])
  })
  it('a part with holes, slots, a counterbore, shoulders and a stepped pocket, all >= 0.1 in apart (hand-built)', () => {
    const det = handDet([{
      t: 0.5, outline: rectL(0, 0, 6, 4),
      holes: [circL(0.5, 0.5, 0.125), circL(0.85, 0.5, 0.125), rectL(1.5, 0.3, 3, 0.6), circL(5.5, 3.5, 0.2), circL(4.5, 1.5, 0.4)],
      pockets: [
        { loop: circL(4.5, 1.5, 0.7), islands: [circL(4.5, 1.5, 0.4)], floorZ: 0.3 }, // counterbore: island = through hole
        { loop: rectL(0, 3, 2, 4), floorZ: 0.25 }, // shoulder open to two part edges
        { loop: rectL(2.3, 3.6, 4, 4), floorZ: 0.4 }, // rabbet along the top edge
        { loop: rectL(2.5, 1.2, 3.4, 2.4), floorZ: 0.1 }, // floor skin 0.1
        { loop: rectL(2.7, 1.4, 3.2, 2.2), floorZ: 0.06 }, // stepped: deeper pocket inside it, skin exactly 0.06
      ],
    }])
    expect(run(det).findings.map((f) => f.message)).toEqual([])
  })
  it('the counterbore ring floor (island = through hole) leaves no slivers, at many sizes and positions', () => {
    for (let k = 0; k < 12; k++) {
      const c = { x: 1.37 * k - 3.1, y: 0.71 * k + 0.3 }, R = 0.3 + 0.17 * k
      const det = handDet([{
        t: 0.25, outline: rectL(c.x - R - 0.5, c.y - R - 0.5, c.x + R + 0.5, c.y + R + 0.5), holes: [circL(c.x, c.y, R * 0.75)],
        pockets: [{ loop: circL(c.x, c.y, R), islands: [circL(c.x, c.y, R * 0.75)], floorZ: 0.125 }],
      }])
      expect(run(det).findings, `case ${k}`).toEqual([])
    }
  })
  it('a shoulder 0.02 in from a hole is still found (shared edges do not hide thin places)', () => {
    const det = handDet([{ t: 0.5, outline: rectL(0, 0, 4, 3), holes: [rectL(1, 1, 3, 2.48)], pockets: [{ loop: rectL(0, 2.5, 4, 3), floorZ: 0.25 }] }])
    const r = run(det)
    expect(r.findings.map((f) => [f.kind, f.severity])).toEqual([['wall', 'error']])
    expect(Math.abs(r.findings[0].value - 0.02)).toBeLessThan(0.0005)
    expect(r.findings[0].depth).toEqual([0, 0.25])
  })
  it('fuzz: 60 random parts with every gap >= 0.08 in report nothing', () => {
    const rand = rng(7)
    for (let k = 0; k < 60; k++) {
      const W = 2 + rand() * 4, H = 2 + rand() * 3
      const holes: ReturnType<typeof circle>[] = []
      const placed: { x: number; y: number; r: number }[] = []
      for (let tries = 0; tries < 40 && holes.length < 6; tries++) {
        const r = 0.05 + rand() * 0.4
        const x = r + 0.08 + rand() * (W - 2 * r - 0.16), y = r + 0.08 + rand() * (H - 2 * r - 0.16)
        if (placed.some((q) => Math.hypot(q.x - x, q.y - y) < q.r + r + 0.08)) continue
        placed.push({ x, y, r })
        holes.push(circle(x, y, r))
      }
      const r = run(partDet({ outline: rect(0, 0, W, H), holes, t: 0.25 }))
      expect(r.findings.map((f) => f.message), `case ${k}`).toEqual([])
    }
  })
})

describe('threshold boundaries (below is strict)', () => {
  const wall = (w: number) => partDet({ outline: rect(0, 0, 4, 3), holes: [rect(0.5, 0.5, 3.5, 3 - w)], t: 0.25 })
  it('exactly 0.06: nothing; 0.059: warning', () => {
    expect(run(wall(0.06)).findings).toEqual([])
    expect(run(wall(0.0599)).findings).toEqual([]) // inside the 0.0003 in chord allowance
    expect(run(wall(0.059)).findings.map((f) => f.severity)).toEqual(['warning'])
  })
  it('exactly 0.03: warning, not a block; 0.029: block', () => {
    expect(run(wall(0.03)).findings.map((f) => f.severity)).toEqual(['warning'])
    const b = run(wall(0.029))
    expect(b.findings.map((f) => f.severity)).toEqual(['error'])
    expect(b.errors[0]).toMatch(/thin wall 0\.029 in thick .* below the 0\.030 in block limit/)
  })
  it('floor skin exactly at the limits', () => {
    const fl = (skin: number) => partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(1, 1, 3, 2), depth: 0.5 - skin }], t: 0.5 })
    expect(run(fl(0.06)).findings).toEqual([])
    expect(run(fl(0.03)).findings.map((f) => f.severity)).toEqual(['warning'])
    expect(run(fl(0.029)).findings.map((f) => f.severity)).toEqual(['error'])
  })
  it('custom limits are used and named', () => {
    const r = run(wall(0.09), { thinWarn: 0.1, thinBlock: 0.05 })
    expect(r.findings).toHaveLength(1)
    expect(r.warnings[0]).toMatch(/thin wall 0\.090 in thick .* below the 0\.100 in warning limit/)
    expect(run(wall(0.04), { thinWarn: 0.1, thinBlock: 0.05 }).errors[0]).toMatch(/below the 0\.050 in block limit/)
  })
})

describe('off switches (0)', () => {
  const w = partDet({ outline: rect(0, 0, 4, 3), holes: [rect(0.5, 0.5, 3.5, 2.98)], t: 0.25 }) // 0.02 wall
  it('thinBlock 0: no block, still a warning', () => {
    const r = run(w, { thinBlock: 0 })
    expect(r.errors).toEqual([])
    expect(r.findings.map((f) => f.severity)).toEqual(['warning'])
  })
  it('thinWarn 0: no warning, still a block (and a 0.045 wall says nothing)', () => {
    expect(run(w, { thinWarn: 0 }).findings.map((f) => f.severity)).toEqual(['error'])
    const w45 = partDet({ outline: rect(0, 0, 4, 3), holes: [rect(0.5, 0.5, 3.5, 2.955)], t: 0.25 })
    expect(run(w45, { thinWarn: 0 }).findings).toEqual([])
  })
  it('both 0: no thin or floor-skin check at all', () => {
    expect(run(w, { thinWarn: 0, thinBlock: 0 }).findings).toEqual([])
    const fl = partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(1, 1, 3, 2), depth: 0.49 }], t: 0.5 })
    expect(run(fl, { thinWarn: 0, thinBlock: 0 }).findings).toEqual([])
  })
  it('smallPartWarn 0: no small-part warning', () => {
    const small = partDet({ outline: rect(0, 0, 0.5, 0.5), t: 0.25 })
    expect(run(small).findings.map((f) => f.kind)).toEqual(['small'])
    expect(run(small, { smallPartWarn: 0 }).findings).toEqual([])
  })
})

describe('invariance (S14)', () => {
  const det = partDet({
    outline: rect(0, 0, 4, 3), t: 0.5,
    holes: [circle(1, 1.5, 0.25), circle(1.54, 1.5, 0.25), rect(2.5, 0.5, 3.5, 2.98)],
    pockets: [{ loop: rect(0.5, 2.1, 2, 2.6), depth: 0.48 }],
  })
  const base = run(det)
  /** kind, severity and value (sampling of rotated arcs may move a value by 1e-4; the allowance is 3e-4) */
  const sig = (d: Detection) => {
    const r = run(d).findings.map((f) => ({ k: `${f.kind}:${f.severity}`, v: f.value })).sort((a, b) => (a.k < b.k ? -1 : 1))
    const b = base.findings.map((f) => ({ k: `${f.kind}:${f.severity}`, v: f.value })).sort((a, b) => (a.k < b.k ? -1 : 1))
    expect(r.map((x) => x.k)).toEqual(b.map((x) => x.k))
    r.forEach((x, i) => expect(Math.abs(x.v - b[i].v), x.k).toBeLessThan(2e-4))
    return r.map((x) => x.k)
  }
  it('base case finds a web, a wall and a floor skin', () => {
    expect(base.findings.map((f) => f.kind).sort()).toEqual(['floor', 'wall', 'web'])
  })
  it('translation moves the locations and nothing else', () => {
    const moved = translateDetection(det, 13.7, -5.25)
    const r = run(moved)
    expect(sig(moved)).toEqual(sig(det))
    for (const f of r.findings) {
      const g = base.findings.find((x) => x.kind === f.kind)!
      expect(f.at.x - g.at.x).toBeCloseTo(13.7, 3)
      expect(f.at.y - g.at.y).toBeCloseTo(-5.25, 3)
    }
  })
  it('quarter turns and every datum corner give the same values', () => {
    for (let k = 1; k < 4; k++) expect(sig(rotateDetection(det, k)), `turns ${k}`).toEqual(sig(det))
    for (const c of ['bl', 'br', 'tl', 'tr'] as const) for (let k = 0; k < 4; k++) expect(sig(placeDetection(det, k, c).det)).toEqual(sig(det))
  })
  it('a 90 degree turn maps the location exactly', () => {
    const r = run(rotateDetection(det, 1))
    for (const f of r.findings) {
      const g = base.findings.find((x) => x.kind === f.kind)!
      expect(f.at.x).toBeCloseTo(-g.at.y, 2)
      expect(f.at.y).toBeCloseTo(g.at.x, 2)
    }
  })
})

describe('settings', () => {
  it('defaults are 0.06 / 0.03 / 1.0 and valid', () => {
    expect([defaultSettings.thinWarn, defaultSettings.thinBlock, defaultSettings.smallPartWarn]).toEqual([0.06, 0.03, 1])
    expect(validateFragileSettings(defaultSettings)).toEqual([])
    expect(validateSettings(defaultSettings)).toEqual([])
  })
  const bad: [Partial<Settings>, RegExp][] = [
    [{ thinWarn: -0.01 }, /^Thin material warning limit is -0\.01 in; it must be between 0 \(off\) and 1 in\.$/],
    [{ thinWarn: 1.5, thinBlock: 0.03 }, /^Thin material warning limit is 1\.5 in/],
    [{ thinWarn: NaN }, /^Thin material warning limit is not a number in/],
    [{ thinBlock: undefined as unknown as number }, /^Thin material block limit is missing in/],
    [{ thinBlock: -1 }, /^Thin material block limit is -1 in/],
    [{ thinBlock: 0.07 }, /^Thin material block limit \(0\.07 in\) is larger than the warning limit \(0\.06 in\); it must be the same or smaller\.$/],
    [{ smallPartWarn: -1 }, /^Small part warning size is -1 in; it must be between 0 \(off\) and 12 in\.$/],
    [{ smallPartWarn: 13 }, /^Small part warning size is 13 in/],
    [{ smallPartWarn: Infinity }, /^Small part warning size is infinite in/],
  ]
  for (const [s, re] of bad) {
    it(`${JSON.stringify(s)} -> one error, the generator writes no motion`, () => {
      const st = { ...defaultSettings, ...s }
      const e = validateSettings(st)
      expect(e).toHaveLength(1)
      expect(e[0]).toMatch(re)
      checkMessage(e[0].replace(/not a number|missing|infinite/, ''))
      const det = sampleDet('l-plate')
      const p = generate(det, 0.125, paramsFor(tools[0], materials[0]), st, new Set(det.features.map((f) => f.id)))
      expect(p.ops).toEqual([])
      expect(p.errors).toEqual(e)
    })
  }
  it('allowed edge values: 0 everywhere, block = warn, warn 0 with any block, 1 and 12', () => {
    for (const s of [
      { thinWarn: 0, thinBlock: 0, smallPartWarn: 0 }, { thinWarn: 0.05, thinBlock: 0.05, smallPartWarn: 12 },
      { thinWarn: 0, thinBlock: 0.03, smallPartWarn: 1 }, { thinWarn: 1, thinBlock: 1, smallPartWarn: 1 },
    ]) expect(validateFragileSettings(s), JSON.stringify(s)).toEqual([])
  })
})

describe('generate() hook', () => {
  const gen = (det: Detection, s: Partial<Settings> = {}) =>
    generate(det, 0.125, paramsFor(tools[0], materials[0]), { ...defaultSettings, ...s }, new Set(det.features.map((f) => f.id)))
  it('below thinBlock -> Program.errors (the file is blocked), the cuts are still made', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [circle(1, 1.5, 0.25), circle(1.52, 1.5, 0.25)], t: 0.25 })
    const p = gen(det)
    const fr = p.errors.filter((m) => /thin web/.test(m))
    expect(fr).toHaveLength(1)
    expect(fr[0]).toMatch(/^Part: thin web between openings 0\.02\d in thick at X 1\.26\d Y 1\.\d{3}, through the full thickness \(Z 0 to Z -0\.250\) - below the 0\.030 in block limit\./)
    expect(p.ops.length).toBeGreaterThan(0)
  })
  it('below thinWarn and small parts -> Program.warnings only', () => {
    const det = partDet({ outline: rect(0, 0, 3, 0.9), holes: [rect(0.5, 0.3, 2.5, 0.855)], t: 0.25 })
    const p = gen(det)
    expect(p.errors.filter((m) => FRAGILE_RE.test(m))).toEqual([])
    expect(p.warnings.filter((m) => /thin wall 0\.045/.test(m))).toHaveLength(1)
    expect(p.warnings.filter((m) => /small-part limit/.test(m))).toHaveLength(1)
  })
  it('the enabled set is honoured: switching the hole off clears the block', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [circle(1, 1.5, 0.25), circle(1.52, 1.5, 0.25)], t: 0.25 })
    const holes = det.features.filter((f) => f.kind === 'hole')
    const en = new Set(det.features.filter((f) => f.id !== holes[1].id).map((f) => f.id))
    const p = generate(det, 0.125, paramsFor(tools[0], materials[0]), defaultSettings, en)
    expect([...p.errors, ...p.warnings].filter((m) => FRAGILE_RE.test(m))).toEqual([])
  })
})

describe('speed and cache', () => {
  it('nested sheet analysis < 600 ms cold, cached per Detection', () => {
    clearFragileCache()
    const det = sampleDet('nested-sheet')
    const t0 = performance.now()
    const r = analyzeFragile(det, S0)
    const cold = performance.now() - t0
    expect(r.findings).toEqual([])
    expect(cold).toBeLessThan(600)
    const t1 = performance.now()
    expect(analyzeFragile(det, S0)).toBe(r)
    expect(performance.now() - t1).toBeLessThan(5)
  })
  it('nested sheet with every part unique (no shared geometry) < 600 ms', () => {
    clearFragileCache()
    const det = sampleDet('nested-sheet')
    // nudge each part's geometry by a different tiny amount so no two parts share a cache entry
    const parts = new Map(det.parts.map((p, i) => [p.name, i]))
    const nudge = (l: Loop, e: number): Loop => l.map((s) => s.kind === 'line'
      ? { ...s, a: { x: s.a.x + e, y: s.a.y }, b: { x: s.b.x + e, y: s.b.y } }
      : { ...s, a: { x: s.a.x + e, y: s.a.y }, b: { x: s.b.x + e, y: s.b.y }, c: { x: s.c.x + e, y: s.c.y } })
    const uniq: Detection = {
      ...det,
      features: det.features.map((f) => {
        const e = (parts.get(f.part) ?? 0) * 1e-4 * (f.kind === 'profile' ? 0 : 1)
        return { ...f, loop: nudge(f.loop, e), islands: f.islands?.map((l) => nudge(l, e)) }
      }),
    }
    const t0 = performance.now()
    const r = analyzeFragile(uniq, S0)
    const ms = performance.now() - t0
    expect(r.findings).toEqual([])
    expect(ms).toBeLessThan(600)
  })
})

describe('messages', () => {
  it('every message names the part, value, limit, location and depth level, without NaN/undefined', () => {
    const det = partDet({
      name: 'Bracket', outline: rect(0, 0, 4, 3), t: 0.5,
      holes: [circle(1, 1.5, 0.25), circle(1.53, 1.5, 0.25), rect(2.5, 0.5, 3.5, 2.98)],
      pockets: [{ loop: rect(0.5, 2.1, 2, 2.6), depth: 0.47 }],
    })
    const r = analyzeFragile(det, S0)
    expect(r.findings).toHaveLength(3)
    for (const f of r.findings) {
      checkMessage(f.message)
      expect(f.message).toMatch(/^Bracket: /)
      expect(f.message).toMatch(/X \d+\.\d{3} Y \d+\.\d{3}/)
      expect(f.message).toMatch(/Z -?\d/)
      expect(f.message).toMatch(new RegExp(`${f.limit.toFixed(3)} in (warning|block) limit`))
      expect(f.message).toMatch(/To fix: /)
    }
  })
})
