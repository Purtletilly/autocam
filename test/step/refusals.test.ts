// Every refusal of the importer, each with a clear error that names the entity (SAFETY.md S13: fail closed).
import { describe, expect, it } from 'vitest'
import { detectFeatures } from '../../src/cam/features'
import { parseStep } from '../../src/step/parser'
import { circle, L, Loop2, multi, plate, polygon, rect, single, SolidSpec, StepWriter } from './fixture'
import { ok, refuse } from './helpers'

const base = (extra: Partial<Parameters<typeof plate>[0]> = {}) =>
  plate({ outline: rect(0, 0, 4, 3), holes: [circle(1, 1, 0.25)], pockets: [{ loop: rect(2, 1, 3, 2), depth: 0.2 }], t: 0.5, ...extra })
const addLines = (t: string, lines: string) => t.replace('ENDSEC;\nEND-ISO', `${lines}\nENDSEC;\nEND-ISO`)

describe('not STEP / damaged files', () => {
  it('text that is not STEP at all throws', () => {
    expect(() => parseStep('hello world')).toThrow(/Not a STEP file/)
    expect(() => parseStep('ISO-10303-21;\nHEADER;\nENDSEC;\n')).toThrow(/Not a STEP file/)
  })
  it('a truncated file is an error', () => {
    const t = single(base())
    refuse(t.slice(0, t.lastIndexOf('ENDSEC')), /truncated/)
  })
  it('a missing referenced entity is named', () => {
    const t = single(base()).replace(/MANIFOLD_SOLID_BREP\('Part',#\d+\)/, "MANIFOLD_SOLID_BREP('Part',#999999)")
    refuse(t, /entity #999999 \(referenced by #\d+\) is missing/)
  })
  it('a duplicated entity id is an error', () => {
    refuse(addLines(single(base()), "#1=CARTESIAN_POINT('',(9.,9.,9.));"), /#1 is defined more than once/)
  })
  it('an unreadable entity is an error', () => {
    refuse(addLines(single(base()), '#90000=CARTESIAN_POINT((1.,2.,3.)'), /Unreadable STEP entity #90000/)
    refuse(addLines(single(base()), "#90001=CARTESIAN_POINT('',(1.,2.,3.)) junk;"), /Unreadable STEP entity #90001/)
  })
  it('a file without solids is an error', () => {
    const w = new StepWriter()
    w.part('Empty', [], w.context('inch'))
    refuse(w.text(), /No solid bodies/)
  })
  it('comments and quotes or semicolons in names do not confuse the reader', () => {
    const t = single({ ...base(), name: "it''s; a /* part */" }).replace('DATA;', 'DATA;\n/* a comment; with a semicolon */')
    expect(ok(t).solids[0].name).toBe("it's; a /* part */")
  })
  it('a solid outside any representation is read when the file has a single length unit', () => {
    const w = new StepWriter()
    const ctx = w.context('mm')
    w.solid(base())
    w.part('Other', [], ctx)
    const m = ok(w.text())
    expect(m.unitName).toBe('millimetre')
  })
  it('a solid outside any representation without units is refused', () => {
    const w = new StepWriter()
    w.solid(base())
    refuse(w.text(), /not part of any shape representation.*no length unit/)
  })
})

describe('non-2.5D faces are refused by name', () => {
  const wall = (text: string) => single(base(), 'inch', { wallSurf: { loop: 0, seg: 1, text } })
  it('a cone (tapered wall)', () => refuse(wall(`CONICAL_SURFACE('',{P},1.,0.2)`), /face #\d+ is a cone.*surface #\d+/))
  it('a sphere', () => refuse(wall(`SPHERICAL_SURFACE('',{P},1.)`), /is a sphere/))
  it('a torus', () => refuse(wall(`TOROIDAL_SURFACE('',{P},1.,0.1)`), /torus/))
  it('a surface of revolution', () => refuse(wall(`SURFACE_OF_REVOLUTION('',#1,#2)`), /surface of revolution/))
  it('an offset surface', () => refuse(wall(`OFFSET_SURFACE('',#1,0.1,.F.)`), /offset surface/))
  it('a wall cylinder whose axis is tilted', () => {
    const w = new StepWriter()
    const ctx = w.context('inch')
    const ax = w.ax([4, 0, 0], [0.1, 0, 1])
    const solid = w.solid(base(), { wallSurf: { loop: 0, seg: 1, text: `CYLINDRICAL_SURFACE('',${ax},1.)`.replace('{P}', '') } })
    w.part('P', [solid], ctx)
    refuse(w.text(), /wall tilted 5\.7\d+ degrees from vertical/)
  })
  it('a sloped plane', () => {
    const w = new StepWriter()
    const ax = w.ax([0, 0, 0.5], [0, 0.1, 1], null)
    w.part('P', [w.solid(base(), { faceSurface: { face: 1, text: `PLANE('',${ax})` } })], w.context('inch'))
    refuse(w.text(), /face #\d+ is a sloped plane \(PLANE #\d+, 5\.71\d+ degrees from flat\)/)
  })
  it('a wall extruded along a tilted direction', () => {
    const w = new StepWriter()
    const v = w.e(`VECTOR('',${w.dir(0.2, 0, 1)},1.)`)
    const ln = w.e(`LINE('',${w.pt(4, 0, 0)},${w.e(`VECTOR('',${w.dir(0, 1, 0)},3.)`)})`)
    w.part('P', [w.solid(base(), { wallSurf: { loop: 0, seg: 1, text: `SURFACE_OF_LINEAR_EXTRUSION('',${ln},${v})` } })], w.context('inch'))
    refuse(w.text(), /wall tilted .* degrees from vertical/)
  })
  it('a wall whose vertices are not on its plane (inconsistent geometry)', () => {
    const w = new StepWriter()
    const ax = w.ax([4.01, 0, 0], [1, 0, 0], [0, 1, 0])
    w.part('P', [w.solid(base(), { wallSurf: { loop: 0, seg: 1, text: `PLANE('',${ax})` } })], w.context('inch'))
    refuse(w.text(), /face #\d+: a vertex lies 1\.00e-2 in off its surface #\d+/)
  })
  it('a hole wall whose cylinder radius disagrees with its edges', () => {
    const w = new StepWriter()
    const ax = w.ax([1, 1, 0])
    w.part('P', [w.solid(base(), { wallSurf: { loop: 1, seg: 0, text: `CYLINDRICAL_SURFACE('',${ax},0.3)` } })], w.context('inch'))
    refuse(w.text(), /off its surface/)
  })
  it('a vertical B-spline wall is accepted', () => {
    const w = new StepWriter()
    const net = `((${w.pt(4, 0, 0)},${w.pt(4, 0, 0.5)}),(${w.pt(4, 3, 0)},${w.pt(4, 3, 0.5)}))`
    w.part('P', [w.solid(base(), { wallSurf: { loop: 0, seg: 1, text: `B_SPLINE_SURFACE_WITH_KNOTS('',1,1,${net},.UNSPECIFIED.,.F.,.F.,.F.,(2),(2),(0.,1.),(0.,1.),.UNSPECIFIED.)` } })], w.context('inch'))
    ok(w.text())
  })
  it('a free-form B-spline wall that is not vertical is refused', () => {
    const w = new StepWriter()
    const net = `((${w.pt(4, 0, 0)},${w.pt(4.2, 0, 0.5)}),(${w.pt(4, 3, 0)},${w.pt(4, 3, 0.5)}))`
    w.part('P', [w.solid(base(), { wallSurf: { loop: 0, seg: 1, text: `B_SPLINE_SURFACE_WITH_KNOTS('',1,1,${net},.UNSPECIFIED.,.F.,.F.,.F.,(2),(2),(0.,1.),(0.,1.),.UNSPECIFIED.)` } })], w.context('inch'))
    refuse(w.text(), /free-form \(B-spline\) surface that is not a straight vertical wall/)
  })
  it('a flat face given as a B-spline surface is refused (cannot prove it flat)', () => {
    const w = new StepWriter()
    const net = `((${w.pt(0, 0, 0.5)},${w.pt(0, 3, 0.5)}),(${w.pt(4, 0, 0.5)},${w.pt(4, 3, 0.5)}))`
    w.part('P', [w.solid(base(), { faceSurface: { face: 1, text: `B_SPLINE_SURFACE_WITH_KNOTS('',1,1,${net},.UNSPECIFIED.,.F.,.F.,.F.,(2),(2),(0.,1.),(0.,1.),.UNSPECIFIED.)` } })], w.context('inch'))
    refuse(w.text(), /B_SPLINE_SURFACE_WITH_KNOTS #\d+\) is a wall tilted 90/)
  })
  it('an unsupported face entity type', () => {
    const t = single(base()).replace(/#(\d+)=ADVANCED_FACE\(/, '#$1=SUBFACE(')
    refuse(t, /SUBFACE/)
  })
  it('a face with a single-vertex loop', () => {
    const t = single(base()).replace(/EDGE_LOOP\('',\((#\d+)\)\)/, (_m, oe) => `VERTEX_LOOP('',${oe})`)
    refuse(t, /single-vertex loop|VERTEX_LOOP/)
  })
})

describe('open, inconsistent and malformed shells', () => {
  it('a missing face (open shell)', () => refuse(single(base(), 'inch', { dropFace: 2 }), /shell is open: edge #\d+.* belongs to only one face/))
  it('an OPEN_SHELL', () => {
    refuse(single(base()).replace('CLOSED_SHELL(', 'OPEN_SHELL('), /OPEN_SHELL/)
  })
  it('a face whose normal contradicts its loops (same_sense flipped)', () => {
    refuse(single(base(), 'inch', { flipFaceSense: 1 }), /winds the wrong way for the face's normal/)
  })
  it('a face bound reversed without reversing its edges (edges used twice the same way)', () => {
    refuse(single(base(), 'inch', { badBound: 1 }), /oriented inconsistently: edge #\d+/)
  })
  it('an edge shared by three faces', () => {
    // add a copy of the top face: every top edge is then used three times
    const t = single(base())
    const top = /#(\d+)=ADVANCED_FACE\('',\((#\d+(?:,#\d+)*)\),(#\d+),\.T\.\);/g
    const faces = [...t.matchAll(top)]
    const last = faces[faces.length - 1]
    const t2 = t.replace(/CLOSED_SHELL\('',\(([^)]*)\)\)/, (_m, l) => `CLOSED_SHELL('',(${l},#${last[1]}))`)
    refuse(t2, /shared by more than two faces|oriented inconsistently/)
  })
  it('a loop gap larger than 1e-5 in', () => {
    const outline: Loop2 = [{ ...L([0, 0], [4, 0.001]), endAt: [4, 0.001] }, L([4, 0], [4, 3]), L([4, 3], [0, 3]), L([0, 3], [0, 0])]
    refuse(single(plate({ outline, t: 0.5 })), /gap of 1\.00e-3 in/)
  })
  it('a gap below 1e-5 in is closed by snapping', () => {
    const outline: Loop2 = [{ ...L([0, 0], [4, 4e-6]), endAt: [4, 4e-6] }, L([4, 0], [4, 3]), L([4, 3], [0, 3]), L([0, 3], [0, 0])]
    const det = detectFeatures(ok(single(plate({ outline, t: 0.5 }))))
    const l = det.features.find((f) => f.kind === 'profile')!.loop
    l.forEach((s, i) => expect(s.b).toEqual(l[(i + 1) % l.length].a))
  })
  it('a zero-area loop', () => {
    refuse(single(plate({ outline: polygon([[0, 0], [4, 0], [2, 0]]), t: 0.5 })), /zero area/)
  })
  it('a self-crossing (bow-tie) outline', () => {
    refuse(single(plate({ outline: polygon([[0, 0], [4, 3], [4, 0], [0, 2]]), t: 0.5 })), /crosses or touches itself near/)
  })
  it('an outline that touches itself at a point', () => {
    refuse(single(plate({ outline: polygon([[0, 0], [4, 0], [4, 3], [2, 0], [0, 3]]), t: 0.5 })), /crosses or touches itself near \(2\.0000, 0\.0000\)/)
  })
  it('a hole outside the outline', () => {
    refuse(single(base({ holes: [circle(10, 10, 0.25)] })), /hole near .* lies outside the face's outline/)
  })
  it('a hole crossing the outline', () => {
    refuse(single(base({ holes: [circle(4, 1.5, 0.25)] })), /two boundary loops cross or touch/)
  })
  it('two holes touching', () => {
    refuse(single(base({ holes: [circle(1, 1, 0.25), circle(1.5, 1, 0.25)] })), /two boundary loops cross or touch near \(1\.2500, 1\.0000\)/)
  })
  it('a hole inside another hole', () => {
    refuse(single(base({ holes: [circle(1, 1, 0.5), circle(1, 1, 0.2)] })), /lies inside another hole/)
  })
  it('a FACE_OUTER_BOUND that is not the outermost loop', () => {
    const t = single(base())
    // mark a hole bound of the bottom face as outer, the outline as an inner bound
    const m = [...t.matchAll(/#(\d+)=ADVANCED_FACE\('',\((#\d+),(#\d+)\),(#\d+),\.F\.\);/g)].find((x) => t.includes(`${x[2]}=FACE_OUTER_BOUND`))!
    const t2 = t.replace(new RegExp(`${m[2]}=FACE_OUTER_BOUND`), `${m[2]}=FACE_BOUND`).replace(new RegExp(`${m[3]}=FACE_BOUND`), `${m[3]}=FACE_OUTER_BOUND`)
    refuse(t2, /marked as the outer bound is not the outermost loop/)
  })
  it('a solid whose shell reference points at the wrong kind of entity', () => {
    const t = single(base()).replace(/MANIFOLD_SOLID_BREP\('Part',(#\d+)\)/, "MANIFOLD_SOLID_BREP('Part',#1)")
    refuse(t, /#1 is a .* where a CLOSED_SHELL|not a CLOSED_SHELL/)
  })
})

describe('underside features and undercuts', () => {
  it('a pocket opening downwards is refused (the file is never flipped)', () => {
    const w = new StepWriter()
    w.xf = { r: [1, 0, 0, 0, -1, 0, 0, 0, -1] }
    w.part('P', [w.solid(base())], w.context('inch'))
    refuse(w.text(), /faces downwards 0\.2000 in above the bottom \(an underside pocket or undercut\)/)
  })
  it('an undercut (overhang above a pocket floor) is refused', () => {
    // a T-slot like solid: a down-facing face above the bottom, built as a raw two-level shape
    const spec: SolidSpec = {
      name: 'T',
      walls: [
        { loop: rect(0, 0, 4, 3), lo: 0, hi: 1 },
        { loop: polygon([[1, 1], [1, 2], [3, 2], [3, 1]]), lo: 0, hi: 0.5 }, // hole through the lower half
      ],
      faces: [
        { z: 0, up: false, bounds: [{ loop: 0, at: 'lo', outer: true }, { loop: 1, at: 'lo' }] },
        { z: 1, up: true, bounds: [{ loop: 0, at: 'hi', outer: true }] },
        { z: 0.5, up: false, bounds: [{ loop: 1, at: 'hi', outer: true }] }, // ceiling of the cavity
      ],
    }
    // the ceiling face uses the cavity's top edges forward (it is the "hi" side of that wall loop)
    refuse(single(spec), /underside pocket or undercut/)
  })
})

describe('forbidden kinds of geometry', () => {
  it('FACETED_BREP', () => refuse(addLines(single(base()), "#90000=FACETED_BREP('mesh',#1);"), /faceted \(polygon mesh\) solid \(FACETED_BREP #90000\)/))
  it('BREP_WITH_VOIDS', () => refuse(addLines(single(base()), "#90000=BREP_WITH_VOIDS('v',#1,(#2));"), /internal voids \(BREP_WITH_VOIDS #90000\)/))
  it('tessellated geometry', () => {
    refuse(addLines(single(base()), "#90000=TRIANGULATED_FACE('',#1,2,((0.,0.,1.)),$,(1,2,3),((1,2,3)));"), /tessellated \(mesh\) geometry \(TRIANGULATED_FACE #90000\)/)
    refuse(addLines(single(base()), "#90000=TESSELLATED_SOLID('',(#1),$);"), /tessellated/)
  })
  it('surface models', () => {
    refuse(addLines(single(base()), "#90000=SHELL_BASED_SURFACE_MODEL('',(#1));"), /surface model/)
  })
})

describe('the whole sheet', () => {
  const a = base({ name: 'A' })
  it('duplicate solids in the same place', () => refuse(multi([a, base({ name: 'B' })]), /A \(#\d+\) and B \(#\d+\) are duplicates in the same place/))
  it('overlapping solids', () => {
    const b = plate({ name: 'B', outline: rect(3, 2, 7, 5), t: 0.5 })
    refuse(multi([a, b]), /overlap or touch/)
  })
  it('solids that touch along an edge', () => {
    const b = plate({ name: 'B', outline: rect(4, 0, 8, 3), t: 0.5 })
    refuse(multi([a, b]), /overlap or touch/)
  })
  it('a solid lying entirely inside another', () => {
    const b = plate({ name: 'B', outline: rect(0.5, 2, 1.5, 2.8), t: 0.5 })
    refuse(multi([a, b]), /overlap or touch/)
  })
  it('a small part inside another part\'s cutout is fine (nesting)', () => {
    const big = plate({ name: 'Frame', outline: rect(0, 0, 10, 10), holes: [rect(2, 2, 8, 8)], t: 0.5 })
    const small = plate({ name: 'Inner', outline: rect(3, 3, 7, 7), t: 0.5 })
    const m = ok(multi([big, small]))
    expect(m.solids.map((s) => s.name)).toEqual(['Frame', 'Inner'])
  })
  it('parts 0.01 in apart are fine', () => {
    ok(multi([a, plate({ name: 'B', outline: rect(4.01, 0, 8, 3), t: 0.5 })]))
  })
  it('mixed thickness is refused with both thicknesses', () => {
    refuse(multi([a, plate({ name: 'B', outline: rect(5, 0, 8, 3), t: 0.75 })]), /different thicknesses \(A \(#\d+\) is 0\.5000 in, B \(#\d+\) is 0\.7500 in\)/)
  })
  it('errors reach Detection.errors; warnings stay warnings', () => {
    const m = parseStep(multi([a, plate({ name: 'B', outline: rect(5, 0, 8, 3), t: 0.75 })]))
    const det = detectFeatures(m)
    expect(det.errors).toEqual(m.errors)
    expect(det.errors!.length).toBeGreaterThan(0)
    const clean = detectFeatures(parseStep(single(a)))
    expect(clean.errors).toEqual([])
  })
  it('a hand-built model without errors still works with detectFeatures', () => {
    const m = parseStep(single(a))
    const { errors: _e, ...noErrors } = m
    void _e
    expect(detectFeatures(noErrors).errors).toEqual([])
  })
})
