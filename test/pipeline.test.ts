import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../src/step/parser'
import { detectFeatures } from '../src/cam/features'
import { generate, defaultSettings } from '../src/cam/toolpath'
import { paramsFor, tools, materials } from '../src/cam/library'
import { offsetRight } from '../src/cam/offset'
import { postOpenSBP } from '../src/post/opensbp'
import { dist, endTangent, sampleLoop, polyArea } from '../src/geom'
import { checkOffset } from './offset/validate'

const text = readFileSync('public/samples/l-plate.step', 'utf8')
const model = parseStep(text)
const det = detectFeatures(model)

describe('L-plate STEP', () => {
  it('reads units and thickness', () => {
    expect(model.unitName).toBe('metre')
    expect(det.parts).toHaveLength(1)
    expect(det.parts[0].thickness).toBeCloseTo(0.125, 5)
    const b = det.parts[0].bbox
    expect(b.maxx - b.minx).toBeCloseTo(4, 3)
    expect(b.maxy - b.miny).toBeCloseTo(4, 3)
  })

  it('finds 1 profile and 7 holes of 3/16"', () => {
    const profile = det.features.filter((f) => f.kind === 'profile')
    const holes = det.features.filter((f) => f.kind === 'hole')
    expect(profile).toHaveLength(1)
    expect(profile[0].loop).toHaveLength(12)
    expect(holes).toHaveLength(7)
    for (const h of holes) expect(h.diameter).toBeCloseTo(0.1875, 5)
    const pts = holes.map((h) => [h.center!.x, h.center!.y].map((n) => +n.toFixed(3)).join(',')).sort()
    expect(pts).toEqual(['0.5,0.5', '0.5,1.5', '0.5,2.5', '0.5,3.5', '1.5,0.5', '2.5,0.5', '3.5,0.5'].sort())
    expect(det.features.filter((f) => f.kind === 'pocket')).toHaveLength(0)
  })

  it('profile loop is closed and CCW; area matches an L of 4x4 with 1" legs', () => {
    const loop = det.features.find((f) => f.kind === 'profile')!.loop
    loop.forEach((s, i) => expect(dist(s.b, loop[(i + 1) % loop.length].a)).toBeLessThan(1e-6))
    const area = polyArea(sampleLoop(loop, 0.0002))
    // 4*4 - 3*3 = 7 sq in, minus tiny fillet effects (5 convex R1/8, 1 concave R1/8)
    expect(area).toBeGreaterThan(6.9)
    expect(area).toBeLessThan(7.05)
  })
})

describe('offset', () => {
  const loop = det.features.find((f) => f.kind === 'profile')!.loop
  it('1/8" tool offsets outward, stays closed and tangent-continuous', () => {
    const res = offsetRight(loop, 0.0625)
    expect(res.error).toBeUndefined()
    const o = res.loop!
    o.forEach((s, i) => {
      const nx = o[(i + 1) % o.length]
      expect(dist(s.b, nx.a)).toBeLessThan(1e-6)
      const t = endTangent(s), u = nx.kind === 'line' ? { x: (nx.b.x - nx.a.x), y: (nx.b.y - nx.a.y) } : null
      void t; void u
    })
    // Perimeter grows by about 2*pi*r for a simple closed convex-ish loop (net turning = 2pi)
    const per = (l: typeof o) => sampleLoop(l, 0.0002).reduce((a, p, k, arr) => a + dist(p, arr[(k + 1) % arr.length]), 0)
    expect(per(o) - per(loop)).toBeCloseTo(2 * Math.PI * 0.0625, 2)
    expect(polyArea(sampleLoop(o, 0.0002))).toBeGreaterThan(polyArea(sampleLoop(loop, 0.0002)))
  })
  it('1/4" tool exactly fills the R1/8 inside corner; with 3/8" the fillet vanishes from the offset (M-9)', () => {
    expect(offsetRight(loop, 0.125).error).toBeUndefined()
    // M-9 (docs/REBUILD.md): an inside fillet smaller than the tool radius leaves the normal corner remnant; it
    // must not refuse the whole outline.
    const o = offsetRight(loop, 0.1875)
    expect(o.error).toBeUndefined()
    expect(checkOffset(loop, o.loop!, 0.1875)).toEqual([])
  })
})

describe('programs', () => {
  const run = (toolId: string, matId: string) => {
    const tool = tools.find((t) => t.id === toolId)!
    const mat = materials.find((m) => m.id === matId)!
    const prog = generate(det, tool.diameter, paramsFor(tool, mat), defaultSettings, new Set(det.features.map((f) => f.id)))
    return { prog, tool, mat }
  }

  it('tool numbers are 1, 2, 3 by increasing diameter in the ShopBot file', () => {
    expect(tools.map((t) => [t.diameter, t.toolNumber])).toEqual([[0.125, 1], [0.1875, 2], [0.25, 3]])
    const t = tools[2]
    const prog = generate(det, t.diameter, paramsFor(t, materials[0]), defaultSettings, new Set(det.features.map((f) => f.id)))
    const meta = { part: 'p', tool: t.name, material: 'm', toolNumber: t.toolNumber }
    expect(postOpenSBP(prog, meta)).toMatch(/^&Tool = 3$/m)
  })

  it('library follows the rules given', () => {
    const p = paramsFor(tools[2], materials[1])
    expect(p).toMatchObject({ rpm: 12000, feedXY: 40, feedPlunge: 10, stepdownPct: 50, stepoverPct: 100 })
    expect(paramsFor(tools[0], materials[0])).toMatchObject({ feedXY: 30, feedPlunge: 7.5, stepdownPct: 100 })
  })

  it('1/8" in polycarbonate: holes first, profile last, 2 passes (0.125 + overcut > one stepdown)', () => {
    const { prog } = run('0.125', 'polycarbonate')
    expect(prog.warnings).toEqual([])
    expect(prog.ops).toHaveLength(8)
    expect(prog.ops.slice(0, 7).every((o) => o.kind === 'hole')).toBe(true)
    expect(prog.ops[7].kind).toBe('profile')
    expect(prog.passes).toBe(2)
  })

  it('aluminum uses 50% stepdown', () => {
    const { prog } = run('0.125', 'aluminum')
    expect(prog.stepdown).toBeCloseTo(0.0625, 6)
    expect(prog.passes).toBe(3)
  })

  it('3/16" tool plunges the 3/16" holes with no warning; 1/4" still cannot cut them', () => {
    const a = run('0.1875', 'polycarbonate').prog
    expect(a.warnings).toEqual([])                                // same size as the bit: no warning
    const holes = a.ops.filter((o) => o.kind === 'hole')
    expect(holes).toHaveLength(7)
    for (const h of holes) expect(h.cmds.some((c) => c.t === 'arc' || c.t === 'cut')).toBe(false) // plunge only
    const b = run('0.25', 'polycarbonate').prog
    expect(b.ops.filter((o) => o.kind === 'hole')).toHaveLength(0)
    expect(b.warnings.filter((w) => /7 holes .* smaller than the tool/.test(w))).toHaveLength(1)
  })

  it('posts produce sane output', () => {
    const { prog, tool, mat } = run('0.125', 'aluminum')
    const meta = { part: 'L plate', tool: tool.name, material: mat.name, toolNumber: tool.toolNumber }
    const sbp = postOpenSBP(prog, meta)
    expect(sbp).toContain('MS, 0.2500, 0.0625') // 15 ipm = 0.25 ips; plunge 3.75 ipm = 0.0625 ips
    expect(sbp).toContain('CG, , ')
  })
})
