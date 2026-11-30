import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../src/step/parser'
import { detectFeatures } from '../src/cam/features'
import { generate, defaultSettings } from '../src/cam/toolpath'
import { materials, paramsFor, tools } from '../src/cam/library'
import { pocketRings } from '../src/cam/pocket'
import { Loop, pointInPoly, sampleLoop, v, V } from '../src/geom'
import { postOpenSBP } from '../src/post/opensbp'
import { splitArc } from '../src/post/common'

const det = detectFeatures(parseStep(readFileSync('public/samples/nested-sheet.step', 'utf8')))
const polys = det.features.filter((f) => f.kind === 'profile').map((f) => {
  const pts = sampleLoop(f.loop, 0.003)
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y)
  return { part: f.part, pts, minx: Math.min(...xs), maxx: Math.max(...xs), miny: Math.min(...ys), maxy: Math.max(...ys) }
})
function distToPoly(p: V, poly: V[]): number {
  let best = Infinity
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length]
    const dx = b.x - a.x, dy = b.y - a.y
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy || 1)))
    best = Math.min(best, Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy)))
  }
  return pointInPoly(p, poly) ? 0 : best
}
/** All points the tool centre passes through on cutting moves (densified). */
function pathPoints(cmds: { t: string; x?: number; y?: number }[]): V[] {
  const out: V[] = []
  let pos = v(0, 0)
  for (const c of cmds) {
    if (c.t === 'rapidXY') pos = v(c.x!, c.y!)
    else if (c.t === 'cut') {
      const n = Math.max(1, Math.ceil(Math.hypot(c.x! - pos.x, c.y! - pos.y) / 0.01))
      for (let k = 1; k <= n; k++) out.push(v(pos.x + ((c.x! - pos.x) * k) / n, pos.y + ((c.y! - pos.y) * k) / n))
      pos = v(c.x!, c.y!)
    }
  }
  return out
}

const all = (tool: number, mat: number) =>
  generate(det, tools[tool].diameter, paramsFor(tools[tool], materials[mat]), defaultSettings, new Set(det.features.map((f) => f.id)))

describe('nested sheet (20 parts)', () => {
  it('detects every part and its features', () => {
    expect(det.warnings).toEqual([])
    expect(det.parts).toHaveLength(20)
    const count = (kind: string, re?: RegExp) => det.features.filter((f) => f.kind === kind && (!re || re.test(f.label))).length
    expect(count('profile')).toBe(20)
    expect(count('hole')).toBe(20)                 // 3" bores
    expect(count('pocket', /Ø4\.0000/)).toBe(20)   // round pocket
    expect(count('pocket', /^Pocket/)).toBe(20)    // perimeter shoulder
    expect(count('pocket', /Ø0\.2500/)).toBe(80)   // 4 screw dimples each
    const b = det.parts.reduce((m, p) => ({ x: Math.max(m.x, p.bbox.maxx), y: Math.max(m.y, p.bbox.maxy) }), { x: 0, y: 0 })
    expect(b.x).toBeCloseTo(26.75, 2)
    expect(b.y).toBeCloseTo(21.4, 2)
  })

  it('1/8" bit: no warnings; order is screw holes -> pockets -> other inside cuts; outlines refused (0.1" gaps)', () => {
    const prog = all(0, 0)
    expect(prog.warnings).toEqual([])
    expect(prog.errors[0]).toMatch(/^The whole file is blocked: 20 cuts would touch a neighbouring part/)
    const rank = (n: string) => /^Blind hole Ø0\.2500/.test(n) ? 0 : /^(Round pocket|Pocket)/.test(n) ? 1 : /^Hole Ø3/.test(n) ? 2 : /^Outer profile/.test(n) ? 3 : 9
    const ranks = prog.ops.map((o) => rank(o.name))
    expect(ranks).not.toContain(9)
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b))              // never goes backwards
    expect(ranks.filter((r) => r === 0)).toHaveLength(80)               // 4 screw holes x 20 parts
    expect(ranks.filter((r) => r === 1)).toHaveLength(40)               // counterbore + shoulder x 20
    expect(ranks.filter((r) => r === 2)).toHaveLength(20)               // 3" bores
    expect(ranks.filter((r) => r === 3)).toHaveLength(0)                // outlines refused: a neighbour is 0.1" away
  })

  it('every pocket path keeps the tool clear of all OTHER parts', () => {
    for (const ti of [0, 2]) {
      const r = tools[ti].diameter / 2
      const prog = all(ti, 0)
      let checked = 0
      for (const op of prog.ops.filter((o) => o.kind === 'pocket')) {
        const owner = det.features.find((f) => f.id === op.featureId)!.part
        const others = polys.filter((q) => q.part !== owner)
        for (const p of pathPoints(op.cmds)) {
          for (const q of others) {
            if (p.x < q.minx - r - 0.2 || p.x > q.maxx + r + 0.2 || p.y < q.miny - r - 0.2 || p.y > q.maxy + r + 0.2) continue
            expect(distToPoly(p, q.pts)).toBeGreaterThanOrEqual(r - 0.003)
          }
        }
        checked++
      }
      expect(checked).toBeGreaterThan(0)
    }
  })

  it('1/8" bit covers the whole perimeter shoulder (no uncut ledge)', () => {
    const prog = all(0, 0)
    const r = 0.0625
    for (const name of ['Part 2', 'Part 1', 'Part 13']) {
      const f = det.features.find((x) => x.kind === 'pocket' && x.part === name && /^Pocket/.test(x.label))!
      const op = prog.ops.find((o) => o.featureId === f.id)!
      const path = pathPoints(op.cmds)
      const outer = sampleLoop(f.loop, 0.002), hole = sampleLoop(f.islands![0], 0.002)
      const b = det.parts.find((x) => x.name === name)!.bbox
      let worst = 0, n = 0
      for (let x = b.minx; x <= b.maxx; x += 0.03) for (let y = b.miny; y <= b.maxy; y += 0.03) {
        const pt = v(x, y)
        if (!pointInPoly(pt, outer) || pointInPoly(pt, hole)) continue
        worst = Math.max(worst, Math.min(...path.map((q) => Math.hypot(q.x - x, q.y - y))))
        n++
      }
      expect(n).toBeGreaterThan(300)
      expect(worst).toBeLessThanOrEqual(r + 0.008) // slivers under ~0.006" are deliberately not chased
    }
  })

  it('1/8" ledge: one main lap plus short corner runs, not an extra 21" lap', () => {
    const prog = all(0, 0)
    for (const op of prog.ops.filter((o) => /^Pocket/.test(o.name))) {
      let pos = v(0, 0), total = 0
      for (const c of op.cmds) {
        if (c.t === 'rapidXY') pos = v(c.x, c.y)
        else if (c.t === 'cut') { total += Math.hypot(c.x - pos.x, c.y - pos.y); pos = v(c.x, c.y) }
      }
      const perPass = total / op.passes
      expect(perPass).toBeGreaterThan(19.5)  // the main lap along the ledge
      expect(perPass).toBeLessThan(24)       // the old behaviour was ~41"
    }
  })

  it('1/4" bit: dimples plunged; ledge refused on every part (a neighbour is always 0.1" away)', () => {
    const prog = all(2, 0)
    expect(prog.warnings.some((w) => /same size/.test(w))).toBe(false)   // no warning for a hole the size of the bit
    const dimples = prog.ops.filter((o) => /^Blind hole Ø0\.2500/.test(o.name))
    expect(dimples).toHaveLength(80)
    for (const d of dimples) expect(d.cmds.some((c) => c.t === 'arc' || c.t === 'cut')).toBe(false) // plunged
    const ledgeWarnings = prog.errors.filter((w) => /Pocket 0\.1250" deep \(Part \d+\): (Pocket is narrower|Tool cannot reach)/.test(w))
    const total = ledgeWarnings.reduce((t, w) => t + (/^(\d+)×/.exec(w)?.[1] ? +/^(\d+)×/.exec(w)![1] : 1), 0)
    expect(total).toBe(20)
    expect(prog.ops.filter((o) => /^Pocket/.test(o.name))).toHaveLength(0)
  })

  it('whole nested program builds quickly', { timeout: 30000 }, () => {
    const t = performance.now()
    all(0, 1)
    all(1, 1)
    expect(performance.now() - t).toBeLessThan(8000)
  })
})

describe('screw hole size limit', () => {
  const orderWith = (screwMaxDia: number) => {
    const pr = generate(det, 0.125, paramsFor(tools[0], materials[0]), { ...defaultSettings, screwMaxDia }, new Set(det.features.map((f) => f.id)))
    return pr.ops.map((o) => o.name)
  }
  it('at 0.5" (default) the 1/4" dimples are screw holes and the 3" bore is not', () => {
    const names = orderWith(0.5)
    expect(names[0]).toMatch(/^Blind hole/)
    expect(names.slice(0, 80).every((n) => /^Blind hole/.test(n))).toBe(true)
  })
  it('below 0.25" nothing counts as a screw hole, so pockets and dimples interleave by proximity', () => {
    const names = orderWith(0.2)
    const first80 = names.slice(0, 80)
    expect(first80.every((n) => /^Blind hole/.test(n))).toBe(false)
  })
  it('above 3" the bore counts as a screw hole too and moves ahead of the pockets', () => {
    const names = orderWith(3.1)
    expect(names.slice(0, 100).every((n) => /^(Blind hole|Hole Ø3)/.test(n))).toBe(true)
  })
})

describe('round holes are contour cuts, never pocket clearing', () => {
  const prog = all(0, 0)
  const blind = prog.ops.filter((o) => /^Blind hole/.test(o.name))
  it('every 1/4" x 1/8" dimple is one circle per depth pass at radius (R - tool radius)', () => {
    expect(det.features.filter((f) => /^Blind hole Ø0\.2500/.test(f.label))).toHaveLength(80)
    expect(blind).toHaveLength(80)
    for (const op of blind) {
      const arcs = op.cmds.filter((c) => c.t === 'arc') as { i: number; j: number; x: number; y: number }[]
      expect(arcs).toHaveLength(op.passes)                              // one lap per pass
      expect(op.cmds.filter((c) => c.t === 'cut')).toHaveLength(0)      // no ring clearing
      for (const a of arcs) expect(Math.hypot(a.i, a.j)).toBeCloseTo(0.0625, 6) // 0.125 - 0.0625
    }
  })
  it('the 4" counterbore (it has an island) is still cleared as a pocket', () => {
    const cb = prog.ops.filter((o) => /^Round pocket Ø4/.test(o.name))
    expect(cb).toHaveLength(20)
    for (const op of cb) expect(op.cmds.some((c) => c.t === 'cut')).toBe(true)
  })
  it('climb direction: holes run counter-clockwise (G3 equivalent), conventional reverses them', () => {
    const arcOf = (settings: typeof defaultSettings) => {
      const pr = generate(det, 0.125, paramsFor(tools[0], materials[0]), settings, new Set(det.features.map((f) => f.id)))
      return (pr.ops.find((o) => /^Blind hole/.test(o.name))!.cmds.find((c) => c.t === 'arc') as { cw: boolean }).cw
    }
    expect(arcOf(defaultSettings)).toBe(false)
    expect(arcOf({ ...defaultSettings, direction: 'conventional' })).toBe(true)
  })
})

describe('ShopBot post matches the supplied .cps', () => {
  const prog = all(0, 0)
  const sbp = postOpenSBP(prog, { part: 'nested', tool: '1/8"', material: 'Polycarbonate', toolNumber: 1 })
  const lines = sbp.split('\n')

  it('header, tool call, spindle, footer', () => {
    const at = (s: string) => lines.indexOf(s)
    expect(at('SA')).toBeGreaterThan(-1)
    expect(at('CN, 90')).toBe(at('SA') + 1)
    expect(at('IF %(25)=1 THEN GOTO UNIT_ERROR')).toBe(at('CN, 90') + 1)
    expect(sbp).toContain('&PWMaterial = 0.2500')
    expect(sbp).toContain('&PWZorigin = Part Surface')
    const c7 = at('C7')
    expect(lines.slice(c7, c7 + 4)).toEqual(['C7', '&Tool = 1', 'C9', '&ToolName = "1/8 in 2-flute upcut"'])
    expect(lines.slice(c7 + 4, c7 + 7)).toEqual(['TR, 12000', 'C6', 'PAUSE 2.00'])
    expect(lines.slice(-8)).toEqual(['C7', 'END', '', '', 'UNIT_ERROR:', 'CN, 91', 'END', ''])
  })

  it('moves use the post syntax; speeds are inches per second', () => {
    expect(sbp).toMatch(/^JZ, 0\.2500$/m)
    expect(sbp).toMatch(/^J2, \d+\.\d{4}, \d+\.\d{4}$/m)
    expect(sbp).toMatch(/^MS, 0\.5000, 0\.1250$/m)
    expect(sbp).toMatch(/^J3, \d+\.\d{4}, \d+\.\d{4}, -?\d+\.\d{4}$/m)
    expect(sbp).toMatch(/^M3, \d+\.\d{4}, \d+\.\d{4}, -0\.\d{4}$/m)
    expect(sbp).toMatch(/^CG, , -?\d+\.\d{4}, -?\d+\.\d{4}, -?\d+\.\d{4}, -?\d+\.\d{4}, , -?1$/m)
  })

  it('no arc exceeds 180 degrees and each CG closes on its own radius', () => {
    let x = 0, y = 0
    let n = 0
    for (const l of lines) {
      let m = /^(?:J2|J3|M3), (-?[\d.]+), (-?[\d.]+)/.exec(l)
      if (m) { x = +m[1]; y = +m[2]; continue }
      m = /^CG, , (-?[\d.]+), (-?[\d.]+), (-?[\d.]+), (-?[\d.]+), , (-?1)$/.exec(l)
      if (!m) continue
      const [ex, ey, i, j] = [+m[1], +m[2], +m[3], +m[4]]
      const r0 = Math.hypot(i, j), r1 = Math.hypot(x + i - ex, y + j - ey)
      expect(Math.abs(r0 - r1)).toBeLessThan(2e-3)
      const a0 = Math.atan2(-j, -i), a1 = Math.atan2(ey - (y + j), ex - (x + i))
      const cw = +m[5] === 1
      let sw = cw ? a0 - a1 : a1 - a0
      sw = ((sw % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
      expect(sw).toBeLessThan(Math.PI)
      x = ex; y = ey; n++
    }
    expect(n).toBeGreaterThan(100)
  })

  it('output is plain ASCII with a clean quoted tool name', () => {
    expect(/^[\x09\x0A\x20-\x7E]*$/.test(sbp)).toBe(true)
    expect(lines.filter((l) => l.startsWith('&ToolName'))).toEqual(['&ToolName = "1/8 in 2-flute upcut"'])
  })

  it('splitArc turns a full circle into 3 pieces that close exactly', () => {
    const pieces = splitArc({ x: 1, y: 0 }, { t: 'arc', x: 1, y: 0, i: -1, j: 0, cw: false }, Math.PI * 0.95)
    expect(pieces).toHaveLength(3)
    expect(pieces[2].x).toBe(1)
    expect(pieces[2].y).toBe(0)
  })
})

describe('shoulders on a nested sheet', () => {
  const rect = (x0: number, y0: number, x1: number, y1: number): Loop => {
    const p: V[] = [v(x0, y0), v(x1, y0), v(x1, y1), v(x0, y1)]
    return p.map((a, i) => ({ kind: 'line' as const, a, b: p[(i + 1) % 4] }))
  }
  it('never runs into a neighbouring part', () => {
    // Part A is 0..4, neighbour B starts 0.1" to its right. Shoulder is the right-hand 0.3" of A.
    const A = rect(0, 0, 4, 4), B = rect(4.1, 0, 8, 4)
    const strip = rect(3.7, 0, 4, 4)
    const r = 0.0625
    const res = pocketRings(strip, [], [A, B], r, 0.125)
    expect(res.error).toBeUndefined()
    const distToB = (p: V) => Math.hypot(Math.max(4.1 - p.x, 0, p.x - 8), Math.max(0 - p.y, 0, p.y - 4))
    for (const ring of res.pieces) for (const p of ring.pts) expect(distToB(p)).toBeGreaterThanOrEqual(r - 0.002)
  })
})

describe('work area check (blocking error; the tool-centre extents plus the tool radius)', () => {
  // Without the outlines (refused on this sheet) the shoulder laps still run r past every part edge.
  const run = (workX: number, workY: number, d = det) =>
    generate(d, 0.125, paramsFor(tools[0], materials[0]), { ...defaultSettings, workX, workY }, new Set(d.features.map((f) => f.id)))
  const area = (p: ReturnType<typeof run>) => p.errors.filter((e) => /work area/.test(e))
  it('is silent when unset or when the cut file fits', () => {
    expect(area(run(0, 0))).toEqual([])
    expect(area(run(48, 48))).toEqual([])
  })
  it('blocks when the nested sheet (26.65 x 21.3 + tool) does not fit', () => {
    const w = area(run(17, 17))
    expect(w.some((x) => /26\.\d+" wide.*work area is 17" in X/.test(x))).toBe(true)
    expect(w.some((x) => /21\.\d+" deep.*work area is 17" in Y/.test(x))).toBe(true)
    expect(area(run(0, 17)).some((x) => /in X/.test(x))).toBe(false)
    expect(w.some((x) => /Rotating/.test(x))).toBe(false) // 17 x 17 does not fit either way
  })
  it('suggests rotating only when that would fit', () => {
    const w = area(run(21.5, 27)) // sheet is 26.78 x 21.43 with the tool: fits only turned 90 degrees
    expect(w.some((x) => /wide.*Rotating 90 degrees would fit/.test(x))).toBe(true)
  })
})
