// Toolpath generation for through-cuts (outer profile, holes, cutouts).
// Entry is always a vertical plunge: no ramps, no lead-in / lead-out.

import {
  arcSweep, asCircle, dist, Loop, reverseLoop, segLength, v, V,
} from '../geom'
import { CutParams } from './library'
import { Detection, Feature } from './features'
import { offsetRight } from './offset'
import { pocketRingsCached } from './pocket'

export type Cmd =
  | { t: 'rapidXY'; x: number; y: number }
  | { t: 'rapidZ'; z: number }
  | { t: 'plunge'; z: number }
  | { t: 'cut'; x: number; y: number }
  | { t: 'arc'; x: number; y: number; i: number; j: number; cw: boolean }

export interface Op { name: string; featureId: string; kind: Feature['kind']; cmds: Cmd[]; passes: number }

export interface Settings {
  /** Height above the material top for travel moves. */
  clearHeight: number
  /** Height above the material top where the plunge feed starts. */
  approachHeight: number
  /** Extra depth below the sheet bottom so the cut goes all the way through. */
  overcut: number
  direction: 'climb' | 'conventional'
  /** Machine work area in inches; 0 = unknown (no check). */
  workX: number
  workY: number
  /** Round holes up to this diameter are screw holes and are cut first. */
  screwMaxDia: number
}

export const defaultSettings: Settings = {
  clearHeight: 0.25, approachHeight: 0.05, overcut: 0.01, direction: 'climb', workX: 0, workY: 0, screwMaxDia: 0.5,
}

export interface Program {
  ops: Op[]
  warnings: string[]
  toolDiameter: number
  params: CutParams
  settings: Settings
  /** Z of the sheet top in machine coordinates. */
  topZ: number
  thickness: number
  stepdown: number
  passes: number
  minutes: number
}

function loopCmds(loop: Loop): Cmd[] {
  return loop.map((s): Cmd =>
    s.kind === 'line'
      ? { t: 'cut', x: s.b.x, y: s.b.y }
      : { t: 'arc', x: s.b.x, y: s.b.y, i: s.c.x - s.a.x, j: s.c.y - s.a.y, cw: !s.ccw })
}

/** Start on the middle of the longest straight edge so the entry mark is not on a corner. */
function rotateToMidEdge(loop: Loop): Loop {
  let bi = -1
  loop.forEach((s, i) => { if (s.kind === 'line' && (bi < 0 || segLength(s) > segLength(loop[bi]))) bi = i })
  if (bi < 0) return loop
  const s = loop[bi]
  if (s.kind !== 'line') return loop
  const m = v((s.a.x + s.b.x) / 2, (s.a.y + s.b.y) / 2)
  return [
    { kind: 'line', a: m, b: s.b },
    ...loop.slice(bi + 1), ...loop.slice(0, bi),
    { kind: 'line', a: s.a, b: m },
  ]
}

function startOf(loop: Loop): V { return loop[0].a }

/** Rapid traverse speed assumed for time estimates and playback (inches per minute). */
export const RAPID_IPM = 400

function estimateMinutes(ops: Op[], p: CutParams, clearZ: number): number {
  let min = 0
  let pos = v(0, 0)
  let z = clearZ
  const RAPID = RAPID_IPM
  for (const op of ops) {
    for (const c of op.cmds) {
      if (c.t === 'rapidXY') { min += dist(pos, v(c.x, c.y)) / RAPID; pos = v(c.x, c.y) }
      else if (c.t === 'rapidZ') { min += Math.abs(c.z - z) / RAPID; z = c.z }
      else if (c.t === 'plunge') { min += Math.abs(c.z - z) / p.feedPlunge; z = c.z }
      else if (c.t === 'cut') { min += dist(pos, v(c.x, c.y)) / p.feedXY; pos = v(c.x, c.y) }
      else {
        const centre = v(pos.x + c.i, pos.y + c.j)
        const r = Math.hypot(c.i, c.j)
        const end = v(c.x, c.y)
        const arc = { kind: 'arc' as const, a: pos, b: end, c: centre, r, ccw: !c.cw }
        min += (r * arcSweep(arc)) / p.feedXY
        pos = end
      }
    }
  }
  return min
}

export function generate(
  det: Detection,
  toolDiameter: number,
  p: CutParams,
  settings: Settings,
  enabled: Set<string>,
): Program {
  const warnings: string[] = []
  const grouped = new Map<string, number>()
  const note = (m: string) => grouped.set(m, (grouped.get(m) ?? 0) + 1)
  const r = toolDiameter / 2
  const thickness = Math.max(0, ...det.parts.map((x) => x.thickness))
  if (det.parts.some((x) => Math.abs(x.thickness - thickness) > 1e-3))
    warnings.push('Parts have different thicknesses; using the thickest for cut depth.')

  if (det.parts.length && (settings.workX > 0 || settings.workY > 0)) {
    const w = Math.max(...det.parts.map((x) => x.bbox.maxx)) - Math.min(...det.parts.map((x) => x.bbox.minx)) + toolDiameter
    const h = Math.max(...det.parts.map((x) => x.bbox.maxy)) - Math.min(...det.parts.map((x) => x.bbox.miny)) + toolDiameter
    const hint = settings.workX > 0 && settings.workY > 0 && h <= settings.workX + 1e-6 && w <= settings.workY + 1e-6
      ? ' Rotating 90 degrees would fit.' : ''
    if (settings.workX > 0 && w > settings.workX + 1e-6) warnings.push(`Cut file is ${w.toFixed(2)}" wide (with the tool); the work area is ${settings.workX}" in X.${hint}`)
    if (settings.workY > 0 && h > settings.workY + 1e-6) warnings.push(`Cut file is ${h.toFixed(2)}" deep (with the tool); the work area is ${settings.workY}" in Y.${hint}`)
  }
  const topZ = 0 // Z0 is always the top of the stock, and stock thickness is the part thickness
  const total = thickness + settings.overcut
  const stepdown = (p.stepdownPct / 100) * toolDiameter
  const nPass = Math.max(1, Math.ceil(total / stepdown - 1e-9))
  const zs = Array.from({ length: nPass }, (_, i) => topZ - (total * (i + 1)) / nPass)
  const clearZ = topZ + settings.clearHeight
  const approachZ = topZ + settings.approachHeight
  const climb = settings.direction === 'climb'

  const allProfiles = det.features.filter((x) => x.kind === 'profile').map((x) => x.loop)
  const screw: Op[] = []
  const pockets: Op[] = []
  const inner: Op[] = []
  const outer: Op[] = []
  const tooBig: Feature[] = []

  for (const f of det.features) {
    if (!enabled.has(f.id)) continue
    if (!f.supported) { warnings.push(`${f.label}: ${f.note ?? 'not supported'}`); continue }

    if (f.kind === 'pocket' && f.floorZ !== undefined) {
      const part = det.parts.find((x) => x.name === f.part)
      const depth = (part?.thickness ?? thickness) - f.floorZ
      const pn = Math.max(1, Math.ceil(depth / stepdown - 1e-9))
      const pzs = Array.from({ length: pn }, (_, i) => topZ - (depth * (i + 1)) / pn)
      const circle = f.islands?.length ? null : asCircle(f.loop)
      if (circle) {
        // A round hole is always a contour cut: one lap per depth pass, never ring clearing.
        if (circle.r < r - 1e-3) { note(`${f.label}: smaller than the tool (Ø${toolDiameter}") - skipped.`); continue }
        const reff = circle.r - r
        const hc: Cmd[] = []
        if (reff < 1e-3) {
          // Same diameter as the tool: plunge to depth.
          hc.push({ t: 'rapidXY', x: circle.c.x, y: circle.c.y }, { t: 'rapidZ', z: approachZ })
          pzs.forEach((z, k) => {
            hc.push({ t: 'plunge', z })
            if (k < pzs.length - 1) hc.push({ t: 'rapidZ', z: approachZ }, { t: 'rapidZ', z: z + 0.02 })
          })
        } else {
          hc.push({ t: 'rapidXY', x: circle.c.x + reff, y: circle.c.y }, { t: 'rapidZ', z: approachZ })
          pzs.forEach((z) => {
            hc.push({ t: 'plunge', z })
            hc.push({ t: 'arc', x: circle.c.x + reff, y: circle.c.y, i: -reff, j: 0, cw: !climb })
          })
        }
        hc.push({ t: 'rapidZ', z: clearZ })
        ;(circle.r * 2 <= settings.screwMaxDia + 1e-9 ? screw : pockets).push({ name: f.label, featureId: f.id, kind: 'pocket', cmds: hc, passes: pn })
        continue
      }
      const res = pocketRingsCached(f.loop, f.islands ?? [], allProfiles, r, (p.stepoverPct / 100) * toolDiameter)
      if (res.error) { note(`${f.label}: ${res.error}`); continue }
      const cmds: Cmd[] = []
      let pos = v(0, 0)
      pzs.forEach((z, k) => {
        for (const piece of res.pieces) {
          let pts = climb ? piece.pts : [...piece.pts].reverse()
          if (piece.closed) {
            // start each closed lap at the vertex nearest to where we are
            let bi = 0
            pts.forEach((q, i) => { if (dist(q, pos) < dist(pts[bi], pos)) bi = i })
            pts = [...pts.slice(bi), ...pts.slice(0, bi)]
          }
          cmds.push({ t: 'rapidXY', x: pts[0].x, y: pts[0].y }, { t: 'rapidZ', z: approachZ })
          if (k > 0) cmds.push({ t: 'rapidZ', z: pzs[k - 1] + 0.02 })
          cmds.push({ t: 'plunge', z })
          for (const q of pts.slice(1)) cmds.push({ t: 'cut', x: q.x, y: q.y })
          if (piece.closed) cmds.push({ t: 'cut', x: pts[0].x, y: pts[0].y })
          cmds.push({ t: 'rapidZ', z: approachZ })
          pos = pts[piece.closed ? 0 : pts.length - 1]
        }
      })
      cmds.push({ t: 'rapidZ', z: clearZ })
      pockets.push({ name: f.label, featureId: f.id, kind: 'pocket', cmds, passes: pn })
      continue
    }

    if (f.kind === 'hole' && f.diameter !== undefined && f.center) {
      const R = f.diameter / 2
      const reff = R - r
      if (reff < -1e-4) {
        tooBig.push(f)
        continue
      }
      const cmds: Cmd[] = [{ t: 'rapidXY', x: f.center.x + Math.max(reff, 0), y: f.center.y }]
      if (reff < 0.001) {
        // Hole is the tool diameter: plunge-drill with pecks.
        cmds[0] = { t: 'rapidXY', x: f.center.x, y: f.center.y }
        cmds.push({ t: 'rapidZ', z: approachZ })
        zs.forEach((z, k) => {
          cmds.push({ t: 'plunge', z })
          if (k < zs.length - 1) cmds.push({ t: 'rapidZ', z: approachZ }, { t: 'rapidZ', z: z + 0.02 })
        })
      } else {
        cmds.push({ t: 'rapidZ', z: approachZ })
        const dirCW = !climb // climb holes run CCW with a clockwise spindle
        zs.forEach((z) => {
          cmds.push({ t: 'plunge', z })
          cmds.push({ t: 'arc', x: f.center!.x + reff, y: f.center!.y, i: -reff, j: 0, cw: dirCW })
        })
      }
      cmds.push({ t: 'rapidZ', z: clearZ })
      ;(f.diameter <= settings.screwMaxDia + 1e-9 ? screw : inner).push({ name: f.label, featureId: f.id, kind: f.kind, cmds, passes: zs.length })
      continue
    }

    if (f.kind === 'hole' || f.kind === 'cutout' || f.kind === 'profile') {
      const res = offsetRight(f.loop, r)
      if (!res.loop) { warnings.push(`${f.label}: ${res.error}`); continue }
      let path = res.loop
      if (climb) path = reverseLoop(path) // reverse of material-left = climb for a CW spindle
      path = rotateToMidEdge(path)
      const s = startOf(path)
      const cmds: Cmd[] = [{ t: 'rapidXY', x: s.x, y: s.y }, { t: 'rapidZ', z: approachZ }]
      zs.forEach((z) => { cmds.push({ t: 'plunge', z }, ...loopCmds(path)) })
      cmds.push({ t: 'rapidZ', z: clearZ })
      const op: Op = { name: f.label, featureId: f.id, kind: f.kind, cmds, passes: zs.length }
      ;(f.kind === 'profile' ? outer : inner).push(op)
    }
  }

  const group = (fs: Feature[]) => {
    const d = [...new Set(fs.map((f) => (f.diameter ?? 0).toFixed(4)))].map((x) => `Ø${x}"`).join(', ')
    return `${fs.length} hole${fs.length > 1 ? 's' : ''} ${d}`
  }
  for (const [m, c] of grouped) warnings.push(c > 1 ? `${c}× ${m}` : m)
  if (p.rpm < 5000 || p.rpm > 24000) warnings.push(`Spindle ${p.rpm} rpm is outside 5000-24000, which the ShopBot post rejects.`)
  if (tooBig.length) warnings.push(`${group(tooBig)} smaller than the tool (Ø${toolDiameter}") - skipped.`)

  // Screw holes, then pockets, then the other inside cuts (the part is still held by the sheet), outline last.
  const order = (ops: Op[]) => {
    const rest = [...ops]
    const out: Op[] = []
    let pos = v(0, 0)
    while (rest.length) {
      let bi = 0, bd = Infinity
      rest.forEach((o, i) => {
        const c = o.cmds[0]
        if (c.t !== 'rapidXY') return
        const d = dist(pos, v(c.x, c.y))
        if (d < bd) { bd = d; bi = i }
      })
      const [o] = rest.splice(bi, 1)
      out.push(o)
      const c = o.cmds[0]
      if (c.t === 'rapidXY') pos = v(c.x, c.y)
    }
    return out
  }
  const ops = [...order(screw), ...order(pockets), ...order(inner), ...order(outer)]
  return {
    ops, warnings, toolDiameter, params: p, settings, topZ, thickness, stepdown, passes: nPass,
    minutes: estimateMinutes(ops, p, clearZ),
  }
}
