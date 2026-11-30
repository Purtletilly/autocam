// Generator bugs (docs/REBUILD.md "Known bugs") that the verifier catches in the recovered generator.
// Each it.fails states the CORRECT behaviour; it fails while the bug is there. When a fix lands the it.fails
// starts to "fail" (the expectation now holds): it is turned into a plain test and samples.test.ts is updated.
// The "verifier:" tests next to them pin down that the verifier keeps catching the bug; for fixed bugs they
// re-create the recovered generator's output (refused cuts put back, hops lowered, floor laps deleted).
import { describe, expect, it } from 'vitest'
import { circle, codes, line, model, pipeline, rect, sample, summary } from './helpers'
import { findSection, join, lines, lowerHops, nums, runs } from './mutate'
import { asCircle, reverseLoop, type Loop } from '../../src/geom'
import { detectFeatures, placeDetection } from '../../src/cam/features'
import { generate, defaultSettings, Cmd, Op } from '../../src/cam/toolpath'
import { materials, paramsFor, tools } from '../../src/cam/library'
import { offsetRight } from '../../src/cam/offset'
import { postOpenSBP } from '../../src/post/opensbp'
import { verifyPosted } from '../../src/verify'

const poly = (pts: [number, number][]): Loop => pts.map((p, i) => line(p, pts[(i + 1) % pts.length]))
type Run = ReturnType<typeof pipeline>

/**
 * The posted file as the recovered generator made it before the clearance check (S-1): the through cuts the
 * generator now refuses are put back as plain offset contours, one lap per depth pass.
 */
function withRefusedCuts(run: Run, tool: string): string {
  const prog = run.prog
  const det = placeDetection(detectFeatures(run.model), 0, 'bl').det
  const r = prog.toolDiameter / 2
  const total = prog.thickness + prog.settings.overcut
  const n = Math.max(1, Math.ceil(total / prog.stepdown - 1e-9))
  const zs = Array.from({ length: n }, (_, i) => -(total * (i + 1)) / n)
  const done = new Set(prog.ops.map((o) => o.featureId))
  const extra: Op[] = []
  for (const f of det.features.filter((x) => (x.kind === 'profile' || x.kind === 'cutout') && !done.has(x.id))) {
    const path = reverseLoop(offsetRight(f.loop, r).loop!)
    const cmds: Cmd[] = [{ t: 'rapidXY', x: path[0].a.x, y: path[0].a.y }, { t: 'rapidZ', z: 0.05 }]
    for (const z of zs) {
      cmds.push({ t: 'plunge', z })
      for (const s of path) cmds.push(s.kind === 'line' ? { t: 'cut', x: s.b.x, y: s.b.y } : { t: 'arc', x: s.b.x, y: s.b.y, i: s.c.x - s.a.x, j: s.c.y - s.a.y, cw: !s.ccw })
    }
    cmds.push({ t: 'rapidZ', z: 0.25 })
    extra.push({ name: f.label, featureId: f.id, kind: f.kind, cmds, passes: n, depth: total })
  }
  const t = tools.find((x) => x.id === tool)!
  return postOpenSBP({ ...prog, errors: [], ops: [...prog.ops, ...extra] }, { part: 'test', tool: t.name, material: 'Polycarbonate', toolNumber: t.toolNumber })
}

const nested = sample('nested-sheet')

describe('S-1 neighbour gouge (nested sheet, 0.1 in gaps)', () => {
  for (const tool of ['0.125', '0.1875', '0.25']) {
    const depth = { '0.125': 0.025, '0.1875': 0.0875, '0.25': 0.150 }[tool]!
    it(`verifier: ${tool} in outlines (put back) cut about ${depth} in into the neighbour (S1)`, () => {
      const run = pipeline(nested, { tool })
      const r = run.verify(withRefusedCuts(run, tool))
      const g = r.errors.filter((e) => e.code === 'S1')
      expect(g.length).toBe(20)
      const inside = Math.max(...g.map((e) => +/(?:up to|more than) ([\d.]+) in inside/.exec(e.message)![1]))
      // reported up to the grid resolution (0.02 in cells here) or the distance band of the target
      expect(inside).toBeGreaterThan(Math.min(depth, 0.06) - 0.025)
    }, 30000)
  }
  it('generator: the nested sheet posts without a gouge (1/8 in)', () => {
    expect(codes(pipeline(nested, { tool: '0.125' }).verify())).not.toContain('S1')
  }, 30000)
  it('generator: every tool blocks the whole file and names the parts, the gap, the bit and the largest bit that fits', () => {
    for (const [tool, label, need, over] of [['0.125', '1/8', '0.123', '0.025'], ['0.1875', '3/16', '0.185', '0.088'], ['0.25', '1/4', '0.248', '0.150']]) {
      const run = pipeline(nested, { tool })
      const e = run.prog.errors
      expect(e[0]).toMatch(/^The whole file is blocked: 20 cuts would touch a neighbouring part\./)
      const outl = e.filter((m) => /^Outline of Part \d+ cannot be cut/.test(m))
      expect(outl).toHaveLength(20)
      for (const m of outl) {
        expect(m).toMatch(new RegExp(`^Outline of (Part \\d+) cannot be cut with the ${label} in tool: neighbouring part (Part \\d+) is 0\\.100 in away, the ${label} in bit needs a gap of at least ${need} in \\(the cutter would overlap \\2 by ${over} in\\)\\. Largest bit that fits this gap: none\\.$`))
        expect(m).not.toMatch(/NaN|undefined|Infinity/)
      }
      expect(run.prog.ops.filter((o) => o.kind === 'profile')).toEqual([]) // refused cuts are not in the file
      expect(run.text).toMatch(/^' ERROR - DO NOT RUN: The whole file is blocked/m)
    }
  }, 30000)
})

describe('S-4 pocket laps linked by low XY rapids', () => {
  it('verifier: counterbore pocket hops at Z 0.05 (re-created) are S4', () => {
    const run = pipeline(sample('counterbore-plate'), { tool: '0.125' })
    const r = run.verify(lowerHops(run.text))
    expect(codes(r)).toEqual(['S4'])
    expect(summary(r)).toMatch(/rapid XY move at Z 0\.0500/)
  })
  it('generator: every XY rapid is at the clearance plane', () => {
    const run = pipeline(sample('counterbore-plate'), { tool: '0.125' })
    expect(codes(run.verify())).toEqual([])
    let z = NaN
    for (const l of lines(run.text)) {
      const v = nums(l), cmd = l.split(', ')[0]
      if (!v) continue
      if (cmd === 'J2') expect(z).toBeCloseTo(0.25, 9)
      if (cmd === 'J3' && Math.abs(v[2] - z) < 1e-9) expect(z).toBeCloseTo(0.25, 9) // XY rapid
      if (cmd === 'J3' && v[2] < z) expect(v[2]).toBeGreaterThanOrEqual(0.05) // never rapid below the approach plane
      if (cmd === 'J3' || cmd === 'M3') z = v[2]
      if (cmd === 'JZ') z = v[0]
    }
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
  it('the offset still makes a fill arc whose chord rounds to nothing (the input the post must handle)', () => {
    const o = offsetRight(kink.solids[0].faces[0].loops[0], 0.0625).loop!
    expect(o.some((q) => q.kind === 'arc' && Math.hypot(q.a.x - q.b.x, q.a.y - q.b.y) < 1e-4)).toBe(true)
  })
  it('verifier: a CG whose end equals its start is a FULL circle (S8)', () => {
    const run = pipeline(kink)
    const L = lines(run.text)
    const i = L.findIndex((l) => l.startsWith('CG, '))
    const v = nums(L[i])!
    L.splice(i + 1, 0, `CG, , ${v[0].toFixed(4)}, ${v[1].toFixed(4)}, 0.0625, 0.0000, , 1`) // end == start
    const r = run.verify(join(L))
    expect(codes(r)).toContain('S8')
    expect(summary(r)).toMatch(/FULL circle/)
  })
  it('generator: the kinked outline verifies (the post writes the tiny arc as a line)', () => {
    expect(pipeline(kink).verify().errors).toEqual([])
  })
})

describe('S-2 offset through a neck narrower than the tool', () => {
  const w = 0.15
  const dumbbell = model([{ name: 'Plate', outline: rect(0, 0, 4, 3), holes: [poly(([[0.5, 0.5], [1.5, 0.5], [1.5, 1.5 - w / 2], [2.5, 1.5 - w / 2], [2.5, 0.5], [3.5, 0.5], [3.5, 2.5], [2.5, 2.5], [2.5, 1.5 + w / 2], [1.5, 1.5 + w / 2], [1.5, 2.5], [0.5, 2.5]] as [number, number][]).reverse())] }])
  it('verifier: the 1/4 in cutout path (put back) runs through the neck walls (S1)', () => {
    const run = pipeline(dumbbell, { tool: '0.25' })
    expect(codes(run.verify(withRefusedCuts(run, '0.25')))).toContain('S1')
  })
  // Fixed for now by the clearance check (through cuts are checked against their own part): the cutout is
  // refused with a blocking error. The offset itself (W3) still has to learn to refuse it.
  it('generator: refuses or cuts the dumbbell cutout without a gouge', () => {
    const run = pipeline(dumbbell, { tool: '0.25' })
    expect(codes(run.verify())).not.toContain('S1')
    expect(run.prog.errors.join('\n')).toMatch(/Cutout \(12 segments\) of Plate cannot be cut with the 1\/4 in tool: the tool path would cut [\d.]+ in into Plate itself/)
  })
})

describe('M-1 wide blind round hole cut as one contour leaves a pillar', () => {
  const blind = model([{ name: 'Blind', outline: rect(0, 0, 3, 3), pockets: [{ loop: circle(1.5, 1.5, 0.5), floor: 0.125 }] }])
  it('verifier: with the floor laps deleted (the old contour-only cut) the pillar is uncut floor (S2)', () => {
    const run = pipeline(blind)
    const L = lines(run.text)
    const sec = findSection(L, /^Blind hole/)
    const floorRuns = runs(L, sec).filter((q) => q.moves.length && q.moves.every((i) => L[i].startsWith('M3')))
    expect(floorRuns.length).toBeGreaterThan(0)
    for (const q of floorRuns.reverse()) L.splice(q.plunge, q.moves.length + 1)
    expect(codes(run.verify(join(L)))).toEqual(['S2'])
  })
  it('generator: the floor is cleared first, then the wall lap', () => {
    const run = pipeline(blind)
    expect(run.verify().errors).toEqual([])
    const op = run.prog.ops.find((o) => /^Blind hole/.test(o.name))!
    const firstArc = op.cmds.findIndex((c) => c.t === 'arc'), firstCut = op.cmds.findIndex((c) => c.t === 'cut')
    expect(firstCut).toBeGreaterThan(-1)
    expect(firstCut).toBeLessThan(firstArc)
    expect(run.verify(undefined, { climb: true }).errors).toEqual([])
    const conv = pipeline(blind, { direction: 'conventional' })
    expect(conv.verify().errors).toEqual([])
  })
  it('a blind hole without a pillar (R - r <= r) and a through hole stay contour cuts', () => {
    const m = model([{ name: 'Small', outline: rect(0, 0, 3, 3), holes: [circle(2.2, 2.2, 0.5, false)], pockets: [{ loop: circle(1, 1, 0.12), floor: 0.125 }] }])
    const run = pipeline(m)
    expect(run.verify().errors).toEqual([])
    for (const o of run.prog.ops.filter((q) => q.kind !== 'profile')) expect(o.cmds.some((c) => c.t === 'cut')).toBe(false)
    void asCircle
  })
})

describe('M-2 innermost lap of a small square pocket dropped', () => {
  const sq = model([{ name: 'SmallSq', outline: rect(0, 0, 2, 2), pockets: [{ loop: rect(0.874, 0.874, 1.126, 1.126), floor: 0.125 }] }])
  it('verifier: the pocket is left uncut (S2)', () => {
    expect(codes(pipeline(sq, { tool: '0.25' }).verify())).toEqual(['S2'])
  })
  it.fails('generator: the pocket is cut', () => { expect(pipeline(sq, { tool: '0.25' }).verify().errors).toEqual([]) })
})

describe('M-3 lap corners with 100% stepover leave cusps standing', () => {
  const L = model([{ name: 'Lpocket', outline: rect(0, 0, 4, 4), pockets: [{ loop: poly([[0.5, 0.5], [3.5, 0.5], [3.5, 1.3], [1.3, 1.3], [1.3, 3.5], [0.5, 3.5]]), floor: 0.125 }] }])
  it('verifier: cusps of uncut floor between laps (S2)', () => {
    expect(codes(pipeline(L).verify())).toEqual(['S2'])
  })
  it.fails('generator: the L-shaped pocket is cleared', () => { expect(pipeline(L).verify().errors).toEqual([]) })
})

describe('pocket corner pieces cut against the chosen direction at cut time', () => {
  const pocketS8 = (r: ReturnType<Run['verify']>) => r.errors.filter((e) => e.code === 'S8' && /Pocket 0\.1250" deep/.test(e.message))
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

describe('enabled features that cannot be made were only warnings', () => {
  it('verifier: l-plate with 1/4 in leaves the skipped 3/16 in holes (S2)', () => {
    const run = pipeline(sample('l-plate'), { tool: '0.25' })
    expect(run.prog.errors.join(' ')).toMatch(/7 holes Ø0\.1875" are smaller than the 1\/4 in tool and cannot be cut/)
    expect(codes(run.verify())).toEqual(['S2'])
  })
  it('verifier: an outline the offset refuses leaves a file with no motion (S10, S3)', () => {
    const notch = model([{ name: 'Notch', outline: poly([[0, 0], [2, 0], [2, 1], [2.2, 1], [2.2, 0], [4, 0], [4, 2], [0, 2]]) }])
    expect(codes(pipeline(notch, { tool: '0.25' }).verify())).toEqual(['S10', 'S3'])
  })
  it('generator: they are blocking errors (Program.errors)', () => {
    const run = pipeline(sample('l-plate'), { tool: '0.25' })
    expect(run.prog.errors.length).toBeGreaterThan(0)
    expect(run.prog.warnings).toEqual([])
    const notch = model([{ name: 'Notch', outline: poly([[0, 0], [2, 0], [2, 1], [2.2, 1], [2.2, 0], [4, 0], [4, 2], [0, 2]]) }])
    expect(pipeline(notch, { tool: '0.25' }).prog.errors.join('\n')).toMatch(/^Outline: .*It cannot be cut with the 1\/4 in tool\./)
    const sq = model([{ name: 'SmallSq', outline: rect(0, 0, 2, 2), pockets: [{ loop: rect(0.874, 0.874, 1.126, 1.126), floor: 0.125 }] }])
    expect(pipeline(sq, { tool: '0.25' }).prog.errors.length).toBeGreaterThan(0)
    const nest = pipeline(nested, { tool: '0.25' })
    expect(nest.prog.errors.filter((m) => /^20× Pocket 0\.1250" deep \(Part \d+\)|^Pocket 0\.1250" deep \(Part \d+\): /.test(m)).length).toBeGreaterThan(0)
  }, 30000)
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
    const good = pipeline(m).text
    const bad = good.replace(/^MS, .*$/m, 'MS, NaN, NaN')
    const r = verifyPosted(bad, m, { turns: 0, corner: 'bl', toolDiameter: 0.125, thickness: 0.125, overcut: 0.01, climb: true })
    expect(codes(r)).toContain('S10')
    expect(summary(r)).toMatch(/malformed number/)
  })
  it('generator/post: never write NaN; the file has no motion and says why', () => {
    const text = post()
    expect(text).not.toMatch(/NaN|undefined|Infinity/)
    expect(text.split('\n').filter(Boolean).every((l) => l.startsWith("'"))).toBe(true)
    expect(text).toMatch(/^' ERROR - DO NOT RUN: Feed XY is not a number in\/min/m)
  })
})
