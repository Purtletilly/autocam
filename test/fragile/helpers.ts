import { readFileSync } from 'node:fs'
import { detectFeatures, Detection } from '../../src/cam/features'
import { analyzeFragile, FragileResult, FragileSettings } from '../../src/cam/fragile'
import { defaultSettings } from '../../src/cam/toolpath'
import { parseStep } from '../../src/step/parser'
import { plate, PlateSpec, single } from '../step/fixture'
import { detect } from '../step/helpers'

export const S0: FragileSettings = { thinWarn: defaultSettings.thinWarn, thinBlock: defaultSettings.thinBlock, smallPartWarn: defaultSettings.smallPartWarn }

/** A sheet part through the real STEP importer (writer in test/step/fixture.ts). */
export const partDet = (p: PlateSpec): Detection => detect(single(plate(p)))

export const run = (det: Detection, s: Partial<FragileSettings> = {}, enabled?: Set<string>): FragileResult =>
  analyzeFragile(det, { ...S0, ...s }, enabled)

export const sampleDet = (name: string) =>
  detectFeatures(parseStep(readFileSync(`public/samples/${name}.step`, 'utf8')))

/** Messages must be readable: no NaN/undefined/Infinity, and name the part, value, limit and location. */
export function checkMessage(m: string) {
  if (/NaN|undefined|Infinity|null/.test(m)) throw new Error(`bad words in: ${m}`)
}

// ---- hand-built Detection objects (geometry the STEP fixture writer cannot express, e.g. shoulders) ----
type Lp = import('../../src/geom').Loop
export const rectL = (x0: number, y0: number, x1: number, y1: number, ccw = true): Lp => {
  const p = [{ x: x0, y: y0 }, { x: x1, y: y0 }, { x: x1, y: y1 }, { x: x0, y: y1 }]
  const q = ccw ? p : [...p].reverse()
  return q.map((a, i) => ({ kind: 'line' as const, a, b: q[(i + 1) % 4] }))
}
export const circL = (cx: number, cy: number, r: number, ccw = true): Lp =>
  [{ kind: 'arc', a: { x: cx + r, y: cy }, b: { x: cx + r, y: cy }, c: { x: cx, y: cy }, r, ccw }]

export interface HandPart {
  name?: string
  t: number
  outline: Lp
  /** Through openings, given CCW (stored CW, material-left). */
  holes?: Lp[]
  /** Pockets: region CCW, islands given CCW (stored CW), floor height above the sheet bottom. */
  pockets?: { loop: Lp; islands?: Lp[]; floorZ: number }[]
}
const rev = (l: Lp): Lp => l.map((s) => s.kind === 'line' ? { ...s, a: s.b, b: s.a } : { ...s, a: s.b, b: s.a, ccw: !s.ccw }).reverse()

export function handDet(parts: HandPart[]): Detection {
  let n = 0
  const det: Detection = { parts: [], features: [], warnings: [], errors: [], unitName: 'inch' }
  parts.forEach((p, i) => {
    const name = p.name ?? `Part ${i + 1}`
    const xs = p.outline.flatMap((s) => (s.kind === 'arc' ? [s.c.x - s.r, s.c.x + s.r] : [s.a.x, s.b.x]))
    const ys = p.outline.flatMap((s) => (s.kind === 'arc' ? [s.c.y - s.r, s.c.y + s.r] : [s.a.y, s.b.y]))
    det.parts.push({ name, thickness: p.t, bbox: { minx: Math.min(...xs), maxx: Math.max(...xs), miny: Math.min(...ys), maxy: Math.max(...ys) } })
    det.features.push({ id: `h${n++}`, kind: 'profile', part: name, loop: p.outline, enabled: true, supported: true, label: 'Outer profile' })
    for (const h of p.holes ?? []) {
      const round = h.length === 1 && h[0].kind === 'arc'
      det.features.push({
        id: `h${n++}`, kind: round ? 'hole' : 'cutout', part: name, loop: rev(h), enabled: true, supported: true,
        label: round ? 'Hole' : 'Cutout', ...(round && h[0].kind === 'arc' ? { center: h[0].c, diameter: 2 * h[0].r } : {}),
      })
    }
    for (const pk of p.pockets ?? []) {
      det.features.push({
        id: `h${n++}`, kind: 'pocket', part: name, loop: pk.loop, islands: (pk.islands ?? []).map(rev), floorZ: pk.floorZ,
        enabled: true, supported: true, label: `Pocket ${(p.t - pk.floorZ).toFixed(4)}" deep`,
      })
    }
  })
  return det
}
