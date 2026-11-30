// Units, assembly transforms (ITEM_DEFINED_TRANSFORMATION, MAPPED_ITEM, mirroring) and sheet orientation.
import { describe, expect, it } from 'vitest'
import { detectFeatures } from '../../src/cam/features'
import { Arc } from '../../src/geom'
import { loopArea } from '../../src/step/loops'
import { parseStep } from '../../src/step/parser'
import { circle, multi, plate, polygon, rect, single, SolidSpec, StepWriter, UnitSpec } from './fixture'
import { bboxOf, bottomFace, ok, refuse, topFace } from './helpers'

const part = (x0 = 0, y0 = 0, k = 1, name = 'Part') =>
  plate({ name, outline: rect(x0, y0, x0 + 4 * k, y0 + 2 * k), holes: [circle(x0 + 1 * k, y0 + 1 * k, 0.25 * k)], t: 0.5 * k })

describe('units', () => {
  const cases: [UnitSpec, number, string][] = [
    ['m', 0.0254, 'metre'], ['mm', 25.4, 'millimetre'], ['cm', 2.54, 'centimetre'], ['um', 25400, 'micrometre'],
    ['inch', 1, 'inch'], ['foot', 1 / 12, 'foot'], [{ name: 'THOU', factor: 0.001, base: 'inch' }, 1000, 'thou'],
  ]
  for (const [u, k, name] of cases)
    it(`${typeof u === 'string' ? u : u.name}: coordinates converted to inches`, () => {
      const m = ok(single(part(0, 0, k), u))
      expect(m.unitName).toBe(name)
      const b = bboxOf(bottomFace(m).loops)
      expect(b.x1 - b.x0).toBeCloseTo(4, 9)
      expect(b.y1 - b.y0).toBeCloseTo(2, 9)
      const det = detectFeatures(m)
      expect(det.parts[0].thickness).toBeCloseTo(0.5, 9)
      expect(det.features.find((f) => f.kind === 'hole')!.diameter).toBeCloseTo(0.5, 9)
    })
  it('inch files are exact (no 1.0000000000000002 factor)', () => {
    expect(ok(single(part(), 'inch')).toInch).toBe(1)
  })
  it('the conversion factor decides, not the unit name', () => {
    const t = single(part(0, 0, 2.54), { name: 'INCH', factor: 10, base: 'mm' })
    const m = ok(t)
    expect(m.toInch).toBeCloseTo(10 / 25.4, 12)
    expect(bboxOf(bottomFace(m).loops).x1).toBeCloseTo(4, 9)
  })
  it('no length unit declared is an error, not "metres assumed"', () => {
    refuse(single(part(), 'none'), /no length unit/)
  })
  it('a context without units is an error', () => {
    const w = new StepWriter()
    const ctx = w.context('inch', { noUnitContext: true })
    w.part('P', [w.solid(part())], ctx)
    refuse(w.text(), /declares no units/)
  })
  it('a conversion-based unit without a factor is an error', () => {
    const t = single(part(), 'inch').replace(/CONVERSION_BASED_UNIT\('INCH',#\d+\)/, "CONVERSION_BASED_UNIT('INCH',$)")
    refuse(t, /"INCH".*no conversion factor/)
  })
  it('an SI length unit that is not a metre is an error', () => {
    const t = single(part(), 'mm').replace('SI_UNIT(.MILLI.,.METRE.)', 'SI_UNIT(.MILLI.,.SECOND.)')
    refuse(t, /not a metre/)
  })
  it('an unknown SI prefix is an error', () => {
    refuse(single(part(), 'mm').replace('SI_UNIT(.MILLI.,.METRE.)', 'SI_UNIT(.WIBBLE.,.METRE.)'), /unknown SI prefix/)
  })
})

describe('several parts and assembly transforms', () => {
  it('parts in one representation keep their positions', () => {
    const m = ok(multi([part(0, 0, 1, 'A'), part(10, 3, 1, 'B')]))
    expect(m.solids.map((s) => s.name)).toEqual(['A', 'B'])
    expect(bboxOf(bottomFace(m, 1).loops)).toEqual({ x0: 10, y0: 3, x1: 14, y1: 5 })
  })

  const assembly = (opts: Parameters<StepWriter['assemble']>[3] = {}, at: Parameters<StepWriter['assemble']>[2] = { o: [10, 5, 0] }) => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const asm = w.part('Asm', [], ctx)
    const child = w.part('Part', [w.solid(part())], ctx)
    w.assemble(asm, child, at, opts)
    return w.text()
  }
  it('ITEM_DEFINED_TRANSFORMATION moves the part (standard order)', () => {
    const m = ok(assembly())
    expect(bboxOf(bottomFace(m).loops)).toEqual({ x0: 10, y0: 5, x1: 14, y1: 7 })
  })
  it('relationship written parent-first is recognised from the assembly usage', () => {
    expect(bboxOf(bottomFace(ok(assembly({ swapReps: true }))).loops)).toEqual({ x0: 10, y0: 5, x1: 14, y1: 7 })
  })
  it('transform items listed the other way round are recognised', () => {
    expect(bboxOf(bottomFace(ok(assembly({ swapItems: true }))).loops)).toEqual({ x0: 10, y0: 5, x1: 14, y1: 7 })
  })
  it('without product structure the standard order is used', () => {
    expect(bboxOf(bottomFace(ok(assembly({ noUsage: true }))).loops)).toEqual({ x0: 10, y0: 5, x1: 14, y1: 7 })
  })
  it('any Z rotation (30 degrees) is applied exactly, arcs included', () => {
    const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6)
    const m = ok(assembly({}, { o: [1, 2, 0], x: [c, s, 0] }))
    const det = detectFeatures(m)
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.center!.x).toBeCloseTo(1 + c * 1 - s * 1, 12)
    expect(h.center!.y).toBeCloseTo(2 + s * 1 + c * 1, 12)
    expect(h.diameter).toBeCloseTo(0.5, 12)
    const corner = det.features.find((f) => f.kind === 'profile')!.loop.map((q) => q.a)
    expect(corner.some((p) => Math.abs(p.x - (1 + 4 * c)) < 1e-12 && Math.abs(p.y - (2 + 4 * s)) < 1e-12)).toBe(true)
  })
  it('a 90 degree rotation is exact', () => {
    const m = ok(assembly({}, { o: [0, 0, 0], x: [0, 1, 0] }))
    expect(bboxOf(bottomFace(m).loops)).toEqual({ x0: -2, y0: 0, x1: 0, y1: 4 })
  })
  it('the same part placed twice gives two solids', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const asm = w.part('Asm', [], ctx)
    const child = w.part('Part', [w.solid(part())], ctx)
    w.assemble(asm, child, { o: [0, 0, 0] })
    w.assemble(asm, child, { o: [6, 0, 0] })
    const m = ok(w.text())
    expect(m.solids.map((s) => [s.name, s.instance])).toEqual([['Part', 1], ['Part (2)', 2]])
    expect(bboxOf(bottomFace(m, 1).loops).x0).toBe(6)
  })
  it('nested sub-assemblies compose their transforms', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const top = w.part('Top', [], ctx)
    const sub = w.part('Sub', [], ctx)
    const child = w.part('Part', [w.solid(part())], ctx)
    w.assemble(top, sub, { o: [10, 0, 0], x: [0, 1, 0] })
    w.assemble(sub, child, { o: [0, 5, 0] })
    // child at (0,5) in sub; sub rotated 90 degrees and moved to (10,0): (x,y) -> (10 - y, x)
    expect(bboxOf(bottomFace(ok(w.text())).loops)).toEqual({ x0: 3, y0: 0, x1: 5, y1: 4 })
  })
  it('each side of a transform uses its own units', () => {
    const w = new StepWriter()
    const asm = w.part('Asm', [], w.context('mm'))
    const child = w.part('Part', [w.solid(part())], w.context('inch'))
    w.assemble(asm, child, { o: [254, 0, 0] })
    const m = ok(w.text())
    expect(bboxOf(bottomFace(m).loops)).toEqual({ x0: 10, y0: 0, x1: 14, y1: 2 })
  })

  const mapped = (targets: string[], w: StepWriter, ctx: string) => {
    const solidRep = w.e(`ADVANCED_BREP_SHAPE_REPRESENTATION('',(${w.solid(part())},${w.ax([0, 0, 0])}),${ctx})`)
    const origin = w.ax([0, 0, 0])
    w.addItem(solidRep, origin)
    const map = w.e(`REPRESENTATION_MAP(${origin},${solidRep})`)
    const items = targets.map((t) => w.e(`MAPPED_ITEM('',${map},${t})`))
    w.e(`SHAPE_REPRESENTATION('Sheet',(${items.join(',')}),${ctx})`)
    return w.text()
  }
  it('MAPPED_ITEM: one solid per instance, each at its target', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const m = ok(mapped([w.ax([0, 0, 0]), w.ax([5, 1, 0])], w, ctx))
    expect(m.solids).toHaveLength(2)
    expect(bboxOf(bottomFace(m, 1).loops)).toEqual({ x0: 5, y0: 1, x1: 9, y1: 3 })
  })
  it('mirroring (CARTESIAN_TRANSFORMATION_OPERATOR_3D) keeps outlines CCW and holes as holes', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const cto = w.e(`CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',$,${w.dir(-1, 0, 0)},${w.dir(0, 1, 0)},${w.pt(0, 0, 0)},1.,${w.dir(0, 0, 1)})`)
    const m = ok(mapped([cto], w, ctx))
    expect(m.solids[0].mirrored).toBe(true)
    const top = topFace(m)
    expect(bboxOf(top.loops)).toEqual({ x0: -4, y0: 0, x1: 0, y1: 2 })
    expect(loopArea(top.loops[0])).toBeGreaterThan(0)
    expect(loopArea(top.loops[1])).toBeLessThan(0)
    const det = detectFeatures(m)
    const h = det.features.find((f) => f.kind === 'hole')!
    expect(h.center).toEqual({ x: -1, y: 1 })
    expect((h.loop[0] as Arc).ccw).toBe(false)
  })
  it('a scaled instance is refused', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const cto = w.e(`CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',$,${w.dir(1, 0, 0)},${w.dir(0, 1, 0)},${w.pt(0, 0, 0)},2.,${w.dir(0, 0, 1)})`)
    refuse(mapped([cto], w, ctx), /scales the part by 2.*scaled instances are not allowed/)
  })
  it('a transformation used as an assembly operator (rotation by CTO)', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const asm = w.part('Asm', [], ctx)
    const child = w.part('Part', [w.solid(part())], ctx)
    const cto = w.e(`CARTESIAN_TRANSFORMATION_OPERATOR_3D('','',$,${w.dir(0, 1, 0)},${w.dir(-1, 0, 0)},${w.pt(1, 0, 0)},$,${w.dir(0, 0, 1)})`)
    w.assemble(asm, child, { o: [0, 0, 0] }, { cto })
    // the unused target placement is in the parent, harmless with one part
    expect(bboxOf(bottomFace(ok(w.text())).loops)).toEqual({ x0: -1, y0: 0, x1: 1, y1: 4 })
  })
  it('an unused ITEM_DEFINED_TRANSFORMATION is refused', () => {
    const t = multi([part()]).replace('ENDSEC;\nEND-ISO', `#90001=ITEM_DEFINED_TRANSFORMATION('','',#3,#3);\nENDSEC;\nEND-ISO`)
    refuse(t, /ITEM_DEFINED_TRANSFORMATION #90001 is not used/)
  })
  it('an unused placement marker away from the origin is refused when there are several parts', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    w.part('Sheet', [w.solid(part(0, 0, 1, 'A')), w.solid(part(6, 0, 1, 'B'))], ctx, { marker: [5, 0, 0] })
    refuse(w.text(), /placement #\d+ away from the origin that no assembly transform uses/)
  })
  it('... but is harmless with a single part', () => {
    const w = new StepWriter()
    w.part('P', [w.solid(part())], w.context('inch'), { marker: [5, 0, 0] })
    ok(w.text())
  })
  it('a circular assembly is refused', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const a = w.part('A', [w.solid(part())], ctx)
    const b = w.part('B', [], ctx)
    w.assemble(a, b, { o: [1, 0, 0] })
    w.assemble(b, a, { o: [2, 0, 0] })
    refuse(w.text(), /circular/)
  })
})

describe('sheet orientation', () => {
  const pocketed: SolidSpec = plate({ outline: rect(0, 0, 4, 2), holes: [circle(1, 1, 0.25)], pockets: [{ loop: rect(2, 0.5, 3.5, 1.5), depth: 0.2 }], t: 0.5 })
  const withXf = (spec: SolidSpec, r: number[]) => {
    const w = new StepWriter()
    w.xf = { r }
    w.part('P', [w.solid(spec)], w.context('inch'))
    return w.text()
  }
  const flat = ok(single(pocketed))
  const sameAsFlat = (m: ReturnType<typeof ok>) => {
    const a = detectFeatures(m), b = detectFeatures(flat)
    expect(a.features.map((f) => f.label)).toEqual(b.features.map((f) => f.label))
    expect(a.parts[0].thickness).toBeCloseTo(0.5, 12)
    const pa = a.features.find((f) => f.kind === 'pocket')!, pb = b.features.find((f) => f.kind === 'pocket')!
    expect(bboxOf([pa.loop])).toEqual(bboxOf([pb.loop]))
  }
  const turns: [string, number[]][] = [
    ['+Y', [1, 0, 0, 0, 0, 1, 0, -1, 0]], ['-Y', [1, 0, 0, 0, 0, -1, 0, 1, 0]],
    ['+X', [0, 0, 1, 0, 1, 0, -1, 0, 0]], ['-X', [0, 0, -1, 0, 1, 0, 1, 0, 0]],
  ]
  for (const [side, r] of turns)
    it(`a sheet on edge with its pockets facing ${side} is turned an exact quarter turn, pockets on top`, () => {
      const m = ok(withXf(pocketed, r))
      expect(m.warnings.some((w) => /stands on edge/.test(w) && w.includes(side))).toBe(true)
      sameAsFlat(m)
    })
  it('a sheet on edge with only through holes is turned flat', () => {
    const m = ok(withXf(plate({ outline: rect(0, 0, 4, 2), holes: [circle(1, 1, 0.25)], t: 0.5 }), [1, 0, 0, 0, 0, 1, 0, -1, 0]))
    expect(detectFeatures(m).parts[0].thickness).toBeCloseTo(0.5, 12)
  })
  it('a tilted sheet (30 degrees) is refused', () => {
    const c = Math.cos(Math.PI / 6), s = Math.sin(Math.PI / 6)
    refuse(withXf(pocketed, [1, 0, 0, 0, c, -s, 0, s, c]), /sloped plane|tilted/)
  })
  it('a tiny tilt (0.001 degrees) is refused too: nothing is silently squashed flat', () => {
    const a = 1e-3 * Math.PI / 180, c = Math.cos(a), s = Math.sin(a)
    refuse(withXf(pocketed, [1, 0, 0, 0, c, -s, 0, s, c]), /sloped plane|tilted/)
  })
  it('an upside-down sheet (pockets underneath) is refused and never flipped', () => {
    const m = refuse(withXf(pocketed, [1, 0, 0, 0, -1, 0, 0, 0, -1]), /underside pocket or undercut.*never flipped/)
    expect(m.warnings.some((w) => /stands on edge/.test(w))).toBe(false)
  })
  it('an upside-down sheet with only through holes is fine (same part)', () => {
    ok(withXf(plate({ outline: rect(0, 0, 4, 2), holes: [circle(1, 1, 0.25)], t: 0.5 }), [1, 0, 0, 0, -1, 0, 0, 0, -1]))
  })
  it('a plain block that is valid along Z is left as drawn', () => {
    const m = ok(withXf(plate({ outline: rect(0, 0, 4, 2), t: 0.5 }), [1, 0, 0, 0, 0, 1, 0, -1, 0]))
    expect(m.warnings).toEqual([])
    expect(detectFeatures(m).parts[0].thickness).toBeCloseTo(2, 12)
  })
  it('a sheet on edge with only square pockets (valid along Z apart from the pockets) is turned flat', () => {
    const sq = plate({ outline: rect(0, 0, 4, 2), pockets: [{ loop: rect(1, 0.5, 3, 1.5), depth: 0.2 }], t: 0.5 })
    const m = ok(withXf(sq, [1, 0, 0, 0, 0, 1, 0, -1, 0]))
    const det = detectFeatures(m)
    expect(det.parts[0].thickness).toBeCloseTo(0.5, 12)
    expect(det.features.filter((f) => f.kind === 'pocket')).toHaveLength(1)
  })
  it('an upside-down block with a notch underneath is refused, not rolled onto its side', () => {
    // cross-section drawn in XY, extruded 6 in, then stood so the notch opens downwards and runs along Y
    const notch = plate({ outline: polygon([[0, 0], [0.5, 0], [0.5, 0.4], [1.5, 0.4], [1.5, 0], [2, 0], [2, 1], [0, 1]]), t: 6 })
    const m = refuse(withXf(notch, [1, 0, 0, 0, 0, -1, 0, 1, 0]), /underside pocket or undercut/)
    expect(m.warnings.some((w) => /stands on edge/.test(w))).toBe(false)
  })
  it('an inside-out solid is refused', () => {
    refuse(single(pocketed, 'inch', { invertShell: true }), /inside out/)
  })
  it('an ORIENTED_FACE that flips a reversed face back is accepted', () => {
    ok(single(pocketed, 'inch', { orientedFace: 1 }))
  })
  it('face bounds written with orientation .F. (and reversed edges) are accepted', () => {
    const m = ok(single(pocketed, 'inch', { reversedBounds: 1 }))
    expect(detectFeatures(m).features.map((f) => f.label)).toEqual(detectFeatures(flat).features.map((f) => f.label))
  })
  it('flat faces written with the plane axis pointing down are read by their true normal', () => {
    const m = ok(single(pocketed, 'inch', { downAxes: true }))
    expect(detectFeatures(m).features.map((f) => f.label)).toEqual(detectFeatures(flat).features.map((f) => f.label))
  })
  it('parse result does not depend on anything but the text (deterministic)', () => {
    const t = single(pocketed)
    expect(JSON.stringify(parseStep(t))).toBe(JSON.stringify(parseStep(t)))
  })
})
