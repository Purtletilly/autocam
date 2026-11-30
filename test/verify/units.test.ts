import { describe, expect, it } from 'vitest'
import { parseSbp } from '../../src/verify/sbpParse'
import { Issues } from '../../src/verify/types'
import { gridFor, simulate, StockSim, UNCUT_ID } from '../../src/verify/heightmap'
import { buildTarget, CLS_OPENING, CLS_PART, CLS_WASTE, placementFor, scanFill, stepParts, transformLoop } from '../../src/verify/target'
import { loopBox } from '../../src/verify/vgeom'
import { detectFeatures, placeDetection } from '../../src/cam/features'
import { circle, codes, model, pipeline, rect, rrect, sample } from './helpers'
import { verifyPosted, verifyPostedAsync } from '../../src/verify'
import type { Loop } from '../../src/geom'

const HEAD = "' t\nSA\nCN, 90\nIF %(25)=1 THEN GOTO UNIT_ERROR\n&PWMaterial = 0.2500\n&PWZorigin = Part Surface\nC7\n&Tool = 1\nC9\n&ToolName = \"1/8 in\"\nTR, 12000\nC6\nPAUSE 2.00\nJZ, 0.2500\n"
const TAIL = 'C7\nEND\n\n\nUNIT_ERROR:\nCN, 91\nEND\n'
const parse = (body: string) => { const is = new Issues(); const p = parseSbp(HEAD + body + TAIL, is); return { p, is } }

describe('sbp parser', () => {
  it('reads a clean file without issues', () => {
    const { p, is } = parse('J2, 1.0000, 1.0000\nMS, 0.5000, 0.1250\nJ3, 1.0000, 1.0000, 0.0500\nM3, 1.0000, 1.0000, -0.1000\nM3, 2.0000, 1.0000, -0.1000\nJ3, 2.0000, 1.0000, 0.2500\n')
    expect(is.list).toEqual([])
    expect(p.moves.map((m) => m.cmd)).toEqual(['JZ', 'J2', 'J3', 'M3', 'M3', 'J3'])
    expect(p.moves[4]).toMatchObject({ x0: 1, x1: 2, z0: -0.1, rapid: false, msXY: 0.5 })
  })
  it('CG: centre relative to the start, 1 = CW, -1 = CCW, end == start = full circle', () => {
    const { p, is } = parse('J2, 1.0000, 0.0000\nMS, 0.5000, 0.1250\nM3, 1.0000, 0.0000, -0.1\nCG, , 0.0000, 1.0000, -1.0000, 0.0000, , -1\nCG, , 1.0000, 0.0000, 0.0000, -1.0000, , 1\nCG, , 1.0000, 0.0000, -1.0000, 0.0000, , -1\n')
    const arcs = p.moves.filter((m) => m.arc)
    expect(arcs[0].arc!.sweep).toBeCloseTo(Math.PI / 2)
    expect(arcs[1].arc!.sweep).toBeCloseTo(-Math.PI / 2)
    expect(arcs[2].arc!.sweep).toBeCloseTo(2 * Math.PI)
    expect(is.errors.map((e) => e.message).join()).toMatch(/FULL circle/)
  })
  it('radius mismatch and > 180 degree arcs are S8', () => {
    const { is } = parse('J2, 1.0000, 0.0000\nMS, 0.5000, 0.1250\nM3, 1.0000, 0.0000, -0.1\nCG, , 0.0000, 1.0100, -1.0000, 0.0000, , -1\nCG, , 1.0000, 0.0000, 0.0000, -1.0000, , -1\n')
    expect(is.errors.map((e) => e.code)).toEqual(['S8', 'S8'])
  })
  it.each([
    ['unknown command', 'M5, 1.0000, 2.0000\n'],
    ['extra space', 'J2,  1.0000, 1.0000\n'],
    ['bad number', 'J2, 1.0e3, 1.0000\n'],
    ['wrong arity', 'J3, 1.0000, 1.0000\n'],
    ['non-ASCII', "' café\n"],
    ['label inside', 'FOO:\n'],
  ])('%s is S10', (_n, body) => {
    expect(parse(body).is.errors.map((e) => e.code)).toContain('S10')
  })
  it('missing final newline, missing END and missing header are S10', () => {
    const text = HEAD + 'J2, 1.0000, 1.0000\n' + TAIL
    for (const t of [text.slice(0, -1), HEAD + 'J2, 1.0000, 1.0000\n', text.replace('SA\n', '')]) {
      const is = new Issues(); parseSbp(t, is)
      expect(is.errors.map((e) => e.code)).toContain('S10')
    }
  })
  it('cutting before TR/C6, or without a dwell, is S9', () => {
    const is = new Issues()
    parseSbp(HEAD.replace('PAUSE 2.00\n', '') + 'J2, 1.0000, 1.0000\nMS, 0.5000, 0.1250\nM3, 1.0000, 1.0000, -0.1\n' + TAIL, is)
    expect(is.errors.map((e) => e.message).join()).toMatch(/dwell/)
  })
})

describe('height-field simulator', () => {
  const g = gridFor({ minx: 0, miny: 0, maxx: 2, maxy: 2 }, 0.2, 0.01)
  it('a straight cut removes exactly the cells within the tool radius of the path', () => {
    const sim = simulate([{ x0: 0.5, y0: 1, z0: -0.1, x1: 1.5, y1: 1, z1: -0.1, rapid: false }], g, 0.0625)
    for (let c = 0; c < sim.height.length; c++) {
      const [x, y] = sim.centre(c)
      const t = Math.max(0.5, Math.min(1.5, x)), d = Math.hypot(x - t, y - 1)
      if (d < 0.0625 - 1e-9) expect(sim.height[c]).toBeCloseTo(-0.1, 6)
      if (d > 0.0625 + 1e-9) expect(sim.height[c]).toBe(0)
    }
  })
  it('records which move lowered each cell and the height before (rapids break the record)', () => {
    const sim = new StockSim(g, 0.0625)
    sim.apply({ x0: 1, y0: 1, z0: -0.05, x1: 1, y1: 1, z1: -0.05, rapid: false }, 7)
    sim.apply({ x0: 1, y0: 1, z0: -0.1, x1: 1, y1: 1, z1: -0.1, rapid: false }, 8)
    const c = Math.floor((1 - g.y0) / g.cell) * g.cols + Math.floor((1 - g.x0) / g.cell)
    expect(sim.cutBy[c]).toBe(8)
    expect(sim.before[c]).toBeCloseTo(-0.05, 6)
    sim.apply({ x0: 1, y0: 1, z0: -0.2, x1: 1, y1: 1, z1: -0.2, rapid: true }, 9)
    expect(sim.cutBy[c]).toBe(-1)
    expect(sim.cutBy[0]).toBe(UNCUT_ID)
  })
  it('an arc sweeps the annulus between r-R and r+R', () => {
    const sim = simulate([{ x0: 1.5, y0: 1, z0: -0.1, x1: 0.5, y1: 1, z1: -0.1, rapid: false, arc: { cx: 1, cy: 1, r0: 0.5, r1: 0.5, a0: 0, sweep: Math.PI } }], g, 0.0625)
    const at = (x: number, y: number) => sim.height[Math.floor((y - g.y0) / g.cell) * g.cols + Math.floor((x - g.x0) / g.cell)]
    expect(at(1.005, 1.505)).toBeCloseTo(-0.1, 6)
    expect(at(1.005, 0.505)).toBe(0) // the other half
    expect(at(1.005, 1.005)).toBe(0) // centre
  })
})

describe('target and placement', () => {
  const loopsEqual = (a: Loop, b: Loop) => a.every((s, i) => Math.hypot(s.a.x - b[i].a.x, s.a.y - b[i].a.y) < 1e-9 && Math.hypot(s.b.x - b[i].b.x, s.b.y - b[i].b.y) < 1e-9)
  it('own placement agrees with placeDetection for 4 rotations x 4 corners', () => {
    const m = model([{ name: 'A', outline: rect(1, 2, 5, 4), holes: [circle(2, 3, 0.25)] }, { name: 'B', outline: rect(6, 2.5, 7, 3.5) }])
    const det = detectFeatures(m)
    const parts = stepParts(m, new Issues())
    for (let turns = 0; turns < 4; turns++) for (const corner of ['bl', 'br', 'tl', 'tr'] as const) {
      const pl = placementFor(parts, turns, corner)
      const placed = placeDetection(det, turns, corner)
      const prof = det.features.filter((f) => f.kind === 'profile')
      prof.forEach((f) => {
        const mine = transformLoop(f.loop, turns, pl.dx, pl.dy)
        const theirs = placed.det.features.find((g) => g.id === f.id)!.loop
        expect(loopsEqual(mine, theirs), `${turns} ${corner}`).toBe(true)
      })
      const b = loopBox(transformLoop(parts[0].outlines[0], turns, pl.dx, pl.dy))
      expect(Math.min(b.minx, b.maxx)).toBeDefined()
    }
  })
  it('scanline fill counts a vertex exactly on a row centre once', () => {
    const g = { x0: 0, y0: 0, cell: 0.01, cols: 100, rows: 100 }
    // a diamond whose left/right vertices lie exactly on the row centre y = 0.505
    const diamond = [{ x: 0.2, y: 0.505 }, { x: 0.5, y: 0.205 }, { x: 0.8, y: 0.505 }, { x: 0.5, y: 0.805 }]
    const rows = new Map<number, number>()
    scanFill(g, [diamond], (j, i0, i1) => rows.set(j, (rows.get(j) ?? 0) + i1 - i0 + 1))
    expect(rows.get(50)).toBeGreaterThan(55)
    for (let j = 22; j < 80; j++) expect(rows.get(j), `row ${j}`).toBeGreaterThan(0)
  })
  it('counterbore: top, pocket floor, through bore and waste', () => {
    const m = sample('counterbore-plate')
    const parts = stepParts(m, new Issues())
    const pl = placementFor(parts, 0, 'bl')
    const g = gridFor({ minx: 0, miny: 0, maxx: 5, maxy: 5 }, 0.3, 0.01)
    const t = buildTarget(parts, pl, g, 0.0625, new Issues())
    const at = (x: number, y: number) => { const c = Math.floor((y - g.y0) / g.cell) * g.cols + Math.floor((x - g.x0) / g.cell); return [t.cls[c], t.height[c]] }
    expect(at(0.3, 2.5)).toEqual([CLS_PART, 0])
    expect(at(2.5, 0.75)[0]).toBe(CLS_PART); expect(at(2.5, 0.75)[1]).toBeCloseTo(-0.125)
    expect(at(2.5, 2.5)[0]).toBe(CLS_OPENING)
    expect(at(-0.1, 2.5)[0]).toBe(CLS_WASTE)
  })
  it('rounded outlines have an exact bounding box', () => {
    const b = loopBox(rrect(0, 0, 3, 2, 0.5))
    expect([b.minx, b.miny, b.maxx, b.maxy]).toEqual([0, 0, 3, 2])
    const c = loopBox(circle(1, 1, 0.3))
    expect(c.maxy).toBeCloseTo(1.3, 12)
  })
})

describe('determinism (S11) and invariance (S14)', () => {
  it('same input gives a byte-identical file and an identical verdict', () => {
    const m = sample('counterbore-plate')
    const a = pipeline(m), b = pipeline(m)
    expect(a.text).toBe(b.text)
    const ra = a.verify(), rb = b.verify()
    expect(ra.errors).toEqual(rb.errors)
    expect(ra.stats.cutLength).toBe(rb.stats.cutLength)
  })
  const shift = (l: Loop, f: (p: { x: number; y: number }) => { x: number; y: number }, mirror = false): Loop =>
    l.map((s) => s.kind === 'line' ? { ...s, a: f(s.a), b: f(s.b) } : { ...s, a: f(s.a), b: f(s.b), c: f(s.c), ccw: mirror ? !s.ccw : s.ccw })
  const transformModel = (m: ReturnType<typeof sample>, f: (p: { x: number; y: number }) => { x: number; y: number }, mirror = false) => ({
    ...m, solids: m.solids.map((s) => ({ ...s, faces: s.faces.map((fc) => ({ ...fc, loops: fc.loops.map((l) => shift(l, f, mirror)) })) })),
  })
  it('translated, rotated 90 degrees and mirrored inputs: same cut length and the same verdict', () => {
    const base = sample('l-plate')
    const ref = pipeline(base).verify()
    for (const [name, f, mir] of [
      ['translate', (p: { x: number; y: number }) => ({ x: p.x + 0.3, y: p.y - 0.7 }), false],
      ['rotate', (p: { x: number; y: number }) => ({ x: -p.y, y: p.x }), false],
      ['mirror', (p: { x: number; y: number }) => ({ x: -p.x, y: p.y }), true],
    ] as const) {
      const m = transformModel(base, f, mir)
      const r = pipeline(m).verify()
      expect(codes(r), name).toEqual(codes(ref))
      expect(r.stats.cutLength, name).toBeCloseTo(ref.stats.cutLength, 3)
    }
  })
})

describe('async', () => {
  it('verifyPostedAsync gives the same result as verifyPosted', async () => {
    const run = pipeline(sample('counterbore-plate'))
    const a = verifyPosted(run.text, run.model, run.opts)
    const b = await verifyPostedAsync(run.text, run.model, run.opts)
    expect(b.errors).toEqual(a.errors)
    expect(b.ok).toBe(a.ok)
  })
  it('can be cancelled', async () => {
    const run = pipeline(sample('counterbore-plate'))
    const ac = new AbortController(); ac.abort()
    await expect(verifyPostedAsync(run.text, run.model, run.opts, ac.signal)).rejects.toThrow(/cancelled/)
  })
})
