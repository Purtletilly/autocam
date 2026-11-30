// Toolpath generation: through-cuts (outer profile, holes, cutouts), pockets and blind holes.
// Entry is always a vertical plunge: no ramps, no lead-in / lead-out.
//
// Safety rules enforced here (docs/SAFETY.md, docs/REBUILD.md W2):
// - every XY rapid happens at the clearance plane; below the approach plane the tool only moves at feed (S4)
// - no cut may touch another part's finished material, and through cuts not their own part's (S-1, clearance.ts);
//   such a cut is not emitted and the whole file is blocked
// - settings, cut parameters and the library are validated before anything is generated, and the finished
//   command stream is scanned (validateProgram) before it is returned; the post runs the same checks again
// - enabled features that cannot be produced are errors, never silent warnings

import {
  arcSweep, asCircle, dist, Loop, reverseLoop, segLength, v, V,
} from '../geom'
import { CutParams, fmtNum, libraryErrors, LIMITS, tools, toolLabel, validateCutParams } from './library'
import { Detection, Feature } from './features'
import { offsetRight } from './offset'
import { pocketRingsCached } from './pocket'
import { CLEAR_TOL, clashes, cuttingPath, partMaterials, PartMaterial } from './clearance'
import { analyzeFragile, FragileSettings, validateFragileSettings } from './fragile'

export type Cmd =
  | { t: 'rapidXY'; x: number; y: number }
  | { t: 'rapidZ'; z: number }
  | { t: 'plunge'; z: number }
  | { t: 'cut'; x: number; y: number }
  | { t: 'arc'; x: number; y: number; i: number; j: number; cw: boolean }

export interface Op {
  name: string
  featureId: string
  kind: Feature['kind']
  cmds: Cmd[]
  passes: number
  /** Deepest cut of this operation below Z0 (positive inches): the part's own thickness + overcut for through cuts. */
  depth: number
  /** Part this operation belongs to. */
  part?: string
}

export interface Settings extends FragileSettings {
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
  // FragileSettings (src/cam/fragile.ts): thinWarn / thinBlock (thin walls, ribs, webs, tabs, floor skins; strict
  // "below", 0 = off) and smallPartWarn (parts smaller than this in X or Y; warning only, 0 = off).
}

export const defaultSettings: Settings = {
  clearHeight: 0.25, approachHeight: 0.05, overcut: 0.01, direction: 'climb', workX: 0, workY: 0, screwMaxDia: 0.5,
  thinWarn: 0.06, thinBlock: 0.03, smallPartWarn: 1.0,
}

export interface Program {
  ops: Op[]
  warnings: string[]
  /**
   * Blocking problems. Any entry blocks Save/Copy unless the owner overrides it; cuts refused for safety
   * (collisions) are never in `ops`, so an override cannot put them back.
   */
  errors: string[]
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

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** Limits for Settings (approach 0.02-6 in, clear >= approach + 0.05, overcut 0-0.05, ...). */
export const SETTING_LIMITS = {
  approachMin: 0.02, approachMax: 6, clearAboveApproach: 0.05, clearMax: 12,
  overcutMax: 0.05, workMax: 1200, screwMax: 12,
} as const

export function validateSettings(s: Settings): string[] {
  const L = SETTING_LIMITS
  if (!s || typeof s !== 'object') return ['Settings are missing.']
  const e: string[] = []
  if (!finite(s.approachHeight) || s.approachHeight < L.approachMin || s.approachHeight > L.approachMax)
    e.push(`Approach height is ${fmtNum(s.approachHeight)} in; it must be between ${L.approachMin} and ${L.approachMax} in above the stock.`)
  if (!finite(s.clearHeight) || s.clearHeight > L.clearMax
    || (finite(s.approachHeight) && s.clearHeight < s.approachHeight + L.clearAboveApproach - 1e-9))
    e.push(`Clear height is ${fmtNum(s.clearHeight)} in; it must be at least the approach height + ${L.clearAboveApproach} in${finite(s.approachHeight) ? ` (${fmtNum(s.approachHeight + L.clearAboveApproach)} in)` : ''} and at most ${L.clearMax} in.`)
  if (!finite(s.overcut) || s.overcut < 0 || s.overcut > L.overcutMax)
    e.push(`Overcut is ${fmtNum(s.overcut)} in; it must be between 0 and ${L.overcutMax} in (it cuts into the spoilboard).`)
  for (const [k, what] of [['workX', 'Work area X'], ['workY', 'Work area Y']] as const) {
    if (!finite(s[k]) || s[k] < 0 || s[k] > L.workMax) e.push(`${what} is ${fmtNum(s[k])} in; it must be blank (no check) or between 0 and ${L.workMax} in.`)
  }
  if (!finite(s.screwMaxDia) || s.screwMaxDia < 0 || s.screwMaxDia > L.screwMax)
    e.push(`Screw hole limit is ${fmtNum(s.screwMaxDia)} in; it must be between 0 and ${L.screwMax} in.`)
  if (s.direction !== 'climb' && s.direction !== 'conventional')
    e.push(`Cut direction must be climb or conventional (got ${typeof s.direction === 'string' ? JSON.stringify(s.direction).replace(/[^\x20-\x7E]/g, '?') : 'nothing'}).`)
  e.push(...validateFragileSettings(s))
  return e
}

/**
 * Scan of the finished command stream (also run by the post): no XY rapid below the clearance plane, no rapid
 * down below the approach plane, nothing deeper than the part's thickness + overcut, only finite numbers,
 * arc centres consistent, a known position before any cutting move, and a final retract.
 */
export function validateProgram(prog: Program): string[] {
  const e: string[] = []
  const add = (m: string) => { if (e.length < 12) e.push(m); else if (e.length === 12) e.push('... more problems in the program.') }
  if (!prog || !Array.isArray(prog.ops)) return ['The program is missing.']
  const s = prog.settings
  if (!s || !finite(prog.topZ) || !finite(s.clearHeight) || !finite(s.approachHeight) || !finite(s.overcut) || !finite(prog.thickness))
    return ['The program has no valid heights (top, clear, approach, overcut or thickness is not a number).']
  const clearZ = prog.topZ + s.clearHeight
  const approachZ = prog.topZ + s.approachHeight
  const floor = prog.topZ - (prog.thickness + s.overcut) - 1e-4
  const zf = (z: number) => z.toFixed(4)
  let x = NaN, y = NaN, z = clearZ
  for (const op of prog.ops) {
    const name = op.name
    const opFloor = finite(op.depth) ? Math.max(floor, prog.topZ - op.depth - 1e-4) : floor
    if (!finite(op.depth)) add(`${name}: its depth is not a number.`)
    op.cmds.forEach((c, k) => {
      const vals = Object.entries(c).filter(([key]) => key !== 't' && key !== 'cw').map(([, n]) => n)
      if (!vals.every(finite)) { add(`${name}: move ${k + 1} has a value that is not a number.`); return }
      switch (c.t) {
        case 'rapidXY':
          if (z < clearZ - 1e-6) add(`${name}: rapid XY move at Z ${zf(z)}, below the clearance plane Z ${zf(clearZ)}.`)
          x = c.x; y = c.y
          break
        case 'rapidZ':
          if (c.z < z - 1e-9 && c.z < approachZ - 1e-6) add(`${name}: rapid move down to Z ${zf(c.z)}, below the approach plane Z ${zf(approachZ)} (must plunge at feed).`)
          if (c.z < opFloor) add(`${name}: rapid to Z ${zf(c.z)}, deeper than allowed (${zf(opFloor + 1e-4)}).`)
          z = c.z
          break
        case 'plunge':
          if (!finite(x)) add(`${name}: plunge before any XY position is known.`)
          if (c.z < opFloor) add(`${name}: plunge to Z ${zf(c.z)}, deeper than the part thickness + overcut (${zf(opFloor + 1e-4)}).`)
          z = c.z
          break
        case 'cut':
          if (!finite(x)) add(`${name}: cutting move before any XY position is known.`)
          x = c.x; y = c.y
          break
        case 'arc': {
          if (!finite(x)) { add(`${name}: arc before any XY position is known.`); x = c.x; y = c.y; break }
          const r0 = Math.hypot(c.i, c.j), r1 = Math.hypot(x + c.i - c.x, y + c.j - c.y)
          if (Math.abs(r0 - r1) >= 0.002) add(`${name}: arc radius mismatch (${r0.toFixed(4)} at the start, ${r1.toFixed(4)} at the end).`)
          x = c.x; y = c.y
          break
        }
      }
    })
  }
  if (prog.ops.length && z < clearZ - 1e-6) add(`The program ends at Z ${zf(z)}, below the clearance plane Z ${zf(clearZ)}.`)
  return e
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

/**
 * Builds the commands of one operation. Every operation starts and ends at the clearance plane. XY rapids only
 * happen there; the tool rapids down to the approach plane and plunges at feed from there (or from where it is,
 * when it is already lower).
 */
class OpBuilder {
  cmds: Cmd[] = []
  private z: number
  constructor(private clearZ: number, private approachZ: number) { this.z = clearZ }
  /** Travel to (x, y) at the clearance plane. */
  moveTo(x: number, y: number) {
    if (this.z < this.clearZ - 1e-9) this.up()
    this.cmds.push({ t: 'rapidXY', x, y })
  }
  /** Plunge at feed to z (from the approach plane, or from the current height when lower). */
  down(z: number) {
    if (this.z > this.approachZ + 1e-9) { this.cmds.push({ t: 'rapidZ', z: this.approachZ }); this.z = this.approachZ }
    this.cmds.push({ t: 'plunge', z })
    this.z = z
  }
  /** Rapid up to the approach plane (pecking: stay above the hole). */
  lift() { if (this.z < this.approachZ) { this.cmds.push({ t: 'rapidZ', z: this.approachZ }); this.z = this.approachZ } }
  up() { if (this.z < this.clearZ - 1e-9) { this.cmds.push({ t: 'rapidZ', z: this.clearZ }); this.z = this.clearZ } }
  push(...c: Cmd[]) { this.cmds.push(...c) }
}

/** A full circle loop (CCW) of radius rr around c. */
function disc(c: V, rr: number): Loop {
  return [{ kind: 'arc', a: v(c.x + rr, c.y), b: v(c.x + rr, c.y), c, r: rr, ccw: true }]
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`

export function generate(
  det: Detection,
  toolDiameter: number,
  p: CutParams,
  settings: Settings,
  enabled: Set<string>,
): Program {
  const warnings: string[] = []
  const errors: string[] = []
  const grouped = new Map<string, number>()
  const fail = (m: string) => grouped.set(m, (grouped.get(m) ?? 0) + 1)
  const r = toolDiameter / 2
  const thicknesses = det.parts.map((x) => x.thickness).filter(finite)
  const thickness = Math.max(0, ...thicknesses)
  const topZ = 0 // Z0 is always the top of the stock, and stock thickness is the part thickness
  const stepdown = (p?.stepdownPct / 100) * toolDiameter
  const base = {
    toolDiameter, params: p, settings, topZ, thickness, stepdown: finite(stepdown) ? stepdown : 0,
    passes: 0, minutes: 0,
  }

  // ---- validation first: nothing is generated from invalid input (failure = comment-only file) ----
  const pre = [...libraryErrors, ...validateSettings(settings), ...validateCutParams(p)]
  if (!finite(toolDiameter) || toolDiameter < LIMITS.toolMinDia || toolDiameter > LIMITS.toolMaxDia)
    pre.push(`Tool diameter is ${fmtNum(toolDiameter)} in; it must be between ${LIMITS.toolMinDia} and ${LIMITS.toolMaxDia} in.`)
  if (det.parts.some((x) => !finite(x.thickness) || x.thickness <= 0))
    pre.push('A part has no valid thickness.')
  if (pre.length) return { ...base, ops: [], warnings, errors: pre }

  // ---- one sheet, one thickness ----
  const byT = new Map<string, string[]>()
  for (const part of det.parts) {
    const k = part.thickness.toFixed(4)
    byT.set(k, [...(byT.get(k) ?? []), part.name])
  }
  if (det.parts.some((x) => Math.abs(x.thickness - thickness) > 1e-4)) {
    const list = [...byT.entries()].map(([t, ns]) => `${t} in: ${ns.slice(0, 4).join(', ')}${ns.length > 4 ? ` and ${ns.length - 4} more` : ''}`).join('; ')
    errors.push(`Parts have different thicknesses (${list}). One file is cut from one sheet, so mixed thicknesses block the file.`)
  }
  const partsByName = new Map<string, typeof det.parts>()
  for (const part of det.parts) partsByName.set(part.name, [...(partsByName.get(part.name) ?? []), part])
  for (const [name, ps] of partsByName) {
    if (ps.length > 1 && ps.some((q) => Math.abs(q.thickness - ps[0].thickness) > 1e-4))
      errors.push(`Several parts are named ${name} and they have different thicknesses; the cut depth of their features is ambiguous.`)
  }
  const partThickness = (name: string): number | undefined => {
    const ps = partsByName.get(name)
    return ps ? Math.max(...ps.map((q) => q.thickness)) : undefined
  }

  const passesFor = (depth: number) => Math.max(1, Math.ceil(depth / stepdown - 1e-9))
  const levels = (depth: number) => {
    const n = passesFor(depth)
    return Array.from({ length: n }, (_, i) => topZ - (depth * (i + 1)) / n)
  }
  const nPass = passesFor(thickness + settings.overcut)
  const clearZ = topZ + settings.clearHeight
  const approachZ = topZ + settings.approachHeight
  const climb = settings.direction === 'climb'
  const step = (p.stepoverPct / 100) * toolDiameter
  const tl = toolLabel(toolDiameter)

  const allProfiles = det.features.filter((x) => x.kind === 'profile').map((x) => x.loop)
  const screw: Op[] = []
  const pockets: Op[] = []
  const inner: Op[] = []
  const outer: Op[] = []
  const tooSmall: Feature[] = []

  // ---- fragile geometry (W5): thin walls / ribs / webs / tabs, floor skins, small parts ----
  // Below thinBlock -> errors (block the file, owner may override); below thinWarn and small parts -> warnings.
  const fragile = analyzeFragile(det, settings, enabled)
  errors.push(...fragile.errors)
  warnings.push(...fragile.warnings)
  const where = (f: Feature) => (det.parts.length > 1 ? ` (${f.part})` : '')

  for (const f of det.features) {
    if (!enabled.has(f.id)) continue
    if (!f.supported) { fail(`${f.label}${where(f)}: ${f.note ?? 'not supported'} It cannot be cut; switch it off to continue.`); continue }
    const pt = partThickness(f.part)
    if (pt === undefined) { errors.push(`${f.label}: its part ${f.part} is missing, so its depth is unknown.`); continue }
    const throughDepth = pt + settings.overcut
    const b = new OpBuilder(clearZ, approachZ)

    if (f.kind === 'pocket' && f.floorZ !== undefined) {
      const depth = pt - f.floorZ
      if (!finite(depth) || depth <= 0 || depth > pt + 1e-9) { fail(`${f.label}${where(f)}: the floor is not inside the part.`); continue }
      const pzs = levels(depth)
      const circle = f.islands?.length ? null : asCircle(f.loop)
      if (circle) {
        // Round blind hole: a contour, plus floor clearing when a pillar would be left (R - r > r).
        if (circle.r < r - 1e-3) { fail(`${f.label}${where(f)}: smaller than the ${tl} tool - it cannot be cut.`); continue }
        const reff = circle.r - r
        if (reff < 1e-3) {
          // Same diameter as the tool: plunge to depth in pecks.
          b.moveTo(circle.c.x, circle.c.y)
          pzs.forEach((z, k) => { b.down(z); if (k < pzs.length - 1) b.lift() })
        } else {
          let floor: { pts: V[]; closed: boolean }[] = []
          if (reff > r + 1e-4) {
            const res = pocketRingsCached(disc(circle.c, reff), [], [], r, step)
            if (res.error) { fail(`${f.label}${where(f)}: the floor cannot be cleared (${res.error})`); continue }
            floor = res.pieces
            if (!floor.length) { fail(`${f.label}${where(f)}: the floor cannot be cleared with the ${tl} tool.`); continue }
          }
          pzs.forEach((z) => {
            // Floor first (inside out), then the wall lap: each lap then cuts with stock on the expected side.
            for (const piece of floor) {
              const pts = climb ? piece.pts : [...piece.pts].reverse()
              b.moveTo(pts[0].x, pts[0].y)
              b.down(z)
              for (const q of pts.slice(1)) b.push({ t: 'cut', x: q.x, y: q.y })
              if (piece.closed) b.push({ t: 'cut', x: pts[0].x, y: pts[0].y })
            }
            if (floor.length || z === pzs[0]) b.moveTo(circle.c.x + reff, circle.c.y)
            b.down(z)
            b.push({ t: 'arc', x: circle.c.x + reff, y: circle.c.y, i: -reff, j: 0, cw: !climb })
          })
        }
        b.up()
        ;(circle.r * 2 <= settings.screwMaxDia + 1e-9 ? screw : pockets).push({ name: f.label, featureId: f.id, kind: 'pocket', cmds: b.cmds, passes: pzs.length, depth, part: f.part })
        continue
      }
      const res = pocketRingsCached(f.loop, f.islands ?? [], allProfiles, r, step)
      if (res.error) { fail(`${f.label}${where(f)}: ${res.error}`); continue }
      if (!res.pieces.length) { fail(`${f.label}${where(f)}: no tool path could be made for this pocket with the ${tl} tool.`); continue }
      let pos = v(0, 0)
      pzs.forEach((z) => {
        for (const piece of res.pieces) {
          let pts = climb ? piece.pts : [...piece.pts].reverse()
          if (piece.closed) {
            // start each closed lap at the vertex nearest to where we are
            let bi = 0
            pts.forEach((q, i) => { if (dist(q, pos) < dist(pts[bi], pos)) bi = i })
            pts = [...pts.slice(bi), ...pts.slice(0, bi)]
          }
          b.moveTo(pts[0].x, pts[0].y)
          b.down(z)
          for (const q of pts.slice(1)) b.push({ t: 'cut', x: q.x, y: q.y })
          if (piece.closed) b.push({ t: 'cut', x: pts[0].x, y: pts[0].y })
          pos = pts[piece.closed ? 0 : pts.length - 1]
        }
      })
      b.up()
      pockets.push({ name: f.label, featureId: f.id, kind: 'pocket', cmds: b.cmds, passes: pzs.length, depth, part: f.part })
      continue
    }

    const zs = levels(throughDepth)
    if (f.kind === 'hole' && f.diameter !== undefined && f.center) {
      const R = f.diameter / 2
      const reff = R - r
      if (reff < -1e-4) { tooSmall.push(f); continue }
      if (reff < 0.001) {
        // Hole is the tool diameter: plunge-drill with pecks.
        b.moveTo(f.center.x, f.center.y)
        zs.forEach((z, k) => { b.down(z); if (k < zs.length - 1) b.lift() })
      } else {
        b.moveTo(f.center.x + reff, f.center.y)
        const dirCW = !climb // climb holes run CCW with a clockwise spindle
        zs.forEach((z) => {
          b.down(z)
          b.push({ t: 'arc', x: f.center!.x + reff, y: f.center!.y, i: -reff, j: 0, cw: dirCW })
        })
      }
      b.up()
      ;(f.diameter <= settings.screwMaxDia + 1e-9 ? screw : inner).push({ name: f.label, featureId: f.id, kind: f.kind, cmds: b.cmds, passes: zs.length, depth: throughDepth, part: f.part })
      continue
    }

    if (f.kind === 'hole' || f.kind === 'cutout' || f.kind === 'profile') {
      const res = offsetRight(f.loop, r)
      if (!res.loop) { fail(`${f.kind === 'profile' ? 'Outline' : f.label}${where(f)}: ${res.error ?? 'the tool path could not be made'} It cannot be cut with the ${tl} tool.`); continue }
      let path = res.loop
      if (climb) path = reverseLoop(path) // reverse of material-left = climb for a CW spindle
      path = rotateToMidEdge(path)
      const s = startOf(path)
      b.moveTo(s.x, s.y)
      zs.forEach((z) => { b.down(z); b.push(...loopCmds(path)) })
      b.up()
      const op: Op = { name: f.label, featureId: f.id, kind: f.kind, cmds: b.cmds, passes: zs.length, depth: throughDepth, part: f.part }
      ;(f.kind === 'profile' ? outer : inner).push(op)
    }
  }

  if (tooSmall.length) {
    const d = [...new Set(tooSmall.map((f) => (f.diameter ?? 0).toFixed(4)))].map((x) => `Ø${x}"`).join(', ')
    errors.push(`${plural(tooSmall.length, 'hole')} ${d} ${tooSmall.length > 1 ? 'are' : 'is'} smaller than the ${tl} tool and cannot be cut. Use a smaller bit or switch ${tooSmall.length > 1 ? 'them' : 'it'} off.`)
  }
  for (const [m, c] of grouped) errors.push(c > 1 ? `${c}× ${m}` : m)

  // ---- neighbour clearance (S-1): refuse every cut whose tool disc would touch finished material ----
  const mats = partMaterials(det)
  const clash: string[] = []
  const fits = (gap: number) => {
    const ok = tools.filter((t) => t.diameter - CLEAR_TOL <= gap + 1e-9)
    return ok.length ? toolLabel(ok[ok.length - 1].diameter) : 'none'
  }
  const featureOf = new Map(det.features.map((f) => [f.id, f]))
  const keep = (op: Op): boolean => {
    const f = featureOf.get(op.featureId)!
    const own = mats.get(f.part)
    const others: PartMaterial[] = [...mats.values()].filter((m) => m.part !== f.part)
    const path = cuttingPath(op.cmds)
    const what = f.kind === 'profile' ? `Outline of ${f.part}` : `${f.label} of ${f.part}`
    const hit = clashes(path, r, others).sort((a, b) => b.overlap - a.overlap)[0]
    if (hit) {
      const gap = Math.max(0, r + hit.clearance)
      clash.push(`${what} cannot be cut with the ${tl} tool: neighbouring part ${hit.part} is ${gap.toFixed(3)} in away, the ${tl} bit needs a gap of at least ${(toolDiameter - CLEAR_TOL).toFixed(3)} in (the cutter would overlap ${hit.part} by ${hit.overlap.toFixed(3)} in). Largest bit that fits this gap: ${fits(gap)}.`)
      return false
    }
    if (op.kind !== 'pocket' && own) {
      const self = clashes(path, r, [own])[0]
      if (self) {
        clash.push(`${what} cannot be cut with the ${tl} tool: the tool path would cut ${self.overlap.toFixed(3)} in into ${f.part} itself near X ${self.at.x.toFixed(3)} Y ${self.at.y.toFixed(3)} (the offset path runs through the part).`)
        return false
      }
    }
    return true
  }
  const [s1, p1, i1, o1] = [screw, pockets, inner, outer].map((ops) => ops.filter(keep))
  if (clash.length) {
    errors.unshift(`The whole file is blocked: ${plural(clash.length, 'cut')} would touch ${clash.some((m) => /neighbouring part/.test(m)) ? 'a neighbouring part' : 'the part itself'}. Those cuts are left out of the file; space the parts further apart or use a smaller bit.`, ...clash)
  }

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
  let ops = [...order(s1), ...order(p1), ...order(i1), ...order(o1)]

  // ---- work area: the real tool-centre extents plus the tool radius on all four sides ----
  if (ops.length && (settings.workX > 0 || settings.workY > 0)) {
    const e = extents(ops, r)
    const w = e.maxx - e.minx, h = e.maxy - e.miny
    const hint = settings.workX > 0 && settings.workY > 0 && h <= settings.workX + 1e-6 && w <= settings.workY + 1e-6
      ? ' Rotating 90 degrees would fit.' : ''
    if (settings.workX > 0 && w > settings.workX + 1e-6) errors.push(`Cut file is ${w.toFixed(2)}" wide (with the tool); the work area is ${settings.workX}" in X.${hint}`)
    if (settings.workY > 0 && h > settings.workY + 1e-6) errors.push(`Cut file is ${h.toFixed(2)}" deep (with the tool); the work area is ${settings.workY}" in Y.${hint}`)
    // X0 Y0 is a corner of the parts' bounding box: on those sides the cutter runs past the datum.
    const bb = det.parts.reduce((m, q) => ({ minx: Math.min(m.minx, q.bbox.minx), miny: Math.min(m.miny, q.bbox.miny), maxx: Math.max(m.maxx, q.bbox.maxx), maxy: Math.max(m.maxy, q.bbox.maxy) }), { minx: Infinity, miny: Infinity, maxx: -Infinity, maxy: -Infinity })
    const at0 = (n: number) => Math.abs(n) < 1e-3
    const past = Math.max(
      at0(bb.minx) ? -e.minx : 0, at0(bb.maxx) ? e.maxx : 0, at0(bb.miny) ? -e.miny : 0, at0(bb.maxy) ? e.maxy : 0,
    )
    if (past > 1e-4 && w <= (settings.workX || Infinity) + 1e-6 && h <= (settings.workY || Infinity) + 1e-6)
      warnings.push(`The tool runs ${past.toFixed(3)} in past the datum (X0 Y0 is the corner of the parts; the cutter edge goes beyond it). Leave room on the machine for it.`)
  }

  const prog: Program = {
    ...base, ops, warnings, errors, passes: nPass, minutes: estimateMinutes(ops, p, clearZ),
  }
  const scan = validateProgram(prog)
  if (scan.length) {
    ops = []
    return { ...prog, ops, minutes: 0, errors: [...errors, ...scan.map((m) => `Internal safety scan failed, nothing will be written: ${m}`)] }
  }
  return prog
}

/** Tool-centre extents of the cutting moves widened by the tool radius, and every rapid position. */
export function extents(ops: Op[], r: number) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  const grow = (x: number, y: number, rr: number) => {
    minx = Math.min(minx, x - rr); maxx = Math.max(maxx, x + rr); miny = Math.min(miny, y - rr); maxy = Math.max(maxy, y + rr)
  }
  for (const op of ops) {
    for (const s of cuttingPath(op.cmds)) { grow(s.ax, s.ay, r); grow(s.bx, s.by, r) }
    for (const c of op.cmds) if (c.t === 'rapidXY') grow(c.x, c.y, 0)
  }
  return { minx, miny, maxx, maxy }
}
