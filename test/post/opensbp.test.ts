// ShopBot post safety: arcs (tiny pieces, full circles, minimum chord), the post's own checks (comment-only file
// on failure), error / override comment lines, and the verifier's view of each posted file.
import { describe, expect, it } from 'vitest'
import { circle, codes, model, pipeline, rect, sample, summary } from '../verify/helpers'
import { defaultSettings, generate, Op, Program } from '../../src/cam/toolpath'
import { detectFeatures, placeDetection } from '../../src/cam/features'
import { materials, paramsFor, tools } from '../../src/cam/library'
import { ERROR_PREFIX, MIN_CHORD, OVERRIDE_PREFIX, postOpenSBP } from '../../src/post/opensbp'
import { verifyPosted } from '../../src/verify'

const meta = { part: 'test', tool: '1/8"', material: 'Polycarbonate', toolNumber: 1 }
const lplate = () => {
  const det = placeDetection(detectFeatures(sample('l-plate')), 0, 'bl').det
  return generate(det, 0.125, paramsFor(tools[0], materials[0]), defaultSettings, new Set(det.features.map((f) => f.id)))
}
const withOp = (op: Partial<Op>): Program => ({
  ...lplate(), errors: [],
  ops: [{ name: 'Arc test', featureId: 'x', kind: 'hole', passes: 1, depth: 0.135, cmds: [], ...op }],
})
const motion = (text: string) => text.split('\n').filter((l) => /^(J2|J3|JZ|M3|CG), /.test(l))
const cgs = (text: string) => text.split('\n').filter((l) => l.startsWith('CG, '))

describe('arcs', () => {
  const start = [{ t: 'rapidXY' as const, x: 1, y: 1 }, { t: 'rapidZ' as const, z: 0.05 }, { t: 'plunge' as const, z: -0.1 }]
  const end = [{ t: 'rapidZ' as const, z: 0.25 }]
  it('an arc whose chord is below the minimum (0.0098 in) becomes a straight move', () => {
    // 90 degree arc of radius 0.005: chord 0.00707
    const text = postOpenSBP(withOp({ cmds: [...start, { t: 'arc', x: 1.005, y: 1.005, i: 0, j: 0.005, cw: false }, ...end] }), meta)
    expect(cgs(text)).toEqual([])
    expect(text).toMatch(/^M3, 1\.0050, 1\.0050, -0\.1000$/m)
    expect(MIN_CHORD).toBe(0.0098)
  })
  it('an arc that rounds to no move at all is dropped (never a CG with end == start = full circle)', () => {
    const r = 0.0625, a = 1e-4 // a corner kink fill arc, as the offset makes (S-3)
    const ex = 1 + r - r * Math.cos(a), ey = 1 + r * Math.sin(a)
    const text = postOpenSBP(withOp({ cmds: [...start, { t: 'arc', x: ex, y: ey, i: r, j: 0, cw: true }, { t: 'cut', x: 2, y: 1 }, ...end] }), meta)
    expect(cgs(text)).toEqual([])
    const m = motion(text)
    expect(m.filter((l) => l === 'M3, 1.0000, 1.0000, -0.1000')).toHaveLength(1) // the plunge only, no zero move
  })
  it('an arc with a radius below 1e-4 is a line', () => {
    const text = postOpenSBP(withOp({ cmds: [...start, { t: 'arc', x: 1.00005, y: 1.00005, i: 0.00005, j: 0, cw: true }, { t: 'cut', x: 2, y: 1 }, ...end] }), meta)
    expect(cgs(text)).toEqual([])
  })
  it('a full circle is split into pieces of < 180 degrees, the last ending exactly at the start', () => {
    const text = postOpenSBP(withOp({ cmds: [...start, { t: 'arc', x: 1, y: 1, i: 0.5, j: 0, cw: false }, ...end] }), meta)
    const c = cgs(text)
    expect(c).toHaveLength(3)
    expect(c[2]).toMatch(/^CG, , 1\.0000, 1\.0000, /)
    expect(c.slice(0, 2).every((l) => !/^CG, , 1\.0000, 1\.0000, /.test(l))).toBe(true)
  })
  it('a long arc that is shallow stays an arc; pieces shorter than the minimum chord inside it become lines', () => {
    // 200 degrees of radius 1: split into two pieces, both with long chords
    const a1 = (200 * Math.PI) / 180
    const cmds = [{ t: 'rapidXY' as const, x: 2, y: 1 }, start[1], start[2], { t: 'arc' as const, x: 1 + Math.cos(a1), y: 1 + Math.sin(a1), i: -1, j: 0, cw: false }, ...end]
    expect(cgs(postOpenSBP(withOp({ cmds }), meta))).toHaveLength(2)
  })
  it('every posted sample: each CG is under 180 degrees, closes on its radius, and never has end == start', () => {
    for (const name of ['l-plate', 'counterbore-plate', 'nested-sheet']) for (const tool of ['0.125', '0.25']) {
      const run = pipeline(sample(name), { tool })
      let x = 0, y = 0
      for (const l of run.text.split('\n')) {
        const v = l.split(', ')
        if (/^(J2|J3|M3)$/.test(v[0])) { x = +v[1]; y = +v[2]; continue }
        if (v[0] !== 'CG') continue
        const [ex, ey, i, j] = [+v[2], +v[3], +v[4], +v[5]]
        expect(ex !== x || ey !== y).toBe(true)
        expect(Math.hypot(ex - x, ey - y)).toBeGreaterThanOrEqual(MIN_CHORD - 1e-4)
        expect(Math.abs(Math.hypot(i, j) - Math.hypot(x + i - ex, y + j - ey))).toBeLessThan(0.002)
        x = ex; y = ey
      }
    }
  }, 60000)
})

describe('the post checks its input again', () => {
  it('invalid settings, cut parameters, tool number or command stream: comment-only file, no motion', () => {
    const p = lplate()
    const bad: Program[] = [
      { ...p, settings: { ...p.settings, clearHeight: 0.01 } },
      { ...p, params: { ...p.params, feedXY: NaN } },
      { ...p, ops: [{ ...p.ops[0], cmds: [{ t: 'rapidZ', z: 0.05 }, ...p.ops[0].cmds] }] }, // XY rapid at Z 0.05
      { ...p, ops: [{ ...p.ops[0], cmds: [...p.ops[0].cmds, { t: 'rapidZ', z: -0.5 }] }] },
      { ...p, ops: [] },
    ]
    for (const prog of bad) {
      const text = postOpenSBP(prog, meta)
      expect(motion(text)).toEqual([])
      expect(text.split('\n').filter(Boolean).every((l) => l.startsWith("'"))).toBe(true)
      expect(text).toMatch(new RegExp(`^' ${ERROR_PREFIX}`, 'm'))
      expect(text).not.toMatch(/NaN|undefined|Infinity/)
      expect(codes(verifyPosted(text, sample('l-plate'), { turns: 0, corner: 'bl', toolDiameter: 0.125, thickness: 0.125, overcut: 0.01, climb: true }))).toContain('S10')
    }
    expect(motion(postOpenSBP(p, { ...meta, toolNumber: 0 }))).toEqual([])
  })
  it('an override never turns a comment-only file into motion', () => {
    const p = lplate()
    const bad = { ...p, settings: { ...p.settings, overcut: 0.5 } }
    expect(motion(postOpenSBP(bad, meta, ['Overcut is 0.5 in; it must be between 0 and 0.05 in (it cuts into the spoilboard).']))).toEqual([])
  })
})

describe('error and override lines', () => {
  // 0.1 in apart: both outlines are refused; the holes are still cut
  const two = pipeline(model([
    { name: 'Part A', outline: rect(0, 0, 3, 2), holes: [circle(1.5, 1, 0.3, false)] },
    { name: 'Part B', outline: rect(3.1, 0, 6, 2), holes: [circle(4.5, 1, 0.3, false)] },
  ]), { tool: '0.25' })
  const tool = tools[2]
  const m = { part: 'two', tool: tool.name, material: 'Polycarbonate', toolNumber: tool.toolNumber }
  it('errors not overridden: one "ERROR - DO NOT RUN" block per error after the header comments', () => {
    const text = postOpenSBP(two.prog, m)
    const L = text.split('\n')
    expect(L[0]).toBe("' two")
    expect(L[1]).toMatch(/^' 1\/4" 2-flute upcut/)
    expect(L.filter((l) => l.startsWith(`' ${ERROR_PREFIX}`))).toHaveLength(3)
    expect(L.indexOf('SA')).toBeGreaterThan(L.findIndex((l) => l.startsWith(`' ${ERROR_PREFIX}`)))
    for (const l of L) expect(l.length).toBeLessThanOrEqual(80)
    // the long message is wrapped, nothing is lost
    const joined = L.filter((l) => l.startsWith("'")).map((l) => l.replace(/^'\s+/, '')).join(' ')
    expect(joined).toContain('Largest bit that fits this gap: none.')
  })
  it('overridden: the accepted errors are listed as OVERRIDDEN ERROR, the refused cuts stay out', () => {
    const accepted = [...two.prog.errors, 'Safety check S3: Not cut free: the outline of Part A ...']
    const text = postOpenSBP(two.prog, m, accepted)
    expect(text).not.toContain(ERROR_PREFIX)
    expect(text.split('\n').filter((l) => l.startsWith(`' ${OVERRIDE_PREFIX}`))).toHaveLength(4)
    expect(motion(text)).toEqual(motion(postOpenSBP(two.prog, m)))           // only comments differ
    expect(two.prog.ops.filter((o) => o.kind === 'profile')).toHaveLength(0) // refused outlines are not in the program
    expect(text).not.toMatch(/Outer profile/)
  })
  it('a partial override leaves the other errors as ERROR lines', () => {
    const text = postOpenSBP(two.prog, m, [two.prog.errors[1]])
    expect(text.split('\n').filter((l) => l.startsWith(`' ${OVERRIDE_PREFIX}`))).toHaveLength(1)
    expect(text.split('\n').filter((l) => l.startsWith(`' ${ERROR_PREFIX}`))).toHaveLength(2)
  })
  it('the verifier reads files with error and override comments', () => {
    const r = two.verify(postOpenSBP(two.prog, m, two.prog.errors))
    expect(codes(r), summary(r)).toEqual(['S3', 'S7']) // the outlines were refused: nothing cut free
  })
})
