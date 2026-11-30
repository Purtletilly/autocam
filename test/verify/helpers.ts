// Pipeline helpers for the verifier tests: STEP -> generator -> post -> verifyPosted.
import { readFileSync } from 'node:fs'
import { detectFeatures, placeDetection, Corner } from '../../src/cam/features'
import { materials, paramsFor, tools } from '../../src/cam/library'
import { defaultSettings, generate, Settings } from '../../src/cam/toolpath'
import { postOpenSBP } from '../../src/post/opensbp'
import { parseStep, StepModel, PlanarFace } from '../../src/step/parser'
import type { Loop, Seg } from '../../src/geom'
import { verifyPosted, VerifyOptions, VerifyResult } from '../../src/verify'

export const sample = (name: string) => parseStep(readFileSync(`public/samples/${name}.step`, 'utf8'))

export interface RunOpts {
  tool?: string
  material?: string
  direction?: Settings['direction']
  turns?: number
  corner?: Corner
  settings?: Partial<Settings>
  /** Feature ids to switch off (by detection order). */
  disable?: (f: { kind: string; label: string }) => boolean
}

export interface Run {
  text: string
  model: StepModel
  opts: VerifyOptions
  prog: ReturnType<typeof generate>
  verify(text?: string, extra?: Partial<VerifyOptions>): VerifyResult
}

export function pipeline(model: StepModel, o: RunOpts = {}): Run {
  const tool = tools.find((t) => t.id === (o.tool ?? '0.125'))!
  const mat = materials.find((m) => m.id === (o.material ?? 'polycarbonate'))!
  const settings: Settings = { ...defaultSettings, direction: o.direction ?? 'climb', ...o.settings }
  const raw = detectFeatures(model)
  const turns = o.turns ?? 0, corner = o.corner ?? 'bl'
  const det = placeDetection(raw, turns, corner).det
  const enabled = new Set(det.features.filter((f) => f.enabled && !(o.disable?.(f) ?? false)).map((f) => f.id))
  const params = paramsFor(tool, mat)
  const prog = generate(det, tool.diameter, params, settings, enabled)
  const text = postOpenSBP(prog, { part: 'test', tool: tool.name, material: mat.name, toolNumber: tool.toolNumber })
  const disabledRaw = raw.features.filter((f) => !enabled.has(f.id))
  const opts: VerifyOptions = {
    turns, corner, toolDiameter: tool.diameter, thickness: prog.thickness, overcut: settings.overcut,
    climb: settings.direction === 'climb', feeds: { xy: params.feedXY, plunge: params.feedPlunge },
    clearHeight: settings.clearHeight, toolNumber: tool.toolNumber,
    workArea: settings.workX || settings.workY ? { x: settings.workX, y: settings.workY } : undefined,
    excluded: {
      loops: disabledRaw.filter((f) => f.kind !== 'profile').map((f) => f.loop),
      outlines: disabledRaw.filter((f) => f.kind === 'profile').map((f) => f.part),
    },
  }
  return {
    text, model, opts, prog,
    verify: (t = text, extra = {}) => verifyPosted(t, model, { ...opts, ...extra }),
  }
}

export const codes = (r: VerifyResult) => [...new Set(r.errors.map((e) => e.code))].sort()
export const summary = (r: VerifyResult) => r.errors.map((e) => `${e.code} ${e.message}`).join('\n')

// ---- hand-built STEP models (inches) ----
const P = (x: number, y: number) => ({ x, y })
export const line = (a: [number, number], b: [number, number]): Seg => ({ kind: 'line', a: P(...a), b: P(...b) })
export function rect(x0: number, y0: number, x1: number, y1: number, ccw = true): Loop {
  const l: Loop = [line([x0, y0], [x1, y0]), line([x1, y0], [x1, y1]), line([x1, y1], [x0, y1]), line([x0, y1], [x0, y0])]
  return ccw ? l : l.map((s) => ({ kind: 'line' as const, a: (s as { b: { x: number; y: number } }).b, b: s.a })).reverse()
}
export function circle(cx: number, cy: number, r: number, ccw = true): Loop {
  return [{ kind: 'arc', a: P(cx + r, cy), b: P(cx + r, cy), c: P(cx, cy), r, ccw }]
}
/** Rounded rectangle, CCW. */
export function rrect(x0: number, y0: number, x1: number, y1: number, rad: number): Loop {
  const a = (cx: number, cy: number, from: [number, number], to: [number, number]): Seg =>
    ({ kind: 'arc', a: P(...from), b: P(...to), c: P(cx, cy), r: rad, ccw: true })
  return [
    line([x0 + rad, y0], [x1 - rad, y0]), a(x1 - rad, y0 + rad, [x1 - rad, y0], [x1, y0 + rad]),
    line([x1, y0 + rad], [x1, y1 - rad]), a(x1 - rad, y1 - rad, [x1, y1 - rad], [x1 - rad, y1]),
    line([x1 - rad, y1], [x0 + rad, y1]), a(x0 + rad, y1 - rad, [x0 + rad, y1], [x0, y1 - rad]),
    line([x0, y1 - rad], [x0, y0 + rad]), a(x0 + rad, y0 + rad, [x0, y0 + rad], [x0 + rad, y0]),
  ]
}

export interface PartSpec {
  name: string
  outline: Loop
  /** through holes / cutouts */
  holes?: Loop[]
  /** pockets: region loop, floor height above the bottom, islands (bosses at full height) */
  pockets?: { loop: Loop; floor: number; islands?: Loop[] }[]
  thickness?: number
}

/** A StepModel as parseStep would return it for simple prismatic parts. */
export function model(parts: PartSpec[]): StepModel {
  return {
    unitName: 'inch', toInch: 1, warnings: [],
    solids: parts.map((p) => {
      const t = p.thickness ?? 0.25
      const faces: PlanarFace[] = []
      const holes = p.holes ?? []
      const pockets = p.pockets ?? []
      faces.push({ nz: -1, z: 0, loops: [p.outline, ...holes] })
      faces.push({ nz: 1, z: t, loops: [p.outline, ...holes, ...pockets.map((q) => q.loop)] })
      for (const q of pockets) {
        faces.push({ nz: 1, z: q.floor, loops: [q.loop, ...(q.islands ?? [])] })
        for (const i of q.islands ?? []) faces.push({ nz: 1, z: t, loops: [i] })
      }
      return { name: p.name, faces, otherFaces: 0 }
    }),
  }
}
