// Fragile geometry (docs/REBUILD.md W5): each kind with known geometry, measured within 0.005 in.
import { describe, expect, it } from 'vitest'
import { circle, polygon, rect } from '../step/fixture'
import { checkMessage, partDet, run } from './helpers'

const near = (a: number, b: number, tol = 0.005) => expect(Math.abs(a - b), `${a} vs ${b}`).toBeLessThanOrEqual(tol)

describe('thin wall (opening or pocket next to the part edge)', () => {
  it('rect cutout 0.045 in from the edge: one wall warning, measured 0.045', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [rect(0.5, 0.5, 3.5, 2.955)], t: 0.25 })
    const r = run(det)
    expect(r.errors).toEqual([])
    expect(r.findings).toHaveLength(1)
    const f = r.findings[0]
    expect(f).toMatchObject({ kind: 'wall', severity: 'warning', limit: 0.06, part: 'Part' })
    near(f.value, 0.045, 0.0005)
    near(f.at.y, 2.9775, 0.002)
    expect(f.at.x).toBeGreaterThan(0.5)
    expect(f.at.x).toBeLessThan(3.5)
    expect(f.depth).toEqual([0, 0.25])
    expect(f.message).toMatch(/^Part: thin wall 0\.045 in thick at X \d\.\d{3} Y 2\.97\d, through the full thickness \(Z 0 to Z -0\.250\) - below the 0\.060 in warning limit\./)
    expect(f.message).toMatch(/To fix: move the opening or pocket away from the part edge/)
    checkMessage(f.message)
  })

  it('round hole 0.045 in from a straight edge (curve against line)', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [circle(2, 0.345, 0.3)], t: 0.25 })
    const r = run(det)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].kind).toBe('wall')
    near(r.findings[0].value, 0.045)
    near(r.findings[0].at.x, 2, 0.01)
    near(r.findings[0].at.y, 0.0225, 0.003)
  })

  it('pocket 0.02 in from the edge: wall at the top surface level only, blocks', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(0.5, 0.5, 3.5, 2.98), depth: 0.2 }], t: 0.5 })
    const r = run(det)
    expect(r.findings).toHaveLength(1)
    const f = r.findings[0]
    expect(f).toMatchObject({ kind: 'wall', severity: 'error', limit: 0.03 })
    near(f.value, 0.02, 0.0005)
    expect(f.depth![0]).toBeCloseTo(0, 6)
    expect(f.depth![1]).toBeCloseTo(0.2, 6)
    expect(f.message).toMatch(/between Z 0 and Z -0\.200 \(top surface level, beside the pockets\) - below the 0\.030 in block limit/)
    expect(r.errors).toEqual([f.message])
  })
})

describe('web between openings', () => {
  it('two Ø0.5 holes 0.04 apart: web warning 0.040', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [circle(1, 1.5, 0.25), circle(1.54, 1.5, 0.25)], t: 0.25 })
    const r = run(det)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ kind: 'web', severity: 'warning' })
    near(r.findings[0].value, 0.04)
    near(r.findings[0].at.x, 1.27, 0.003)
    near(r.findings[0].at.y, 1.5, 0.01)
    expect(r.findings[0].message).toMatch(/thin web between openings 0\.04\d in thick/)
  })
  it('two square cutouts 0.02 apart: web blocks', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), holes: [rect(0.5, 0.5, 1.99, 2.5), rect(2.01, 0.5, 3.5, 2.5)], t: 0.25 })
    const r = run(det)
    expect(r.findings.map((f) => [f.kind, f.severity])).toEqual([['web', 'error']])
    near(r.findings[0].value, 0.02, 0.0005)
    near(r.findings[0].at.x, 2, 0.001)
  })
})

describe('rib between pockets', () => {
  it('two pockets 0.05 apart: rib warning at the top surface level', () => {
    const det = partDet({
      outline: rect(0, 0, 4, 3), t: 0.5,
      pockets: [{ loop: rect(0.5, 0.5, 1.975, 2.5), depth: 0.25 }, { loop: rect(2.025, 0.5, 3.5, 2.5), depth: 0.25 }],
    })
    const r = run(det)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ kind: 'rib', severity: 'warning' })
    near(r.findings[0].value, 0.05, 0.0005)
    expect(r.findings[0].depth![0]).toBeCloseTo(0, 6)
    expect(r.findings[0].depth![1]).toBeCloseTo(0.25, 6)
  })
  it('thin island left standing in a pocket is a rib', () => {
    const det = partDet({
      outline: rect(0, 0, 4, 3), t: 0.5,
      pockets: [{ loop: rect(0.5, 0.5, 3.5, 2.5), depth: 0.25, islands: [rect(1, 1.48, 3, 1.52)] }],
    })
    const r = run(det)
    expect(r.findings.map((f) => f.kind)).toEqual(['rib'])
    near(r.findings[0].value, 0.04, 0.0005)
  })
})

describe('tab (narrow strip of the outline)', () => {
  const tab = (w: number) => polygon([[0, 0], [3, 0], [3, 1], [1.5 + w / 2, 1], [1.5 + w / 2, 1.5], [1.5 - w / 2, 1.5], [1.5 - w / 2, 1], [0, 1]])
  it('0.04 wide tab: warning', () => {
    const r = run(partDet({ outline: tab(0.04), t: 0.25 }))
    expect(r.findings.map((f) => [f.kind, f.severity])).toEqual([['tab', 'warning']])
    near(r.findings[0].value, 0.04, 0.0005)
    near(r.findings[0].at.x, 1.5, 0.001)
    expect(r.findings[0].at.y).toBeGreaterThan(1)
  })
  it('0.02 wide tab: block', () => {
    const r = run(partDet({ outline: tab(0.02), t: 0.25 }))
    expect(r.findings.map((f) => [f.kind, f.severity])).toEqual([['tab', 'error']])
    near(r.findings[0].value, 0.02, 0.0005)
  })
  it('a 20 degree point is thin (policy: corners sharper than 30 degrees), a 45 degree point is not', () => {
    const spike = (deg: number) => {
      const hw = 0.5 * Math.tan((deg / 2) * Math.PI / 180)
      return polygon([[0, 0], [3, 0], [3, 1], [1.5 + hw, 1], [1.5, 1.5], [1.5 - hw, 1], [0, 1]])
    }
    const r20 = run(partDet({ outline: spike(20), t: 0.25 }))
    expect(r20.findings).toHaveLength(1)
    expect(r20.findings[0]).toMatchObject({ kind: 'tab', severity: 'error', value: 0 })
    near(r20.findings[0].pointDeg!, 20, 1)
    near(r20.findings[0].at.x, 1.5, 0.01)
    expect(r20.findings[0].message).toMatch(/sharp 20 degree point/)
    expect(run(partDet({ outline: spike(45), t: 0.25 })).findings).toEqual([])
    expect(run(partDet({ outline: spike(35), t: 0.25 })).findings).toEqual([])
  })
})

describe('floor skin', () => {
  it('floor 0.04 above the sheet bottom: warning; 0.02: block; measured exactly', () => {
    const w = run(partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(1, 1, 3, 2), depth: 0.46 }], t: 0.5 }))
    expect(w.findings.map((f) => [f.kind, f.severity])).toEqual([['floor', 'warning']])
    near(w.findings[0].value, 0.04, 1e-6)
    expect(w.findings[0].message).toMatch(/^Part: floor skin under "Pocket 0\.4600" deep" is 0\.040 in thick \(the floor at Z -0\.460 is 0\.040 in above the sheet bottom\) at X 2\.000 Y 1\.500 - below the 0\.060 in warning limit/)
    const b = run(partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(1, 1, 3, 2), depth: 0.48 }], t: 0.5 }))
    expect(b.findings.map((f) => [f.kind, f.severity])).toEqual([['floor', 'error']])
    near(b.findings[0].value, 0.02, 1e-6)
    expect(b.errors).toHaveLength(1)
  })
  it('the location of a ring-shaped pocket is on the floor, not in its island', () => {
    const r = run(partDet({
      outline: rect(0, 0, 4, 4), t: 0.5,
      pockets: [{ loop: circle(2, 2, 1.5), depth: 0.47, islands: [circle(2, 2, 1)] }],
    }))
    expect(r.findings.map((f) => f.kind)).toEqual(['floor'])
    const d = Math.hypot(r.findings[0].at.x - 2, r.findings[0].at.y - 2)
    expect(d).toBeGreaterThan(1)
    expect(d).toBeLessThan(1.5)
  })
  it('a disabled pocket has no floor skin', () => {
    const det = partDet({ outline: rect(0, 0, 4, 3), pockets: [{ loop: rect(1, 1, 3, 2), depth: 0.48 }], t: 0.5 })
    const en = new Set(det.features.filter((f) => f.kind !== 'pocket').map((f) => f.id))
    expect(run(det, {}, en).findings).toEqual([])
  })
})

describe('small part', () => {
  it('0.8 x 3 part: warning only, names the size', () => {
    const r = run(partDet({ outline: rect(0, 0, 3, 0.8), t: 0.25 }))
    expect(r.errors).toEqual([])
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0]).toMatchObject({ kind: 'small', severity: 'warning', limit: 1 })
    near(r.findings[0].value, 0.8, 1e-9)
    expect(r.findings[0].message).toMatch(/^Part is only 3\.000 x 0\.800 in \(below the 1 in small-part limit in Y\), centred at X 1\.500 Y 0\.400\./)
  })
  it('a round part of exactly 1 in is not small (exact bounding box of arcs); 0.99 in is', () => {
    expect(run(partDet({ outline: circle(0, 0, 0.5), t: 0.25 })).findings).toEqual([])
    const r = run(partDet({ outline: circle(0, 0, 0.495), t: 0.25 }))
    expect(r.findings.map((f) => f.kind)).toEqual(['small'])
    near(r.findings[0].value, 0.99, 1e-6)
  })
})

describe('reporting', () => {
  it('a thin place through every level is reported once, with the full depth band', () => {
    // wall between a through hole and the edge, in a part with two pocket floors (three levels)
    const det = partDet({
      outline: rect(0, 0, 4, 3), t: 0.5, holes: [circle(2, 0.345, 0.3)],
      pockets: [{ loop: rect(0.5, 1.5, 1.5, 2.5), depth: 0.1 }, { loop: rect(2.5, 1.5, 3.5, 2.5), depth: 0.3 }],
    })
    const r = run(det)
    expect(r.findings).toHaveLength(1)
    expect(r.findings[0].depth).toEqual([0, 0.5])
    expect(r.findings[0].message).toMatch(/through the full thickness \(Z 0 to Z -0\.500\)/)
  })
  it('at most 6 warnings per part; blocks are always listed', () => {
    // 9 webs of 0.04 (warnings) and 8 webs of 0.02 (blocks) in two rows of slots
    const holes = [
      ...Array.from({ length: 10 }, (_, i) => rect(0.5 + i * 0.34, 0.5, 0.8 + i * 0.34, 1.5)),
      ...Array.from({ length: 9 }, (_, i) => rect(0.5 + i * 0.32, 2, 0.8 + i * 0.32, 3)),
    ]
    const r = run(partDet({ outline: rect(0, 0, 4, 3.5), holes, t: 0.25 }))
    expect(r.errors).toHaveLength(8)
    expect(r.warnings).toHaveLength(7)
    expect(r.warnings[6]).toMatch(/^Part: 3 more fragile places below the warning limits are not listed \(only the 6 worst are shown\)\.$/)
    r.errors.forEach(checkMessage)
  })
})
