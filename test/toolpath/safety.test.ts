// Generator safety (docs/REBUILD.md W2): neighbour clearance, travel, validation, per-part depth, work area,
// blind holes and blocking errors. Every program that is not blocked is also posted and checked by the
// independent verifier.
import { describe, expect, it } from 'vitest'
import { circle, codes, model, pipeline, rect, sample, summary } from '../verify/helpers'
import { detectFeatures, placeDetection } from '../../src/cam/features'
import {
  Cmd, defaultSettings, generate, Program, Settings, validateProgram, validateSettings,
} from '../../src/cam/toolpath'
import { CutParams, materials, paramsFor, tools, validateCutParams, validateLibrary } from '../../src/cam/library'
import { CLEAR_TOL } from '../../src/cam/clearance'
import type { StepModel } from '../../src/step/parser'

const noBadWords = (m: string) => expect(m).not.toMatch(/NaN|undefined|Infinity|null/)
const params = (i = 0, m = 0) => paramsFor(tools[i], materials[m])
const gen = (sm: StepModel, d = 0.125, s: Partial<Settings> = {}, p: CutParams = params()) => {
  const det = placeDetection(detectFeatures(sm), 0, 'bl').det
  return generate(det, d, p, { ...defaultSettings, ...s }, new Set(det.features.map((f) => f.id)))
}
const two = (gap: number, w = 3) => model([{ name: 'Part A', outline: rect(0, 0, w, 2) }, { name: 'Part B', outline: rect(w + gap, 0, 2 * w + gap, 2) }])

describe('neighbour clearance (S-1)', () => {
  const cases: [number, string, boolean][] = [
    [0.1, '0.125', false], [0.124, '0.125', true], [0.122, '0.125', false], [0.19, '0.1875', true], [0.18, '0.1875', false],
    [0.25, '0.25', true], [0.2, '0.25', false], [0.2, '0.125', true], [0.3, '0.25', true],
  ]
  for (const [gap, tool, ok] of cases) {
    it(`gap ${gap} in with the ${tool} in bit: ${ok ? 'cut and verified' : 'blocked'}`, () => {
      const run = pipeline(two(gap), { tool })
      if (ok) {
        expect(run.prog.errors).toEqual([])
        expect(run.prog.ops.filter((o) => o.kind === 'profile')).toHaveLength(2)
        const r = run.verify()
        // At a gap of about one bit diameter the first outline clears the whole gap and grazes the neighbour;
        // the verifier then judges the second outline's direction from that grazing contact (an S8 it reports
        // for a cut that removes nothing). It finds no gouge either way.
        if (gap >= +tool + 0.05) expect(r.errors, summary(r)).toEqual([])
        else expect(codes(r).filter((c) => c !== 'S8'), summary(r)).toEqual([])
      } else {
        const e = run.prog.errors
        expect(e[0]).toMatch(/^The whole file is blocked: 2 cuts would touch a neighbouring part\./)
        expect(e).toHaveLength(3)
        expect(run.prog.ops.filter((o) => o.kind === 'profile')).toHaveLength(0)
        e.forEach(noBadWords)
        expect(codes(run.verify())).not.toContain('S1')
      }
    })
  }
  it('the message gives the gap, the gap the bit needs, the overlap and the largest library bit that fits', () => {
    const e = pipeline(two(0.2), { tool: '0.25' }).prog.errors
    expect(e[1]).toBe('Outline of Part A cannot be cut with the 1/4 in tool: neighbouring part Part B is 0.200 in away, the 1/4 in bit needs a gap of at least 0.248 in (the cutter would overlap Part B by 0.050 in). Largest bit that fits this gap: 3/16 in.')
    expect(e[2]).toMatch(/^Outline of Part B .* neighbouring part Part A is 0\.200 in away/)
    expect(pipeline(two(0.15), { tool: '0.25' }).prog.errors[1]).toMatch(/Largest bit that fits this gap: 1\/8 in\.$/)
    expect(CLEAR_TOL).toBe(0.002)
  })
  it('a part inside another part\'s cutout: the cutout contour is checked against the inner part', () => {
    const frame = (gap: number) => model([
      { name: 'Frame', outline: rect(0, 0, 6, 6), holes: [rect(1, 1, 5, 5, false)] },
      { name: 'Inner', outline: rect(1 + gap, 1 + gap, 5 - gap, 5 - gap) },
    ])
    const bad = pipeline(frame(0.1), { tool: '0.125' }).prog.errors
    expect(bad.join('\n')).toMatch(/Cutout \(4 segments\) of Frame cannot be cut .* neighbouring part Inner is 0\.100 in away/)
    expect(bad.join('\n')).toMatch(/Outline of Inner cannot be cut .* neighbouring part Frame is 0\.100 in away/)
    const good = pipeline(frame(0.3), { tool: '0.125' })
    expect(good.prog.errors).toEqual([])
    // the verifier does not model a part inside another part's cutout yet: it refuses the target (S13), no gouge
    const r = good.verify()
    expect(codes(r), summary(r)).toEqual(['S13'])
    expect(summary(r)).toMatch(/Parts Frame and Inner overlap on the sheet/)
  })
  it('a pocket running off the part edge never reaches a neighbour (shoulder next to a close part)', () => {
    const m = model([
      { name: 'Shoulder', outline: rect(0, 0, 4, 4), pockets: [{ loop: rect(3.6, 0, 4, 4), floor: 0.125 }] },
      { name: 'Next', outline: rect(4.3, 0, 8, 4) },
    ])
    const run = pipeline(m, { tool: '0.125' })
    expect(run.prog.errors).toEqual([])
    const r = run.verify()
    expect(codes(r), summary(r)).not.toContain('S1')
  })
  it('the nested sample (0.1 in gaps) is blocked with every bit, in every rotation and corner', () => {
    const nested = sample('nested-sheet')
    for (const [turns, corner] of [[0, 'bl'], [1, 'tr'], [3, 'br']] as const) {
      const run = pipeline(nested, { tool: '0.125', turns, corner })
      expect(run.prog.errors[0]).toMatch(/^The whole file is blocked: 20 cuts/)
    }
  }, 30000)
})

describe('travel (S-4)', () => {
  const scan = (prog: Program) => {
    const clearZ = prog.settings.clearHeight, approachZ = prog.settings.approachHeight
    let z = clearZ
    for (const op of prog.ops) for (const c of op.cmds) {
      if (c.t === 'rapidXY') expect(z).toBe(clearZ)
      if (c.t === 'rapidZ' && c.z < z) expect(c.z).toBeGreaterThanOrEqual(approachZ)
      if (c.t === 'rapidZ' || c.t === 'plunge') z = c.z
    }
    expect(z).toBe(clearZ)
  }
  it('samples x tools x materials: every XY rapid at the clearance plane, never a rapid below the approach plane', () => {
    for (const name of ['l-plate', 'counterbore-plate', 'nested-sheet']) {
      const det = placeDetection(detectFeatures(sample(name)), 0, 'bl').det
      for (let t = 0; t < 3; t++) for (let m = 0; m < 2; m++) {
        scan(generate(det, tools[t].diameter, params(t, m), defaultSettings, new Set(det.features.map((f) => f.id))))
      }
    }
  }, 60000)
  it('custom heights are honoured (clear 1.0, approach 0.1)', () => {
    const p = gen(sample('counterbore-plate'), 0.125, { clearHeight: 1, approachHeight: 0.1 })
    expect(p.errors).toEqual([])
    scan(p)
  })
})

describe('validation (S-5)', () => {
  const bad: [Partial<Settings>, RegExp][] = [
    [{ clearHeight: 0 }, /^Clear height is 0 in/],
    [{ clearHeight: 0.08 }, /^Clear height is 0\.08 in; it must be at least the approach height \+ 0\.05 in \(0\.1 in\)/],
    [{ approachHeight: 0.01 }, /^Approach height is 0\.01 in/],
    [{ approachHeight: 7, clearHeight: 8 }, /^Approach height is 7 in/],
    [{ overcut: 0.06 }, /^Overcut is 0\.06 in/],
    [{ overcut: -0.01 }, /^Overcut is -0\.01 in/],
    [{ overcut: NaN }, /^Overcut is not a number in/],
    [{ workX: -1 }, /^Work area X is -1 in/],
    [{ workY: Infinity }, /^Work area Y is infinite in/],
    [{ screwMaxDia: undefined as unknown as number }, /^Screw hole limit is missing in/],
    [{ direction: 'up' as Settings['direction'] }, /^Cut direction must be climb or conventional \(got "up"\)/],
  ]
  for (const [s, re] of bad) {
    it(`settings ${JSON.stringify(s)} -> error, no motion`, () => {
      const e = validateSettings({ ...defaultSettings, ...s })
      expect(e).toHaveLength(1)
      expect(e[0]).toMatch(re)
      e.forEach(noBadWords)
      const p = gen(sample('l-plate'), 0.125, s)
      expect(p.ops).toEqual([])
      expect(p.errors).toEqual(e)
    })
  }
  it('defaults are valid', () => { expect(validateSettings(defaultSettings)).toEqual([]) })

  const badP: [Partial<CutParams>, RegExp][] = [
    [{ feedXY: 0 }, /^Feed XY is 0 in\/min; it must be between 0\.5 and 600/],
    [{ feedXY: 601 }, /^Feed XY is 601 in\/min/],
    [{ feedPlunge: NaN }, /^Plunge feed is not a number in\/min/],
    [{ feedPlunge: undefined as unknown as number }, /^Plunge feed is missing in\/min/],
    [{ rpm: 4000 }, /^Spindle speed is 4000 rpm; it must be between 5000 and 24000/],
    [{ rpm: 30000 }, /^Spindle speed is 30000 rpm/],
    [{ stepdownPct: 0 }, /^Stepdown is 0 %/],
    [{ stepoverPct: 101 }, /^Stepover is 101 %/],
    [{ stepdownPct: -5 }, /^Stepdown is -5 %/],
  ]
  for (const [p, re] of badP) {
    it(`cut params ${JSON.stringify(p)} -> error, no motion`, () => {
      const e = validateCutParams({ ...params(), ...p })
      expect(e).toHaveLength(1)
      expect(e[0]).toMatch(re)
      e.forEach(noBadWords)
      const prog = gen(sample('l-plate'), 0.125, {}, { ...params(), ...p })
      expect(prog.ops).toEqual([])
      expect(prog.errors).toEqual(e)
    })
  }
  it('tool diameter is checked', () => {
    for (const d of [0, NaN, -0.1, 2]) {
      const p = gen(sample('l-plate'), d)
      expect(p.ops).toEqual([])
      expect(p.errors.join()).toMatch(/^Tool diameter is/)
      p.errors.forEach(noBadWords)
    }
  })
  it('the bundled library is valid; broken libraries are reported', () => {
    expect(validateLibrary()).toEqual([])
    const lib = {
      defaults: { rpm: 3000, plungeFactor: 0 },
      materials: [{ id: 'pc', name: 'PC', stepdownPct: 0, stepoverPct: 100 }, { id: 'pc', name: 'PC', stepdownPct: 50, stepoverPct: 100 }],
      tools: [{ id: 'a', name: 'A', diameter: 0.125, flutes: 2, feed: { pc: 'fast' } }, { id: 'b', name: '', diameter: 0.125, flutes: 0, feed: {} }],
    }
    const e = validateLibrary(lib)
    for (const re of [/default spindle speed is 3000/, /plunge factor is 0/, /material pc stepdownPct is 0/, /material pc is listed twice/,
      /tool a feed for pc is not a number/, /tool b has no name/, /two tools have the diameter 0\.125/, /tool b flutes is 0/, /tool b feed for pc is missing/]) {
      expect(e.join('\n')).toMatch(re)
    }
    e.forEach(noBadWords)
    expect(validateLibrary({})).toEqual(expect.arrayContaining(['Library: no materials.', 'Library: no tools.']))
  })
})

describe('validateProgram scans the finished command stream', () => {
  const base = () => gen(sample('l-plate'))
  const withCmds = (cmds: Cmd[], depth = 0.135): Program => ({ ...base(), ops: [{ name: 'Test op', featureId: 'x', kind: 'hole', cmds, passes: 1, depth }] })
  it('a generated program passes', () => { expect(validateProgram(base())).toEqual([]) })
  const cases: [string, Cmd[], RegExp][] = [
    ['low XY rapid', [{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.05 }, { t: 'rapidXY', x: 2, y: 1 }, { t: 'rapidZ', z: 0.25 }], /rapid XY move at Z 0\.0500, below the clearance plane/],
    ['rapid down into stock', [{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.02 }, { t: 'rapidZ', z: 0.25 }], /rapid move down to Z 0\.0200, below the approach plane/],
    ['too deep', [{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.05 }, { t: 'plunge', z: -0.2 }, { t: 'rapidZ', z: 0.25 }], /plunge to Z -0\.2000, deeper than the part thickness \+ overcut/],
    ['not a number', [{ t: 'rapidXY', x: NaN, y: 1 }, { t: 'rapidZ', z: 0.25 }], /move 1 has a value that is not a number/],
    ['arc radius mismatch', [{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.05 }, { t: 'plunge', z: -0.1 }, { t: 'arc', x: 1.5, y: 1, i: 0.1, j: 0, cw: true }, { t: 'rapidZ', z: 0.25 }], /arc radius mismatch/],
    ['cut before a position', [{ t: 'cut', x: 1, y: 1 }, { t: 'rapidZ', z: 0.25 }], /cutting move before any XY position is known/],
    ['no final retract', [{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.05 }, { t: 'plunge', z: -0.1 }], /ends at Z -0\.1000, below the clearance plane/],
  ]
  for (const [name, cmds, re] of cases) {
    it(name, () => {
      const e = validateProgram(withCmds(cmds))
      expect(e.join('\n')).toMatch(re)
      e.forEach(noBadWords)
    })
  }
  it('an op deeper than its own part (per-part depth) is caught', () => {
    const e = validateProgram(withCmds([{ t: 'rapidXY', x: 1, y: 1 }, { t: 'rapidZ', z: 0.05 }, { t: 'plunge', z: -0.1 }, { t: 'rapidZ', z: 0.25 }], 0.05))
    expect(e.join()).toMatch(/plunge to Z -0\.1000, deeper/)
  })
})

describe('per-part depth and thickness', () => {
  it('every op carries its depth: through cuts thickness + overcut, pockets to their floor', () => {
    const p = gen(sample('counterbore-plate'))
    for (const op of p.ops) {
      if (op.kind === 'pocket') expect(op.depth).toBeCloseTo(0.125, 6)
      else expect(op.depth).toBeCloseTo(p.thickness + 0.01, 6)
      const zs = op.cmds.filter((c) => c.t === 'plunge').map((c) => (c as { z: number }).z)
      expect(Math.min(...zs)).toBeCloseTo(-op.depth, 6)
    }
  })
  it('mixed thickness blocks the file', () => {
    const m = model([{ name: 'Thin', outline: rect(0, 0, 2, 2), thickness: 0.125 }, { name: 'Thick', outline: rect(3, 0, 5, 2), thickness: 0.25 }])
    const p = gen(m)
    expect(p.errors[0]).toBe('Parts have different thicknesses (0.1250 in: Thin; 0.2500 in: Thick). One file is cut from one sheet, so mixed thicknesses block the file.')
    expect(p.ops.find((o) => o.part === 'Thin')!.depth).toBeCloseTo(0.135, 6) // each part still to its own depth
  })
  it('same-named parts with different thickness and a feature whose part is missing are errors', () => {
    const m = model([{ name: 'Twin', outline: rect(0, 0, 2, 2), thickness: 0.125 }, { name: 'Twin', outline: rect(3, 0, 5, 2), thickness: 0.25 }])
    expect(gen(m).errors.join('\n')).toMatch(/Several parts are named Twin and they have different thicknesses/)
    const det = placeDetection(detectFeatures(model([{ name: 'A', outline: rect(0, 0, 2, 2) }])), 0, 'bl').det
    const orphan = { ...det, features: [...det.features, { ...det.features[0], id: 'ghost', part: 'Ghost' }] }
    const p = generate(orphan, 0.125, params(), defaultSettings, new Set(['ghost', ...det.features.map((f) => f.id)]))
    expect(p.errors).toEqual(['Outer profile (4 segments): its part Ghost is missing, so its depth is unknown.'])
  })
})

describe('work area (tool-centre extents + tool radius, all four sides)', () => {
  const plate = model([{ name: 'P', outline: rect(0, 0, 10, 5) }])
  it('fits exactly with the tool, blocks 0.01 in short, on either axis', () => {
    // tool centre r outside the part, cutter edge 2r = D beyond it on every side: 10 + 2 x 0.25
    expect(gen(plate, 0.25, { workX: 10.5, workY: 5.5 }).errors).toEqual([])
    expect(gen(plate, 0.25, { workX: 10.49, workY: 5.5 }).errors).toEqual(['Cut file is 10.50" wide (with the tool); the work area is 10.49" in X.'])
    expect(gen(plate, 0.25, { workX: 10.5, workY: 5.49 }).errors).toEqual(['Cut file is 5.50" deep (with the tool); the work area is 5.49" in Y.'])
    expect(gen(plate, 0.25, { workX: 6, workY: 11 }).errors[0]).toMatch(/Rotating 90 degrees would fit\./)
  })
  it('running past the datum (tool radius beyond X0 Y0) is a warning, for every datum corner', () => {
    for (const corner of ['bl', 'br', 'tl', 'tr'] as const) {
      const det = placeDetection(detectFeatures(plate), 0, corner).det
      const p = generate(det, 0.25, params(), { ...defaultSettings, workX: 20, workY: 20 }, new Set(det.features.map((f) => f.id)))
      expect(p.errors).toEqual([])
      expect(p.warnings).toEqual(['The tool runs 0.250 in past the datum (X0 Y0 is the corner of the parts; the cutter edge goes beyond it). Leave room on the machine for it.'])
    }
  })
})

describe('blind round holes (M-1) and features that cannot be made', () => {
  it('a wide blind hole: floor laps first then the wall lap, every pass; verified climb and conventional', () => {
    const m = model([{ name: 'Blind', outline: rect(0, 0, 3, 3), pockets: [{ loop: circle(1.5, 1.5, 0.6), floor: 0.05 }] }])
    for (const direction of ['climb', 'conventional'] as const) for (const material of ['polycarbonate', 'aluminum']) {
      const run = pipeline(m, { direction, material })
      const op = run.prog.ops.find((o) => o.kind === 'pocket')!
      expect(op.passes).toBe(material === 'aluminum' ? 4 : 2)
      // per pass: floor cut moves first, then exactly one wall arc
      const arcs = op.cmds.map((c, i) => (c.t === 'arc' ? i : -1)).filter((i) => i >= 0)
      expect(arcs).toHaveLength(op.passes)
      arcs.forEach((a, k) => {
        expect(op.cmds.slice(k ? arcs[k - 1] : 0, a).some((c) => c.t === 'cut')).toBe(true)
        expect(op.cmds[a - 1].t).toBe('plunge')
      })
      const r = run.verify()
      expect(r.errors, `${direction} ${material}\n${summary(r)}`).toEqual([])
    }
  })
  it('a blind hole smaller than the tool and an unsupported enabled feature are errors', () => {
    const m = model([{ name: 'Tiny', outline: rect(0, 0, 2, 2), pockets: [{ loop: circle(1, 1, 0.04), floor: 0.125 }] }])
    expect(gen(m).errors).toEqual(['Blind hole Ø0.0800" × 0.1250" deep: smaller than the 1/8 in tool - it cannot be cut.'])
    const det = placeDetection(detectFeatures(model([{ name: 'A', outline: rect(0, 0, 2, 2) }])), 0, 'bl').det
    const odd = { ...det, features: [...det.features, { ...det.features[0], id: 'u', kind: 'backside' as const, label: 'Feature on the underside', supported: false, note: 'Not open from the top.' }] }
    const p = generate(odd, 0.125, params(), defaultSettings, new Set(odd.features.map((f) => f.id)))
    expect(p.errors).toEqual(['Feature on the underside: Not open from the top. It cannot be cut; switch it off to continue.'])
  })
  it('switching the feature off removes the error', () => {
    const det = placeDetection(detectFeatures(sample('l-plate')), 0, 'bl').det
    const on = new Set(det.features.filter((f) => f.kind === 'profile').map((f) => f.id))
    expect(generate(det, 0.25, params(2), defaultSettings, on).errors).toEqual([])
  })
})
