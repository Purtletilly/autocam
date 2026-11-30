// Generator bugs (docs/REBUILD.md "Known bugs") that the verifier catches in the recovered generator.
// Each it.fails states the CORRECT behaviour; it fails today because the bug is there. When a fix lands the
// it.fails starts to "fail" (the expectation now holds): turn it into a plain test and update samples.test.ts.
// The plain tests next to them pin down that the verifier keeps catching the bug.
import { describe, expect, it } from 'vitest'
import { circle, codes, line, model, pipeline, rect, sample, summary } from './helpers'
import { liftLowHops } from './mutate'
import type { Loop } from '../../src/geom'
import { detectFeatures, placeDetection } from '../../src/cam/features'
import { generate, defaultSettings } from '../../src/cam/toolpath'
import { materials, paramsFor, tools } from '../../src/cam/library'
import { postOpenSBP } from '../../src/post/opensbp'
import { verifyPosted } from '../../src/verify'

const poly = (pts: [number, number][]): Loop => pts.map((p, i) => line(p, pts[(i + 1) % pts.length]))
/** Verify with the low hops (S-4) lifted, so each reproduction shows only its own bug. */
const lifted = (run: ReturnType<typeof pipeline>) => run.verify(liftLowHops(run.text))

const nested = sample('nested-sheet')

describe('S-1 neighbour gouge (nested sheet, 0.1 in gaps)', () => {
  for (const tool of ['0.125', '0.1875', '0.25']) {
    const depth = { '0.125': 0.025, '0.1875': 0.0875, '0.25': 0.150 }[tool]!
    it(`verifier: ${tool} in outlines cut about ${depth} in into the neighbour (S1)`, () => {
      const r = pipeline(nested, { tool }).verify()
      const g = r.errors.filter((e) => e.code === 'S1')
      expect(g.length).toBe(20)
      const inside = Math.max(...g.map((e) => +/(?:up to|more than) ([\d.]+) in inside/.exec(e.message)![1]))
      // reported up to the grid resolution (0.02 in cells here) or the distance band of the target
      expect(inside).toBeGreaterThan(Math.min(depth, 0.06) - 0.025)
    }, 30000)
  }
  it.fails('generator: the nested sheet posts without a gouge (1/8 in)', () => {
    expect(codes(pipeline(nested, { tool: '0.125' }).verify())).not.toContain('S1')
  }, 30000)
})

describe('S-4 pocket laps linked by low XY rapids', () => {
  it('verifier: counterbore pocket hops at Z 0.05 are S4', () => {
    const r = pipeline(sample('counterbore-plate'), { tool: '0.125' }).verify()
    expect(codes(r)).toEqual(['S4'])
    expect(summary(r)).toMatch(/rapid XY move at Z 0\.0500/)
  })
  it.fails('generator: every XY rapid is at the clearance plane', () => {
    expect(codes(pipeline(sample('counterbore-plate'), { tool: '0.125' }).verify())).toEqual([])
  })
})

describe('loopBBox samples arcs: round outlines shift the datum', () => {
  const disc = model([{ name: 'Disc', outline: circle(3, 3, 1) }])
  it('verifier: the through cuts sit 0.002 in off the STEP outline (S7)', () => {
    const r = pipeline(disc).verify()
    expect(codes(r)).toEqual(['S7'])
    expect(summary(r)).toMatch(/0\.0020 in off the STEP outline/)
  })
  it.fails('generator: a disc is placed with X0 Y0 exactly on its bounding box corner', () => {
    expect(pipeline(disc).verify().errors).toEqual([])
  })
})

describe('S-3 corner kink posts an arc whose end equals its start (OpenSBP: full circle)', () => {
  const kink = model([{ name: 'Kink', outline: poly([[0, 0], [2, 0], [4, 0.0002], [4, 2], [0, 2]]) }])
  it('verifier: full-circle CG (S8) and the gouge it cuts (S1)', () => {
    const r = pipeline(kink).verify()
    expect(codes(r)).toEqual(['S1', 'S8'])
    expect(summary(r)).toMatch(/FULL circle/)
  })
  it.fails('generator: the kinked outline verifies', () => {
    expect(pipeline(kink).verify().errors).toEqual([])
  })
})

describe('S-2 offset through a neck narrower than the tool', () => {
  const w = 0.15
  const dumbbell = model([{ name: 'Plate', outline: rect(0, 0, 4, 3), holes: [poly(([[0.5, 0.5], [1.5, 0.5], [1.5, 1.5 - w / 2], [2.5, 1.5 - w / 2], [2.5, 0.5], [3.5, 0.5], [3.5, 2.5], [2.5, 2.5], [2.5, 1.5 + w / 2], [1.5, 1.5 + w / 2], [1.5, 2.5], [0.5, 2.5]] as [number, number][]).reverse())] }])
  it('verifier: the 1/4 in cutout path runs through the neck walls (S1)', () => {
    expect(codes(pipeline(dumbbell, { tool: '0.25' }).verify())).toContain('S1')
  })
  it.fails('generator: refuses or cuts the dumbbell cutout without a gouge', () => {
    expect(codes(pipeline(dumbbell, { tool: '0.25' }).verify())).not.toContain('S1')
  })
})

describe('M-1 wide blind round hole cut as one contour leaves a pillar', () => {
  const blind = model([{ name: 'Blind', outline: rect(0, 0, 3, 3), pockets: [{ loop: circle(1.5, 1.5, 0.5), floor: 0.125 }] }])
  it('verifier: the pillar is uncut floor (S2)', () => {
    expect(codes(lifted(pipeline(blind)))).toEqual(['S2'])
  })
  it.fails('generator: the floor is cleared', () => { expect(lifted(pipeline(blind)).errors).toEqual([]) })
})

describe('M-2 innermost lap of a small square pocket dropped', () => {
  const sq = model([{ name: 'SmallSq', outline: rect(0, 0, 2, 2), pockets: [{ loop: rect(0.874, 0.874, 1.126, 1.126), floor: 0.125 }] }])
  it('verifier: the pocket is left uncut (S2)', () => {
    expect(codes(lifted(pipeline(sq, { tool: '0.25' })))).toEqual(['S2'])
  })
  it.fails('generator: the pocket is cut', () => { expect(lifted(pipeline(sq, { tool: '0.25' })).errors).toEqual([]) })
})

describe('M-3 lap corners with 100% stepover leave cusps standing', () => {
  const L = model([{ name: 'Lpocket', outline: rect(0, 0, 4, 4), pockets: [{ loop: poly([[0.5, 0.5], [3.5, 0.5], [3.5, 1.3], [1.3, 1.3], [1.3, 3.5], [0.5, 3.5]]), floor: 0.125 }] }])
  it('verifier: cusps of uncut floor between laps (S2)', () => {
    expect(codes(lifted(pipeline(L)))).toEqual(['S2'])
  })
  it.fails('generator: the L-shaped pocket is cleared', () => { expect(lifted(pipeline(L)).errors).toEqual([]) })
})

describe('pocket corner pieces cut against the chosen direction at cut time', () => {
  const pocketS8 = (r: ReturnType<typeof lifted>) => r.errors.filter((e) => e.code === 'S8' && /Pocket 0\.1250" deep/.test(e.message))
  it('verifier: nested sheet 3/16 in, climb and conventional (S8 on the shoulder pockets)', () => {
    for (const direction of ['climb', 'conventional'] as const) expect(pocketS8(pipeline(nested, { tool: '0.1875', direction }).verify()).length).toBeGreaterThan(0)
  }, 30000)
  it.fails('generator: every pocket piece is cut in the chosen direction', () => {
    expect(pocketS8(pipeline(nested, { tool: '0.1875' }).verify())).toEqual([])
  }, 30000)
})

describe('shoulder corners on the open part edge left uncut', () => {
  it('verifier: nested sheet 1/8 in keeps lips along the open edge (S2)', () => {
    const r = pipeline(nested, { tool: '0.125' }).verify()
    expect(r.errors.filter((e) => e.code === 'S2').length).toBeGreaterThan(0)
  }, 30000)
  it.fails('generator: shoulders are cleared up to the open edge', () => {
    expect(codes(pipeline(nested, { tool: '0.125' }).verify())).not.toContain('S2')
  }, 30000)
})

describe('enabled features that cannot be made are only warnings', () => {
  it('verifier: l-plate with 1/4 in leaves the skipped 3/16 in holes (S2)', () => {
    const run = pipeline(sample('l-plate'), { tool: '0.25' })
    expect(run.prog.warnings.join(' ')).toMatch(/smaller than the tool/)
    expect(codes(run.verify())).toEqual(['S2'])
  })
  it('verifier: an outline the offset refuses leaves a file with no motion (S10, S3)', () => {
    const notch = model([{ name: 'Notch', outline: poly([[0, 0], [2, 0], [2, 1], [2.2, 1], [2.2, 0], [4, 0], [4, 2], [0, 2]]) }])
    expect(codes(pipeline(notch, { tool: '0.25' }).verify())).toEqual(['S10', 'S3'])
  })
  it.fails('generator: they are blocking errors (Program.errors)', () => {
    const run = pipeline(sample('l-plate'), { tool: '0.25' })
    expect((run.prog as unknown as { errors?: string[] }).errors?.length ?? 0).toBeGreaterThan(0)
  })
})

describe('S-5 a missing feed is posted as NaN', () => {
  const m = sample('l-plate')
  const post = () => {
    const det = placeDetection(detectFeatures(m), 0, 'bl').det
    const p = { ...paramsFor(tools[0], materials[0]), feedXY: NaN, feedPlunge: NaN }
    const prog = generate(det, tools[0].diameter, p, defaultSettings, new Set(det.features.map((f) => f.id)))
    return postOpenSBP(prog, { part: 'x', tool: tools[0].name, material: materials[0].name, toolNumber: 1 })
  }
  it('verifier: "MS, NaN, NaN" is a malformed line (S10)', () => {
    const r = verifyPosted(post(), m, { turns: 0, corner: 'bl', toolDiameter: 0.125, thickness: 0.125, overcut: 0.01, climb: true })
    expect(codes(r)).toContain('S10')
    expect(summary(r)).toMatch(/malformed number/)
  })
  it.fails('generator/post: never write NaN', () => { expect(post()).not.toMatch(/NaN/) })
})
