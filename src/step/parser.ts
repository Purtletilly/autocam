// STEP (AP203/214/242) B-rep importer for flat-sheet (2.5D) parts.
//
// parseStep returns every solid instance in inches, in world (assembly) coordinates, with the boundary loops of
// its flat faces as exact lines and arcs (free-form curves as lines within a proven 0.0002 in chord bound).
// Anything that cannot be represented exactly or is not cuttable from a sheet becomes a blocking error in
// `errors` (SAFETY.md S13). parseStep throws only when the text is not a STEP file at all. See docs/IMPORTER.md.

import { Arc, Loop, reverseLoop, reverseSeg, Seg, V, v } from '../geom'
import {
  Bez, bezAsArc, bsplineToBezier, checkWeights, closestParam, CurveError, ellipsePieces, evalAt, flatten, H, restrict,
  thin, toH,
} from './curves'
import { findContact, insideLoop, insidePoint, loopArea, segBox } from './loops'
import {
  apply, applyDir, compose, cross3, det, dist3, dot3, fromAxes, IDENTITY, invertRigid, isIdentity, len3, Mat, norm3,
  P3, QUARTER_TO_Z, sub3,
} from './math'
import { Part, readP21, Val } from './p21'

export interface PlanarFace {
  /** +1: faces up (+Z), -1: faces down. */
  nz: 1 | -1
  z: number
  /** All boundary loops, oriented CCW about the face normal for the outer one (CW in XY on down faces). */
  loops: Loop[]
  /** STEP entity id of the face. */
  id?: number
}

export interface StepSolid {
  name: string
  faces: PlanarFace[]
  /** Faces that are neither flat-up/down nor vertical walls. Always 0 now: such faces are errors. */
  otherFaces: number
  /** STEP entity id of the MANIFOLD_SOLID_BREP. */
  id?: number
  /** 1-based instance number when the same solid is placed several times. */
  instance?: number
  /** True when the instance transform mirrors the solid. */
  mirrored?: boolean
}

export interface StepModel {
  /** Original length unit as declared in the file. */
  unitName: string
  /** Multiply file coordinates by this to get inches (of the first solid; all output is in inches already). */
  toInch: number
  solids: StepSolid[]
  warnings: string[]
  /** Blocking problems: when non-empty nothing may be exported. Optional so hand-built models compile. */
  errors?: string[]
}

export interface ParsedStep extends StepModel {
  errors: string[]
}

// ---- tolerances (inches) ----
/** Largest gap between consecutive edges of a loop that is closed by snapping. */
export const LOOP_GAP = 1e-5
/** Vertices must lie this close to their curve. */
const ON_CURVE = 1e-5
/** Vertices / curves of a flat face must be this close to its plane. */
const PLANE_TOL = 1e-5
/** Directions within this angle (radians) count as parallel / perpendicular. */
const ANGLE_TOL = 1e-6
/** Flattening tolerance and point thinning distance; total proven chord bound = sum = 0.0002 in. */
const FLAT_TOL = 1e-4
const THIN_DIST = 1e-4
export const CHORD_BOUND = FLAT_TOL + THIN_DIST
/** Distinct solids must keep at least this much apart in thickness to count as different. */
const THICK_TOL = 1e-5
const MAX_ERRORS_PER_SOLID = 8

class Refusal extends Error {}

const PREFIX: Record<string, number> = {
  EXA: 1e18, PETA: 1e15, TERA: 1e12, GIGA: 1e9, MEGA: 1e6, KILO: 1e3, HECTO: 1e2, DECA: 10,
  DECI: 0.1, CENTI: 0.01, MILLI: 0.001, MICRO: 1e-6, NANO: 1e-9, PICO: 1e-12, FEMTO: 1e-15, ATTO: 1e-18,
}

const isRef = (x: Val): x is { ref: number } => !!x && typeof x === 'object' && 'ref' in x
const isEnum = (x: Val): x is { en: string } => !!x && typeof x === 'object' && 'en' in x
const isTyped = (x: Val): x is { type: string; args: Val[] } => !!x && typeof x === 'object' && 'type' in x

interface Unit { toInch: number; name: string }

/** Entity access with errors that name the entity. */
class Ents {
  constructor(readonly map: Map<number, Part[]>) {}
  parts(id: number, from?: number): Part[] {
    const p = this.map.get(id)
    if (!p) throw new Refusal(`entity #${id}${from !== undefined ? ` (referenced by #${from})` : ''} is missing from the file`)
    return p
  }
  type(id: number): string {
    const p = this.map.get(id)
    return p ? p.map((q) => q.name).join('+') : 'missing'
  }
  has(id: number, name: string) { return !!this.map.get(id)?.some((p) => p.name === name) }
  part(id: number, names: string | string[], from?: number): Part {
    const ns = Array.isArray(names) ? names : [names]
    const ps = this.parts(id, from)
    const p = ps.find((q) => ns.includes(q.name))
    if (!p) throw new Refusal(`#${id} is a ${this.type(id)} where a ${ns.join(' or ')} was expected${from !== undefined ? ` (in #${from})` : ''}`)
    return p
  }
}

const ref = (x: Val, ctx: string): number => {
  if (!isRef(x)) throw new Refusal(`${ctx}: expected an entity reference`)
  return x.ref
}
const refs = (x: Val, ctx: string): number[] => {
  if (!Array.isArray(x)) throw new Refusal(`${ctx}: expected a list of references`)
  return x.map((y) => ref(y, ctx))
}
const num = (x: Val, ctx: string): number => {
  if (typeof x === 'number') return x
  if (isTyped(x) && typeof x.args[0] === 'number') return x.args[0]
  throw new Refusal(`${ctx}: expected a number`)
}
const nums = (x: Val, ctx: string): number[] => {
  if (!Array.isArray(x)) throw new Refusal(`${ctx}: expected a list of numbers`)
  return x.map((y) => num(y, ctx))
}
const flag = (x: Val, ctx: string): boolean => {
  if (isEnum(x) && (x.en === 'T' || x.en === 'F')) return x.en === 'T'
  throw new Refusal(`${ctx}: expected .T. or .F.`)
}
const fmt = (x: number) => (Math.abs(x) < 5e-5 ? 0 : x).toFixed(4)
const fmtV = (p: V) => `(${fmt(p.x)}, ${fmt(p.y)})`

// =====================================================================================================
// units

function lengthUnitOf(E: Ents, unitId: number, depth = 0): { metres: number; name: string } {
  if (depth > 8) throw new Refusal(`length unit #${unitId} is defined in a loop`)
  const ps = E.parts(unitId)
  const si = ps.find((p) => p.name === 'SI_UNIT')
  if (si) {
    const pre = si.args[0]
    const base = si.args[1]
    if (!isEnum(base) || base.en !== 'METRE') throw new Refusal(`length unit #${unitId} is an SI unit that is not a metre`)
    const prefix = isEnum(pre) ? pre.en : null
    if (prefix && !(prefix in PREFIX)) throw new Refusal(`length unit #${unitId} has an unknown SI prefix .${prefix}.`)
    return { metres: prefix ? PREFIX[prefix] : 1, name: `${prefix ? prefix.toLowerCase() : ''}metre` }
  }
  const conv = ps.find((p) => p.name === 'CONVERSION_BASED_UNIT')
  if (conv) {
    const nm = typeof conv.args[0] === 'string' ? conv.args[0] : 'unnamed unit'
    if (!isRef(conv.args[1])) throw new Refusal(`length unit "${nm}" (#${unitId}) has no conversion factor`)
    const fid = conv.args[1].ref
    const fps = E.parts(fid, unitId)
    const mwu = fps.find((p) => /MEASURE_WITH_UNIT$/.test(p.name) && p.args.length >= 2)
    if (!mwu) throw new Refusal(`length unit "${nm}" (#${unitId}): conversion factor #${fid} is not a measure with unit`)
    const k = num(mwu.args[0], `conversion factor #${fid}`)
    if (!(k > 0) || !Number.isFinite(k)) throw new Refusal(`length unit "${nm}" (#${unitId}) has an invalid conversion factor ${k}`)
    const base = lengthUnitOf(E, ref(mwu.args[1], `conversion factor #${fid}`), depth + 1)
    return { metres: k * base.metres, name: nm.toLowerCase() }
  }
  throw new Refusal(`length unit #${unitId} (${E.type(unitId)}) is neither an SI unit nor a conversion-based unit`)
}

function contextUnit(E: Ents, ctxId: number): Unit {
  const ps = E.parts(ctxId)
  const g = ps.find((p) => p.name === 'GLOBAL_UNIT_ASSIGNED_CONTEXT')
  if (!g) throw new Refusal(`representation context #${ctxId} declares no units, so the length unit is unknown`)
  const lens = refs(g.args[0], `units of context #${ctxId}`).filter((u) => E.has(u, 'LENGTH_UNIT'))
  if (!lens.length) throw new Refusal(`representation context #${ctxId} declares no length unit`)
  if (lens.length > 1) throw new Refusal(`representation context #${ctxId} declares ${lens.length} length units`)
  const u = lengthUnitOf(E, lens[0])
  let toInch = u.metres / 0.0254
  if (Math.abs(toInch - Math.round(toInch)) < 1e-12 * Math.max(1, toInch)) toInch = Math.round(toInch)
  return { toInch, name: u.name }
}

// =====================================================================================================
// placements

function point(E: Ents, id: number, from?: number): P3 {
  const p = E.part(id, 'CARTESIAN_POINT', from)
  const c = nums(p.args[1], `CARTESIAN_POINT #${id}`)
  if (c.length < 2 || c.length > 3) throw new Refusal(`CARTESIAN_POINT #${id} has ${c.length} coordinates`)
  return [c[0], c[1], c[2] ?? 0]
}

function direction(E: Ents, id: number, from?: number): P3 {
  const p = E.part(id, 'DIRECTION', from)
  const c = nums(p.args[1], `DIRECTION #${id}`)
  const d = norm3([c[0], c[1] ?? 0, c[2] ?? 0])
  if (!d) throw new Refusal(`DIRECTION #${id} has zero length`)
  return d
}

/** Local frame of an AXIS2_PLACEMENT_3D as a matrix (local -> representation coordinates in inches). */
function placementMat(E: Ents, id: number, unit: number, from?: number): Mat {
  const p = E.part(id, ['AXIS2_PLACEMENT_3D'], from)
  const loc = point(E, ref(p.args[1], `placement #${id}`), id)
  const z = isRef(p.args[2]) ? direction(E, p.args[2].ref, id) : ([0, 0, 1] as P3)
  let xr: P3 = isRef(p.args[3]) ? direction(E, p.args[3].ref, id) : [1, 0, 0]
  // ref_direction projected perpendicular to the axis (ISO 10303-42 build_axes)
  let x = norm3(sub3(xr, [z[0] * dot3(xr, z), z[1] * dot3(xr, z), z[2] * dot3(xr, z)]))
  if (!x) {
    if (isRef(p.args[3])) throw new Refusal(`AXIS2_PLACEMENT_3D #${id}: reference direction is parallel to its axis`)
    xr = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]
    x = norm3(sub3(xr, [z[0] * dot3(xr, z), z[1] * dot3(xr, z), z[2] * dot3(xr, z)]))!
  }
  const y = cross3(z, x)
  return fromAxes(x, y, z, [loc[0] * unit, loc[1] * unit, loc[2] * unit])
}

/** CARTESIAN_TRANSFORMATION_OPERATOR_3D (may mirror; scale must be 1). */
function ctoMat(E: Ents, id: number, unit: number): Mat {
  const ps = E.parts(id)
  const p = ps.find((q) => q.name === 'CARTESIAN_TRANSFORMATION_OPERATOR_3D' || q.name === 'CARTESIAN_TRANSFORMATION_OPERATOR')
  if (!p) throw new Refusal(`#${id} (${E.type(id)}) is not a supported transformation`)
  const a = p.args
  const has3 = p.name === 'CARTESIAN_TRANSFORMATION_OPERATOR_3D'
  // trailing attributes: axis1, axis2, local_origin, scale[, axis3]
  const k = a.length - (has3 ? 5 : 4)
  if (k < 0) throw new Refusal(`transformation #${id} has too few attributes`)
  const ax1 = a[k], ax2 = a[k + 1], org = a[k + 2], sc = a[k + 3], ax3 = has3 ? a[k + 4] : null
  const scale = sc === null ? 1 : num(sc, `transformation #${id} scale`)
  if (Math.abs(scale - 1) > 1e-9) throw new Refusal(`transformation #${id} scales the part by ${scale}; scaled instances are not allowed (a part must be cut at its true size)`)
  const z: P3 = isRef(ax3) ? direction(E, ax3.ref, id) : [0, 0, 1]
  const a1: P3 = isRef(ax1) ? direction(E, ax1.ref, id) : (Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0])
  const x = norm3(sub3(a1, [z[0] * dot3(a1, z), z[1] * dot3(a1, z), z[2] * dot3(a1, z)]))
  if (!x) throw new Refusal(`transformation #${id}: axis1 is parallel to axis3`)
  let y = cross3(z, x)
  if (isRef(ax2)) {
    const a2 = direction(E, ax2.ref, id)
    const yy = sub3(sub3(a2, [z[0] * dot3(a2, z), z[1] * dot3(a2, z), z[2] * dot3(a2, z)]), [x[0] * dot3(a2, x), x[1] * dot3(a2, x), x[2] * dot3(a2, x)])
    const yn = norm3(yy)
    if (!yn) throw new Refusal(`transformation #${id}: axis2 is parallel to the other axes`)
    y = yn
  }
  const o = point(E, ref(org, `transformation #${id} origin`), id)
  return fromAxes(x, y, z, [o[0] * unit, o[1] * unit, o[2] * unit])
}

// =====================================================================================================
// representation graph -> solid instances

interface Rep { id: number; items: number[]; ctx: number | null }
interface Instance { solid: number; m: Mat; unit: Unit; rep: number }

const isRepPart = (p: Part) =>
  /REPRESENTATION$/.test(p.name) && p.args.length >= 3 && Array.isArray(p.args[1]) &&
  !/SHAPE_DEFINITION_REPRESENTATION$|CONTEXT_DEPENDENT_SHAPE_REPRESENTATION$/.test(p.name)

function findInstances(E: Ents, errors: string[], warnings: string[]): Instance[] {
  const reps = new Map<number, Rep>()
  for (const [id, ps] of E.map) {
    const p = ps.find(isRepPart)
    if (!p) continue
    reps.set(id, { id, items: (p.args[1] as Val[]).filter(isRef).map((r) => r.ref), ctx: isRef(p.args[2]) ? p.args[2].ref : null })
  }
  const unitCache = new Map<number, Unit | string>()
  const repUnit = (rid: number): Unit => {
    const r = reps.get(rid)!
    if (r.ctx === null) throw new Refusal(`representation #${rid} has no context, so its length unit is unknown`)
    let u = unitCache.get(r.ctx)
    if (u === undefined) {
      try { u = contextUnit(E, r.ctx) } catch (e) { u = (e as Error).message }
      unitCache.set(r.ctx, u)
    }
    if (typeof u === 'string') throw new Refusal(u)
    return u
  }

  // union-find over identity relationships
  const parent = new Map<number, number>()
  const find = (x: number): number => {
    let r = x
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!
    parent.set(x, r)
    return r
  }
  const union = (a: number, b: number) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb) }
  for (const id of reps.keys()) parent.set(id, id)

  // product structure: which representations belong to which product definition
  const pdsOf = new Map<number, number>() // PDS id -> definition id
  const repsOfDef = new Map<number, number[]>()
  for (const [id, ps] of E.map) {
    const p = ps[0]
    if (ps.length === 1 && p.name === 'PRODUCT_DEFINITION_SHAPE' && isRef(p.args[2])) pdsOf.set(id, p.args[2].ref)
  }
  for (const [, ps] of E.map) {
    const p = ps.find((q) => q.name === 'SHAPE_DEFINITION_REPRESENTATION')
    if (!p || !isRef(p.args[0]) || !isRef(p.args[1])) continue
    const def = pdsOf.get(p.args[0].ref)
    if (def === undefined) continue
    repsOfDef.set(def, [...(repsOfDef.get(def) ?? []), p.args[1].ref])
  }

  interface Rel { id: number; r1: number; r2: number; op: number | null }
  const rels: Rel[] = []
  for (const [id, ps] of E.map) {
    const rr = ps.find((p) => /REPRESENTATION_RELATIONSHIP$/.test(p.name) && p.args.length === 4)
    if (!rr || !isRef(rr.args[2]) || !isRef(rr.args[3])) continue
    const wt = ps.find((p) => p.name === 'REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION')
    const r1 = rr.args[2].ref, r2 = rr.args[3].ref
    if (!reps.has(r1) || !reps.has(r2)) {
      errors.push(`Representation relationship #${id} refers to ${!reps.has(r1) ? `#${r1}` : `#${r2}`}, which is not a representation.`)
      continue
    }
    rels.push({ id, r1, r2, op: wt && isRef(wt.args[0]) ? wt.args[0].ref : null })
  }
  for (const r of rels) if (r.op === null) union(r.r1, r.r2)

  // which relationship belongs to which assembly usage (child / parent product definitions)
  const usage = new Map<number, { child: number; parent: number }>()
  for (const [, ps] of E.map) {
    const p = ps.find((q) => q.name === 'CONTEXT_DEPENDENT_SHAPE_REPRESENTATION')
    if (!p || !isRef(p.args[0]) || !isRef(p.args[1])) continue
    const def = pdsOf.get(p.args[1].ref)
    if (def === undefined) continue
    const u = E.map.get(def)?.find((q) => q.args.length >= 5 && isRef(q.args[3]) && isRef(q.args[4]))
    if (u) usage.set(p.args[0].ref, { parent: (u.args[3] as { ref: number }).ref, child: (u.args[4] as { ref: number }).ref })
  }
  const groupsOfDef = (def: number) => new Set((repsOfDef.get(def) ?? []).filter((r) => reps.has(r)).map(find))

  interface Edge { child: number; parent: number; m: Mat | null; err?: string; label: string }
  const edges: Edge[] = []
  const usedPlacements = new Set<number>()
  const usedIdt = new Set<number>()
  const itemsOf = (rid: number) => new Set(reps.get(rid)!.items)

  for (const r of rels) {
    if (r.op === null) continue
    let child = r.r1, par = r.r2
    const u = usage.get(r.id)
    if (u) {
      const cg = groupsOfDef(u.child), pg = groupsOfDef(u.parent)
      if (cg.has(find(r.r2)) && pg.has(find(r.r1)) && !(cg.has(find(r.r1)) && pg.has(find(r.r2)))) { child = r.r2; par = r.r1 }
    }
    const label = `assembly relationship #${r.id}`
    try {
      const op = r.op
      let m: Mat
      if (E.has(op, 'ITEM_DEFINED_TRANSFORMATION')) {
        usedIdt.add(op)
        const idt = E.part(op, 'ITEM_DEFINED_TRANSFORMATION')
        let i1 = ref(idt.args[2], `ITEM_DEFINED_TRANSFORMATION #${op}`), i2 = ref(idt.args[3], `ITEM_DEFINED_TRANSFORMATION #${op}`)
        usedPlacements.add(i1); usedPlacements.add(i2)
        // transform_item_1 belongs to rep_1 and item_2 to rep_2; accept files that list them the other way
        const ic = itemsOf(child), ip = itemsOf(par)
        const r1IsChild = child === r.r1
        let itemChild = r1IsChild ? i1 : i2, itemPar = r1IsChild ? i2 : i1
        if (!ic.has(itemChild) && !ip.has(itemPar) && ic.has(itemPar) && ip.has(itemChild)) [itemChild, itemPar] = [itemPar, itemChild]
        ;[i1, i2] = [itemChild, itemPar]
        const mc = placementMat(E, i1, repUnit(child).toInch, op)
        const mp = placementMat(E, i2, repUnit(par).toInch, op)
        m = compose(mp, invertRigid(mc))
      } else {
        m = ctoMat(E, op, repUnit(par).toInch)
      }
      edges.push({ child: find(child), parent: find(par), m, label })
    } catch (e) {
      edges.push({ child: find(child), parent: find(par), m: null, err: (e as Error).message, label })
    }
  }

  // MAPPED_ITEM: an instance of another representation inside this one
  const solidsOfGroup = new Map<number, { solid: number; rep: number }[]>()
  for (const rep of reps.values()) {
    for (const it of rep.items) {
      const ps = E.map.get(it)
      if (!ps) { errors.push(`Representation #${rep.id} lists item #${it}, which is missing from the file.`); continue }
      if (ps.some((p) => p.name === 'MANIFOLD_SOLID_BREP')) {
        const g = find(rep.id)
        const list = solidsOfGroup.get(g) ?? []
        if (!list.some((x) => x.solid === it)) list.push({ solid: it, rep: rep.id })
        solidsOfGroup.set(g, list)
      }
      const mi = ps.find((p) => p.name === 'MAPPED_ITEM')
      if (mi) {
        const label = `MAPPED_ITEM #${it}`
        try {
          const mapId = ref(mi.args[1], label)
          const map = E.part(mapId, 'REPRESENTATION_MAP', it)
          const origin = ref(map.args[0], `REPRESENTATION_MAP #${mapId}`)
          const mapped = ref(map.args[1], `REPRESENTATION_MAP #${mapId}`)
          if (!reps.has(mapped)) throw new Refusal(`REPRESENTATION_MAP #${mapId} maps #${mapped}, which is not a representation`)
          const target = ref(mi.args[2], label)
          usedPlacements.add(origin); usedPlacements.add(target)
          const mo = placementMat(E, origin, repUnit(mapped).toInch, mapId)
          const mt = E.has(target, 'AXIS2_PLACEMENT_3D') ? placementMat(E, target, repUnit(rep.id).toInch, it) : ctoMat(E, target, repUnit(rep.id).toInch)
          edges.push({ child: find(mapped), parent: find(rep.id), m: compose(mt, invertRigid(mo)), label })
        } catch (e) {
          edges.push({ child: -1, parent: find(rep.id), m: null, err: (e as Error).message, label })
        }
      }
    }
  }

  for (const e of edges) if (e.err) errors.push(`Cannot place the parts of ${e.label}: ${e.err}.`)

  // solids not in any representation
  const inRep = new Set<number>()
  for (const l of solidsOfGroup.values()) for (const s of l) inRep.add(s.solid)
  const orphans: number[] = []
  for (const [id, ps] of E.map) if (ps.some((p) => p.name === 'MANIFOLD_SOLID_BREP') && !inRep.has(id)) orphans.push(id)

  // unused transforms: the file says how parts are placed but nothing applies it
  for (const [id, ps] of E.map)
    if (ps.some((p) => p.name === 'ITEM_DEFINED_TRANSFORMATION') && !usedIdt.has(id))
      errors.push(`ITEM_DEFINED_TRANSFORMATION #${id} is not used by any assembly relationship, so it is unclear where the parts belong.`)

  // walk from the roots down
  const children = new Map<number, Edge[]>()
  const hasParent = new Set<number>()
  for (const e of edges) {
    if (!e.m || e.child < 0) continue
    children.set(e.parent, [...(children.get(e.parent) ?? []), e])
    hasParent.add(e.child)
  }
  const instances: Instance[] = []
  const groups = new Set([...reps.keys()].map(find))
  const reached = new Set<number>()
  const walk = (g: number, m: Mat, stack: number[]) => {
    if (stack.includes(g)) { errors.push(`The assembly structure is circular (representation #${g} contains itself).`); return }
    if (stack.length > 32) { errors.push('The assembly is nested more than 32 levels deep.'); return }
    reached.add(g)
    for (const s of solidsOfGroup.get(g) ?? []) {
      try {
        instances.push({ solid: s.solid, m, unit: repUnit(s.rep), rep: s.rep })
      } catch (e) {
        errors.push(`${solidLabel(E, s.solid)}: ${(e as Error).message}.`)
      }
    }
    for (const e of children.get(g) ?? []) walk(e.child, compose(m, e.m!), [...stack, g])
  }
  for (const g of [...groups].sort((a, b) => a - b)) if (!hasParent.has(g)) walk(g, IDENTITY, [])
  for (const g of groups)
    if (!reached.has(g) && solidsOfGroup.get(g)?.length) errors.push(`The assembly structure is circular around representation #${g}.`)

  if (orphans.length) {
    const units = new Map<string, Unit>()
    for (const r of reps.values()) {
      if (r.ctx === null) continue
      try { const u = repUnit(r.id); units.set(`${u.toInch}`, u) } catch { /* reported where used */ }
    }
    for (const id of orphans) {
      if (units.size === 1) instances.push({ solid: id, m: IDENTITY, unit: [...units.values()][0], rep: -1 })
      else errors.push(`${solidLabel(E, id)} is not part of any shape representation${units.size ? ' and the file declares several length units' : ' and no length unit is declared'}, so its size is unknown.`)
    }
  }

  // placement markers that no transform uses: harmless for one part, ambiguous for several
  if (instances.length > 1) {
    for (const rep of reps.values()) {
      for (const it of rep.items) {
        if (usedPlacements.has(it) || !E.has(it, 'AXIS2_PLACEMENT_3D')) continue
        let m: Mat
        try { m = placementMat(E, it, repUnit(rep.id).toInch) } catch { continue }
        if (!isIdentity(m, 1e-9))
          errors.push(`Representation #${rep.id} has a placement #${it} away from the origin that no assembly transform uses; with several parts it is unclear whether the parts should be moved by it.`)
      }
    }
  }
  void warnings
  return instances
}

function solidLabel(E: Ents, id: number): string {
  const p = E.map.get(id)?.find((q) => q.name === 'MANIFOLD_SOLID_BREP')
  const n = p && typeof p.args[0] === 'string' && p.args[0].trim() ? p.args[0].trim() : ''
  return n ? `${n} (#${id})` : `Solid #${id}`
}

// =====================================================================================================
// faces and surfaces

interface FaceRef { face: number; flip: boolean }

function shellFaces(E: Ents, msb: number): FaceRef[] {
  const p = E.part(msb, 'MANIFOLD_SOLID_BREP')
  let shellId = ref(p.args[1], `MANIFOLD_SOLID_BREP #${msb}`)
  let flipAll = false
  const oc = E.map.get(shellId)?.find((q) => q.name === 'ORIENTED_CLOSED_SHELL')
  if (oc) {
    flipAll = !flag(oc.args[3], `ORIENTED_CLOSED_SHELL #${shellId}`)
    shellId = ref(oc.args[2], `ORIENTED_CLOSED_SHELL #${shellId}`)
  }
  const ps = E.parts(shellId, msb)
  const sh = ps.find((q) => q.name === 'CLOSED_SHELL')
  if (!sh) {
    if (ps.some((q) => q.name === 'OPEN_SHELL')) throw new Refusal(`its shell #${shellId} is an OPEN_SHELL (not a closed solid)`)
    throw new Refusal(`its shell #${shellId} is a ${E.type(shellId)}, not a CLOSED_SHELL`)
  }
  const out: FaceRef[] = []
  for (const f of refs(sh.args[1], `CLOSED_SHELL #${shellId}`)) {
    const of = E.map.get(f)?.find((q) => q.name === 'ORIENTED_FACE')
    if (of) out.push({ face: ref(of.args[2], `ORIENTED_FACE #${f}`), flip: flipAll !== !flag(of.args[3], `ORIENTED_FACE #${f}`) })
    else out.push({ face: f, flip: flipAll })
  }
  if (!out.length) throw new Refusal(`its shell #${shellId} has no faces`)
  return out
}

type Surf =
  | { k: 'plane'; n: P3; p: P3 }
  | { k: 'axis'; d: P3; cyl?: { p: P3; r: number } } // vertical-wall candidates: cylinder axis, extrusion direction, spline ruling
  | { k: 'bad'; why: string }

interface FaceInfo { id: number; surf: Surf; surfId: number; sense: 1 | -1; bounds: number[] }

function faceInfo(E: Ents, fr: FaceRef, m: Mat, unit: number): FaceInfo {
  const ps = E.parts(fr.face)
  const f = ps.find((q) => q.name === 'ADVANCED_FACE' || q.name === 'FACE_SURFACE')
  if (!f) throw new Refusal(`face #${fr.face} is a ${E.type(fr.face)}, which is not supported`)
  const same = flag(f.args[3], `face #${fr.face}`)
  const sense: 1 | -1 = same !== fr.flip ? 1 : -1
  const sid = ref(f.args[2], `face #${fr.face}`)
  return { id: fr.face, surf: surface(E, sid, m, unit, 0), surfId: sid, sense, bounds: refs(f.args[1], `face #${fr.face}`) }
}

function surface(E: Ents, sid: number, m: Mat, unit: number, depth: number): Surf {
  const ps = E.parts(sid)
  const names = ps.map((p) => p.name)
  const p0 = ps[0]
  if (p0.name === 'PLANE') {
    const pl = placementMat(E, ref(p0.args[1], `PLANE #${sid}`), unit, sid)
    const mm = compose(m, pl)
    return { k: 'plane', n: [mm.r[2], mm.r[5], mm.r[8]], p: mm.t }
  }
  if (p0.name === 'CYLINDRICAL_SURFACE') {
    const pl = compose(m, placementMat(E, ref(p0.args[1], `CYLINDRICAL_SURFACE #${sid}`), unit, sid))
    const r = num(p0.args[2], `CYLINDRICAL_SURFACE #${sid}`) * unit
    return { k: 'axis', d: [pl.r[2], pl.r[5], pl.r[8]], cyl: { p: pl.t, r } }
  }
  if (p0.name === 'SURFACE_OF_LINEAR_EXTRUSION') {
    const vec = E.part(ref(p0.args[2], `SURFACE_OF_LINEAR_EXTRUSION #${sid}`), 'VECTOR', sid)
    const d = direction(E, ref(vec.args[1], `VECTOR in #${sid}`), sid)
    return { k: 'axis', d: norm3(applyDir(m, d))! }
  }
  if (p0.name === 'RECTANGULAR_TRIMMED_SURFACE' && depth < 4) return surface(E, ref(p0.args[1], `#${sid}`), m, unit, depth + 1)
  if (names.some((n) => n.startsWith('B_SPLINE_SURFACE') || n === 'BEZIER_SURFACE' || n === 'UNIFORM_SURFACE' || n === 'QUASI_UNIFORM_SURFACE'))
    return splineSurface(E, sid, ps, m, unit)
  const what: Record<string, string> = {
    CONICAL_SURFACE: 'a cone (tapered wall)', SPHERICAL_SURFACE: 'a sphere', TOROIDAL_SURFACE: 'a torus (rounded edge)',
    DEGENERATE_TOROIDAL_SURFACE: 'a torus (rounded edge)', SURFACE_OF_REVOLUTION: 'a surface of revolution',
    OFFSET_SURFACE: 'an offset surface',
  }
  return { k: 'bad', why: `${what[p0.name] ?? `an unsupported surface type ${names.join('+')}`}` }
}

function splineSurface(E: Ents, sid: number, ps: Part[], m: Mat, unit: number): Surf {
  const simple = ps.length === 1
  const bs = simple ? ps[0] : ps.find((p) => p.name === 'B_SPLINE_SURFACE')
  if (!bs) return { k: 'bad', why: 'a B-spline surface that could not be read' }
  const a = simple ? bs.args.slice(1) : bs.args
  const grid = a[2]
  if (!Array.isArray(grid) || !grid.every(Array.isArray)) return { k: 'bad', why: 'a B-spline surface without a control net' }
  const P = (grid as Val[][]).map((row) => row.map((r) => {
    const q = point(E, ref(r, `B-spline surface #${sid}`), sid)
    return apply(m, [q[0] * unit, q[1] * unit, q[2] * unit])
  }))
  const rat = ps.find((p) => p.name === 'RATIONAL_B_SPLINE_SURFACE')
  const W = rat && Array.isArray(rat.args[0]) ? (rat.args[0] as Val[][]).map((row) => nums(row, `weights of #${sid}`)) : null
  // ruled along the second index (rows) or the first (columns)?
  const ruled = (get: (i: number, j: number) => P3, wget: (i: number, j: number) => number, ni: number, nj: number): P3 | null => {
    let d: P3 | null = null
    for (let i = 0; i < ni && !d; i++) for (let j = 1; j < nj && !d; j++) {
      const df = sub3(get(i, j), get(i, 0))
      if (len3(df) > 1e-6) d = norm3(df)
    }
    if (!d) return null
    for (let i = 0; i < ni; i++) for (let j = 1; j < nj; j++) {
      const df = sub3(get(i, j), get(i, 0))
      if (len3(cross3(df, d)) > 1e-7) return null
      if (Math.abs(wget(i, j) / wget(i, 0) - wget(0, j) / wget(0, 0)) > 1e-9) return null
    }
    return d
  }
  const ni = P.length, nj = P[0]?.length ?? 0
  const w = (i: number, j: number) => (W ? W[i][j] : 1)
  const d = ruled((i, j) => P[i][j], w, ni, nj) ?? ruled((i, j) => P[j][i], (i, j) => w(j, i), nj, ni)
  if (!d) return { k: 'bad', why: 'a free-form (B-spline) surface that is not a straight vertical wall' }
  return { k: 'axis', d }
}

const parallel = (a: P3, b: P3) => len3(cross3(a, b)) < ANGLE_TOL
const perpendicular = (a: P3, b: P3) => Math.abs(dot3(a, b)) < ANGLE_TOL

/** Is the set of faces 2.5D along direction d, and does any face look down from above the bottom? */
function fitsDirection(faces: FaceInfo[][], d: P3): { ok: boolean; underside: boolean; span: number } {
  let ok = true, underside = false, span = 0
  for (const fs of faces) {
    let lo = Infinity, hi = -Infinity
    let bottom = Infinity
    const downs: number[] = []
    for (const f of fs) {
      const s = f.surf
      if (s.k === 'bad') { ok = false; continue }
      if (s.k === 'axis') { if (!parallel(s.d, d)) ok = false; continue }
      const n: P3 = [s.n[0] * f.sense, s.n[1] * f.sense, s.n[2] * f.sense]
      if (parallel(n, d)) {
        const lv = dot3(s.p, d)
        lo = Math.min(lo, lv); hi = Math.max(hi, lv)
        if (dot3(n, d) < 0) { downs.push(lv); bottom = Math.min(bottom, lv) }
      } else if (!perpendicular(n, d)) ok = false
    }
    if (downs.some((lv) => lv > bottom + PLANE_TOL)) underside = true
    if (hi > lo) span = Math.max(span, hi - lo)
  }
  return { ok, underside, span }
}

// =====================================================================================================
// edges -> exact 2D segments

interface EdgeGeom { segs: Seg[]; a: P3; b: P3; va: number; vb: number; zmin: number; zmax: number }

class SolidReader {
  edgeCache = new Map<number, EdgeGeom>()
  vertexCache = new Map<number, P3>()
  constructor(readonly E: Ents, readonly m: Mat, readonly unit: number) {}

  pt(id: number, from?: number): P3 {
    const q = point(this.E, id, from)
    return apply(this.m, [q[0] * this.unit, q[1] * this.unit, q[2] * this.unit])
  }
  vertex(id: number, from: number): P3 {
    let p = this.vertexCache.get(id)
    if (!p) {
      const vp = this.E.part(id, 'VERTEX_POINT', from)
      p = this.pt(ref(vp.args[1], `VERTEX_POINT #${id}`), id)
      this.vertexCache.set(id, p)
    }
    return p
  }
  frame(placementId: number, from: number): Mat {
    return compose(this.m, placementMat(this.E, placementId, this.unit, from))
  }

  edge(eid: number, from: number): EdgeGeom {
    const c = this.edgeCache.get(eid)
    if (c) return c
    const E = this.E
    const ec = E.part(eid, 'EDGE_CURVE', from)
    const va = ref(ec.args[1], `EDGE_CURVE #${eid}`), vb = ref(ec.args[2], `EDGE_CURVE #${eid}`)
    const a = this.vertex(va, eid), b = this.vertex(vb, eid)
    let sense = flag(ec.args[4], `EDGE_CURVE #${eid}`)
    // through surface curves and trimmed curves to the basis curve
    let cid = ref(ec.args[3], `EDGE_CURVE #${eid}`)
    for (let guard = 0; ; guard++) {
      if (guard > 8) throw new Refusal(`edge #${eid}: curve #${cid} is nested too deeply`)
      const ps = E.parts(cid, eid)
      const sc = ps.find((p) => ['SURFACE_CURVE', 'SEAM_CURVE', 'INTERSECTION_CURVE', 'BOUNDED_SURFACE_CURVE'].includes(p.name))
      if (sc) {
        if (!isRef(sc.args[1])) throw new Refusal(`edge #${eid}: ${sc.name} #${cid} has no 3D curve`)
        cid = sc.args[1].ref
        continue
      }
      const tc = ps.find((p) => p.name === 'TRIMMED_CURVE')
      if (tc) {
        if (!flag(tc.args[4], `TRIMMED_CURVE #${cid}`)) sense = !sense
        cid = ref(tc.args[1], `TRIMMED_CURVE #${cid}`)
        continue
      }
      break
    }
    const g = this.curve(eid, cid, a, b, va, vb, sense)
    this.edgeCache.set(eid, g)
    return g
  }

  curve(eid: number, cid: number, a: P3, b: P3, va: number, vb: number, sense: boolean): EdgeGeom {
    const E = this.E
    const ps = E.parts(cid, eid)
    const names = ps.map((p) => p.name)
    const p0 = ps[0]
    const sameVertex = va === vb || dist3(a, b) < 1e-9
    const base = { a, b, va, vb }
    const xy = (p: P3): V => v(p[0], p[1])
    const where = `edge #${eid} (${names.join('+')} #${cid})`

    if (p0.name === 'LINE' && ps.length === 1) {
      const pnt = this.pt(ref(p0.args[1], `LINE #${cid}`), cid)
      const vec = E.part(ref(p0.args[2], `LINE #${cid}`), 'VECTOR', cid)
      const d = norm3(applyDir(this.m, direction(E, ref(vec.args[1], `VECTOR in #${cid}`), cid)))!
      for (const q of [a, b]) {
        const off = len3(cross3(sub3(q, pnt), d))
        if (off > ON_CURVE) throw new Refusal(`${where}: a vertex lies ${off.toExponential(2)} in off its line`)
      }
      const segs: Seg[] = Math.hypot(a[0] - b[0], a[1] - b[1]) < LOOP_GAP && Math.abs(a[2] - b[2]) < LOOP_GAP
        ? [] : [{ kind: 'line', a: xy(a), b: xy(b) }]
      return { ...base, segs, zmin: Math.min(a[2], b[2]), zmax: Math.max(a[2], b[2]) }
    }

    if ((p0.name === 'CIRCLE' || p0.name === 'ELLIPSE') && ps.length === 1) {
      const fr = this.frame(ref(p0.args[1], `${p0.name} #${cid}`), cid)
      const X: P3 = [fr.r[0], fr.r[3], fr.r[6]], Y: P3 = [fr.r[1], fr.r[4], fr.r[7]]
      const N = cross3(X, Y)
      const c = fr.t
      const ra = num(p0.args[2], `${p0.name} #${cid}`) * this.unit
      const rb = p0.name === 'ELLIPSE' ? num(p0.args[3], `ELLIPSE #${cid}`) * this.unit : ra
      if (!(ra > 0) || !(rb > 0)) throw new Refusal(`${where}: radius must be positive`)
      const zr = { zmin: Math.min(a[2], b[2], c[2]), zmax: Math.max(a[2], b[2], c[2]) }
      if (!parallel(N, [0, 0, 1])) {
        // a circle standing up: only allowed on walls (never part of a flat face loop); report if it is used
        return { ...base, segs: [], zmin: -Infinity, zmax: Infinity }
      }
      const ccwParam = N[2] > 0
      if (Math.abs(ra - rb) <= 1e-12 * Math.max(ra, rb)) {
        const r = (ra + rb) / 2
        for (const q of [a, b]) {
          const off = Math.abs(Math.hypot(q[0] - c[0], q[1] - c[1]) - r)
          if (off > ON_CURVE) throw new Refusal(`${where}: a vertex lies ${off.toExponential(2)} in off its circle`)
        }
        const ccw = sense ? ccwParam : !ccwParam
        const arc: Arc = { kind: 'arc', a: xy(a), b: sameVertex ? xy(a) : xy(b), c: xy(c), r, ccw }
        if (!sameVertex && Math.hypot(a[0] - b[0], a[1] - b[1]) < LOOP_GAP) {
          // nearly closed: either a full circle with two vertices or a vanishing arc
          const a0 = Math.atan2(a[1] - c[1], a[0] - c[0]), a1 = Math.atan2(b[1] - c[1], b[0] - c[0])
          const sw = ((((ccw ? a1 - a0 : a0 - a1) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI))
          return { ...base, segs: sw > Math.PI ? [{ ...arc, b: arc.a }] : [], ...zr }
        }
        return { ...base, segs: [arc], ...zr }
      }
      // true ellipse: parameter of each vertex
      const par = (q: P3) => {
        const d = sub3(q, c)
        const t = Math.atan2(dot3(d, Y) / rb, dot3(d, X) / ra)
        const e: P3 = [c[0] + ra * Math.cos(t) * X[0] + rb * Math.sin(t) * Y[0], c[1] + ra * Math.cos(t) * X[1] + rb * Math.sin(t) * Y[1], c[2]]
        const off = Math.hypot(e[0] - q[0], e[1] - q[1])
        if (off > ON_CURVE) throw new Refusal(`${where}: a vertex lies ${off.toExponential(2)} in off its ellipse`)
        return t
      }
      const [p, q] = sense ? [a, b] : [b, a]
      const tp = par(p)
      let tq = sameVertex ? tp + 2 * Math.PI : par(q)
      while (tq <= tp) tq += 2 * Math.PI
      const pieces = ellipsePieces(c, X, Y, ra, rb, tp, tq)
      return { ...base, segs: this.piecesToSegs(pieces, sense, a, b), ...zr }
    }

    // B-splines of every kind, and polylines (as degree-1 B-splines)
    const bsp = this.bspline(cid, ps)
    if (bsp) {
      let pieces: Bez[]
      try {
        pieces = bsplineToBezier(bsp.degree, bsp.ctrl, bsp.knots)
        checkWeights(pieces)
      } catch (e) {
        if (e instanceof CurveError) throw new Refusal(`${where}: the curve ${e.message}`)
        throw e
      }
      let zmin = Infinity, zmax = -Infinity
      for (const pc of pieces) for (const h of pc.p) { zmin = Math.min(zmin, h[2] / h[3]); zmax = Math.max(zmax, h[2] / h[3]) }
      const [p, q] = sense ? [a, b] : [b, a]
      const t0 = pieces[0].t0, t1 = pieces[pieces.length - 1].t1
      const cp = closestParam(pieces, p, false)
      const cq = closestParam(pieces, q, true)
      for (const cc of [cp, cq]) if (cc.d > ON_CURVE) throw new Refusal(`${where}: a vertex lies ${cc.d.toExponential(2)} in off its curve`)
      const closed = dist3(evalAt(pieces, t0), evalAt(pieces, t1)) <= ON_CURVE
      let ranges: [number, number][]
      const tiny = 1e-12 * Math.max(1, Math.abs(t1 - t0))
      if (sameVertex) {
        if (!closed) throw new Refusal(`${where}: the edge starts and ends at the same vertex but its curve is open`)
        ranges = cp.t <= t0 + tiny || cp.t >= t1 - tiny ? [[t0, t1]] : [[cp.t, t1], [t0, cp.t]]
      } else if (cp.t < cq.t - tiny) {
        ranges = [[cp.t, cq.t]]
      } else if (closed) {
        ranges = [[cp.t, t1], [t0, cq.t]]
      } else {
        throw new Refusal(`${where}: the edge runs against its curve's direction`)
      }
      const sub = ranges.flatMap(([lo, hi]) => (hi - lo > tiny ? restrict(pieces, lo, hi) : []))
      return { ...base, segs: this.piecesToSegs(sub, sense, a, b), zmin, zmax }
    }

    if (names.includes('PCURVE') || names.includes('DEGENERATE_PCURVE'))
      throw new Refusal(`${where}: the edge is defined only in a surface's parameter space, which cannot be represented exactly`)
    throw new Refusal(`${where}: the curve type ${names.join('+')} cannot be represented exactly`)
  }

  /** Control points (world, homogeneous), degree and full knot vector of any B-spline form, or null. */
  bspline(cid: number, ps: Part[]): { degree: number; ctrl: H[]; knots: number[] } | null {
    const E = this.E
    const names = ps.map((p) => p.name)
    const ctx = `B-spline #${cid}`
    if (names.length === 1 && names[0] === 'POLYLINE') {
      const pts = refs(ps[0].args[1], `POLYLINE #${cid}`).map((r) => this.pt(r, cid))
      if (pts.length < 2) throw new Refusal(`POLYLINE #${cid} has fewer than 2 points`)
      const n = pts.length
      const knots = [0, ...Array.from({ length: n }, (_, i) => i), n - 1]
      return { degree: 1, ctrl: toH(pts, null), knots }
    }
    const kinds = ['B_SPLINE_CURVE_WITH_KNOTS', 'B_SPLINE_CURVE', 'BEZIER_CURVE', 'UNIFORM_CURVE', 'QUASI_UNIFORM_CURVE', 'RATIONAL_B_SPLINE_CURVE']
    if (!names.some((n) => kinds.includes(n))) return null
    const simple = ps.length === 1
    let core: Val[]
    if (simple) core = ps[0].args.slice(1)
    else {
      const b = ps.find((p) => p.name === 'B_SPLINE_CURVE')
      if (!b) throw new Refusal(`${ctx}: complex entity without B_SPLINE_CURVE`)
      core = b.args
    }
    const degree = num(core[0], ctx)
    const ctrlPts = refs(core[1], ctx).map((r) => this.pt(r, cid))
    const n = ctrlPts.length
    let weights: number[] | null = null
    const rat = ps.find((p) => p.name === 'RATIONAL_B_SPLINE_CURVE')
    if (rat) {
      weights = nums(rat.args[simple ? 1 : 0], ctx)
      if (weights.length !== n) throw new Refusal(`${ctx}: ${weights.length} weights for ${n} control points`)
    }
    if (simple && names[0] === 'RATIONAL_B_SPLINE_CURVE') throw new Refusal(`${ctx}: rational B-spline without a knot vector`)
    let knots: number[]
    const p = degree
    const wk = ps.find((q) => q.name === 'B_SPLINE_CURVE_WITH_KNOTS')
    if (wk) {
      const ka = simple ? wk.args.slice(6) : wk.args
      const mults = nums(ka[0], ctx), kv = nums(ka[1], ctx)
      if (mults.length !== kv.length) throw new Refusal(`${ctx}: knot multiplicities and knots differ in length`)
      knots = []
      mults.forEach((mu, i) => { for (let j = 0; j < mu; j++) knots.push(kv[i]) })
    } else if (names.includes('BEZIER_CURVE')) {
      const segs = (n - 1) / p
      if (!Number.isInteger(segs) || segs < 1) throw new Refusal(`${ctx}: ${n} control points do not form Bezier pieces of degree ${p}`)
      knots = []
      for (let s = 0; s <= segs; s++) for (let j = 0; j < (s === 0 || s === segs ? p + 1 : p); j++) knots.push(s)
    } else if (names.includes('UNIFORM_CURVE')) {
      knots = Array.from({ length: n + p + 1 }, (_, i) => i - p)
    } else if (names.includes('QUASI_UNIFORM_CURVE')) {
      const inner = n - p - 1
      if (inner < 0) throw new Refusal(`${ctx}: too few control points`)
      knots = [...Array(p + 1).fill(0), ...Array.from({ length: inner }, (_, i) => i + 1), ...Array(p + 1).fill(inner + 1)]
    } else throw new Refusal(`${ctx}: no knot vector`)
    void E
    return { degree, ctrl: toH(ctrlPts, weights), knots }
  }

  /** Pieces (in curve direction) -> segments in edge direction, ends snapped to the vertices. */
  piecesToSegs(pieces: Bez[], sense: boolean, a: P3, b: P3): Seg[] {
    const segs: Seg[] = []
    let run: P3[] = []
    const flush = () => {
      if (run.length < 2) { run = []; return }
      const pts = thin(run, THIN_DIST)
      for (let i = 0; i + 1 < pts.length; i++) segs.push({ kind: 'line', a: v(pts[i][0], pts[i][1]), b: v(pts[i + 1][0], pts[i + 1][1]) })
      run = []
    }
    for (const pc of pieces) {
      const arc = bezAsArc(pc)
      if (arc) {
        flush()
        const last = segs[segs.length - 1]
        const s: Arc = { kind: 'arc', a: v(arc.a[0], arc.a[1]), b: v(arc.b[0], arc.b[1]), c: v(arc.c[0], arc.c[1]), r: arc.r, ccw: arc.ccw }
        if (last && last.kind === 'arc' && last.ccw === s.ccw && Math.hypot(last.c.x - s.c.x, last.c.y - s.c.y) < 1e-9 && Math.abs(last.r - s.r) < 1e-9) {
          segs[segs.length - 1] = { ...last, b: s.b }
        } else segs.push(s)
        continue
      }
      if (!run.length) run = flatten([pc], FLAT_TOL)
      else flatten([pc], FLAT_TOL, run) // continues from the previous piece's end point
    }
    flush()
    let out = sense ? segs : segs.map(reverseSeg).reverse()
    if (!out.length) return out
    // snap the ends to the vertices (the curve passes within ON_CURVE of them)
    const A = v(a[0], a[1]), B = v(b[0], b[1])
    out = out.slice()
    out[0] = { ...out[0], a: A }
    out[out.length - 1] = { ...out[out.length - 1], b: B }
    // drop pieces made degenerate by snapping
    return out.filter((s) => s.kind === 'arc' || Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) > 1e-9)
  }
}

// =====================================================================================================
// solids

interface SolidOut { solid: StepSolid; errors: string[]; thickness: number; zBot: number; bottoms: PlanarFace[]; label: string }

function readSolid(E: Ents, inst: Instance, m: Mat, name: string, label: string): SolidOut {
  const errors: string[] = []
  const R = new SolidReader(E, m, inst.unit.toInch)
  const faceRefs = shellFaces(E, inst.solid)
  const mirrored = det(m) < 0
  const faces: PlanarFace[] = []
  const uses = new Map<number, { f: number; r: number }>()
  let volume = 0

  for (const fr of faceRefs) {
    let info: FaceInfo
    try {
      info = faceInfo(E, fr, m, inst.unit.toInch)
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      errors.push(e.message)
      continue
    }
    const s = info.surf
    let horizontal: { nz: 1 | -1; z: number } | null = null
    if (s.k === 'bad') {
      errors.push(`face #${info.id} is ${s.why} (surface #${info.surfId}); only flat faces parallel to the sheet and vertical walls can be cut`)
    } else if (s.k === 'axis') {
      if (!parallel(s.d, [0, 0, 1])) {
        const ang = (Math.acos(Math.min(1, Math.abs(s.d[2]))) * 180) / Math.PI
        errors.push(`face #${info.id} (${E.type(info.surfId)} #${info.surfId}) is a wall tilted ${ang.toFixed(3)} degrees from vertical; only vertical walls can be cut`)
      }
    } else {
      const n: P3 = [s.n[0] * info.sense, s.n[1] * info.sense, s.n[2] * info.sense]
      if (parallel(n, [0, 0, 1])) horizontal = { nz: n[2] > 0 ? 1 : -1, z: s.p[2] }
      else if (!perpendicular(n, [0, 0, 1])) {
        const ang = (Math.acos(Math.min(1, Math.abs(n[2]))) * 180) / Math.PI
        errors.push(`face #${info.id} is a sloped plane (PLANE #${info.surfId}, ${ang.toFixed(3)} degrees from flat); only flat faces parallel to the sheet and vertical walls can be cut`)
      }
    }
    // vertices of plane and cylinder faces must lie on their surface (a "vertical" wall really is vertical)
    if (!horizontal && (s.k === 'plane' || (s.k === 'axis' && s.cyl))) {
      try {
        const off = surfaceOffset(E, R, info, s)
        if (off > ON_CURVE) errors.push(`face #${info.id}: a vertex lies ${off.toExponential(2)} in off its surface #${info.surfId} (the geometry is inconsistent)`)
      } catch (e) {
        if (!(e instanceof Refusal)) throw e
        errors.push(e.message)
      }
    }
    // loops: record edge use for every face; build exact geometry for flat faces
    const loops: Loop[] = []
    let outerIdx = -1
    try {
      for (const bid of info.bounds) {
        const bp = E.parts(bid, info.id)
        const bound = bp.find((q) => q.name === 'FACE_OUTER_BOUND' || q.name === 'FACE_BOUND')
        if (!bound) throw new Refusal(`face #${info.id}: bound #${bid} is a ${E.type(bid)}`)
        const bOr = flag(bound.args[2], `face bound #${bid}`)
        const lid = ref(bound.args[1], `face bound #${bid}`)
        const lp = E.parts(lid, bid)
        const el = lp.find((q) => q.name === 'EDGE_LOOP')
        if (!el) {
          if (lp.some((q) => q.name === 'VERTEX_LOOP')) throw new Refusal(`face #${info.id} has a single-vertex loop #${lid} (a point, as at the tip of a cone)`)
          if (lp.some((q) => q.name === 'POLY_LOOP')) throw new Refusal(`face #${info.id} uses a POLY_LOOP #${lid} (faceted geometry)`)
          throw new Refusal(`face #${info.id}: loop #${lid} is a ${E.type(lid)}`)
        }
        const oes = refs(el.args[1], `EDGE_LOOP #${lid}`)
        if (!oes.length) throw new Refusal(`face #${info.id}: loop #${lid} has no edges`)
        const fwdLoop = bOr !== fr.flip
        const parts: { eid: number; fwd: boolean }[] = []
        for (const oeId of oes) {
          const oe = E.part(oeId, 'ORIENTED_EDGE', lid)
          const eid = ref(oe.args[3], `ORIENTED_EDGE #${oeId}`)
          const fwd = flag(oe.args[4], `ORIENTED_EDGE #${oeId}`) === fwdLoop
          const u = uses.get(eid) ?? { f: 0, r: 0 }
          if (fwd) u.f++; else u.r++
          uses.set(eid, u)
          parts.push({ eid, fwd })
        }
        if (!fwdLoop) parts.reverse()
        if (!horizontal) continue
        if (bound.name === 'FACE_OUTER_BOUND') outerIdx = loops.length
        const loop: Seg[] = []
        let prevEnd: { p: P3; id: number } | null = null
        let first: { p: P3; id: number } | null = null
        for (const { eid, fwd } of parts) {
          const g = R.edge(eid, lid)
          if (!Number.isFinite(g.zmin)) throw new Refusal(`edge #${eid} of flat face #${info.id} is a circle that does not lie in the face's plane`)
          const dz = Math.max(Math.abs(g.zmin - horizontal.z), Math.abs(g.zmax - horizontal.z))
          if (dz > PLANE_TOL) throw new Refusal(`edge #${eid} of flat face #${info.id} leaves the face's plane by ${dz.toExponential(2)} in`)
          const start = fwd ? { p: g.a, id: g.va } : { p: g.b, id: g.vb }
          const end = fwd ? { p: g.b, id: g.vb } : { p: g.a, id: g.va }
          if (!first) first = start
          if (prevEnd && prevEnd.id !== start.id) {
            const gap = dist3(prevEnd.p, start.p)
            if (gap > LOOP_GAP) throw new Refusal(`face #${info.id}: loop #${lid} has a gap of ${gap.toExponential(2)} in before edge #${eid} near ${fmtV(v(start.p[0], start.p[1]))}`)
          }
          prevEnd = end
          const segs = fwd ? g.segs : g.segs.map(reverseSeg).reverse()
          for (const sg of segs) {
            const last = loop[loop.length - 1]
            loop.push(last ? { ...sg, a: last.b } as Seg : sg)
          }
        }
        if (first && prevEnd && first.id !== prevEnd.id) {
          const gap = dist3(first.p, prevEnd.p)
          if (gap > LOOP_GAP) throw new Refusal(`face #${info.id}: loop #${lid} is not closed (gap ${gap.toExponential(2)} in near ${fmtV(v(first.p[0], first.p[1]))})`)
        }
        if (!loop.length) throw new Refusal(`face #${info.id}: loop #${lid} has zero length`)
        // close exactly
        const l0 = loop[0], ln = loop[loop.length - 1]
        if (loop.length > 1 || l0.kind === 'line') loop[0] = { ...l0, a: ln.b } as Seg
        if (loop.length === 1 && (l0.kind === 'line' || Math.hypot(l0.a.x - l0.b.x, l0.a.y - l0.b.y) > 1e-9))
          throw new Refusal(`face #${info.id}: loop #${lid} is a single segment that does not close`)
        loops.push(mirrored ? reverseLoop(loop) : loop)
      }
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      errors.push(e.message)
      continue
    }
    if (!horizontal) continue
    const fe = checkFace(info.id, horizontal.nz, loops, outerIdx)
    if (fe.length) { errors.push(...fe); continue }
    const region = loops.reduce((t, l) => t + loopArea(l), 0)
    volume += horizontal.z * region
    faces.push({ nz: horizontal.nz, z: horizontal.z, loops, id: info.id })
  }

  // closed, consistently oriented shell
  const open: number[] = [], same: number[] = [], many: number[] = []
  for (const [eid, u] of uses) {
    if (u.f + u.r === 1) open.push(eid)
    else if (u.f + u.r > 2) many.push(eid)
    else if (u.f !== 1) same.push(eid)
  }
  const list = (xs: number[]) => xs.slice(0, 4).map((x) => '#' + x).join(', ') + (xs.length > 4 ? ` and ${xs.length - 4} more` : '')
  if (open.length) errors.push(`the shell is open: edge ${list(open)} belongs to only one face (a face is missing)`)
  if (many.length) errors.push(`the shell is not a simple solid: edge ${list(many)} is shared by more than two faces`)
  if (same.length) errors.push(`neighbouring faces are oriented inconsistently: edge ${list(same)} is used twice in the same direction`)

  const up = faces.filter((f) => f.nz === 1), down = faces.filter((f) => f.nz === -1)
  let thickness = 0, zBot = 0
  let bottoms: PlanarFace[] = []
  if (!errors.length) {
    if (volume < -1e-12) errors.push('the solid is inside out (its faces point inwards)')
    else if (volume <= 1e-12) errors.push('the solid has no volume')
    else if (!up.length || !down.length) errors.push('it has no flat top and bottom faces - is the sheet lying flat (thickness along Z)?')
    else {
      zBot = Math.min(...down.map((f) => f.z))
      const zTop = Math.max(...up.map((f) => f.z))
      thickness = zTop - zBot
      bottoms = down.filter((f) => Math.abs(f.z - zBot) <= PLANE_TOL)
      const high = down.filter((f) => f.z > zBot + PLANE_TOL)
      if (high.length)
        errors.push(`face${high.length > 1 ? 's' : ''} ${list(high.map((f) => f.id!))} face${high.length > 1 ? '' : 's'} downwards ${fmt(high[0].z - zBot)} in above the bottom (an underside pocket or undercut); only features open from the top can be cut, and the file is never flipped automatically`)
    }
  }
  return {
    solid: { name, faces, otherFaces: 0, id: inst.solid, mirrored: mirrored || undefined },
    errors, thickness, zBot, bottoms, label,
  }
}

/** Largest distance of the face's vertices from its plane or cylinder. */
function surfaceOffset(E: Ents, R: SolidReader, info: FaceInfo, s: Surf): number {
  let worst = 0
  for (const bid of info.bounds) {
    const bound = E.parts(bid, info.id).find((q) => q.name === 'FACE_OUTER_BOUND' || q.name === 'FACE_BOUND')
    if (!bound) continue
    const el = E.parts(ref(bound.args[1], `face bound #${bid}`), bid).find((q) => q.name === 'EDGE_LOOP')
    if (!el) continue
    for (const oeId of refs(el.args[1], 'EDGE_LOOP')) {
      const oe = E.part(oeId, 'ORIENTED_EDGE')
      const ec = E.part(ref(oe.args[3], `ORIENTED_EDGE #${oeId}`), 'EDGE_CURVE', oeId)
      for (const vi of [ec.args[1], ec.args[2]]) {
        const p = R.vertex(ref(vi, 'EDGE_CURVE'), oeId)
        let d = 0
        if (s.k === 'plane') d = Math.abs(dot3(sub3(p, s.p), s.n))
        else if (s.k === 'axis' && s.cyl) d = Math.abs(len3(cross3(sub3(p, s.cyl.p), s.d)) - s.cyl.r)
        worst = Math.max(worst, d)
      }
    }
  }
  return worst
}

function checkFace(fid: number, nz: 1 | -1, loops: Loop[], outerIdx: number): string[] {
  const out: string[] = []
  const areas = loops.map(loopArea)
  const bad = areas.findIndex((a) => Math.abs(a) < 1e-10)
  if (bad >= 0) return [`face #${fid} has a boundary loop with zero area`]
  const contact = findContact(loops)
  if (contact) {
    const [i, j] = contact.loops
    return [i === j
      ? `face #${fid}: a boundary loop crosses or touches itself near ${fmtV(contact.at)}`
      : `face #${fid}: two boundary loops cross or touch near ${fmtV(contact.at)}`]
  }
  let oi = 0
  areas.forEach((a, i) => { if (Math.abs(a) > Math.abs(areas[oi])) oi = i })
  if (outerIdx >= 0 && outerIdx !== oi) out.push(`face #${fid}: the loop marked as the outer bound is not the outermost loop`)
  if (Math.sign(areas[oi]) !== nz) out.push(`face #${fid}: the outer loop winds the wrong way for the face's normal (the face's orientation is contradictory)`)
  for (let i = 0; i < loops.length; i++) {
    if (i === oi) continue
    if (Math.sign(areas[i]) !== -nz) { out.push(`face #${fid}: an inner loop winds the wrong way for the face's normal (the face's orientation is contradictory)`); break }
  }
  if (out.length) return out
  for (let i = 0; i < loops.length; i++) {
    if (i === oi) continue
    const p = insidePoint(loops[i])
    if (!insideLoop(p, loops[oi])) { out.push(`face #${fid}: a hole near ${fmtV(p)} lies outside the face's outline`); break }
    if (loops.some((l, j) => j !== i && j !== oi && insideLoop(p, l))) { out.push(`face #${fid}: a hole near ${fmtV(p)} lies inside another hole`); break }
  }
  const region = areas.reduce((t, a) => t + a, 0)
  if (!out.length && Math.abs(region) < 1e-10) out.push(`face #${fid} has zero area`)
  return out
}

// =====================================================================================================
// model checks

function footprintBox(faces: PlanarFace[]) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const f of faces) for (const l of f.loops) for (const s of l) {
    const b = segBox(s)
    x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1)
  }
  return { x0, y0, x1, y1 }
}

/** Does any of A's bottom region overlap or touch B's? */
function overlaps(A: PlanarFace[], B: PlanarFace[]): boolean {
  for (const fa of A) for (const fb of B) {
    const contact = findContact([...fa.loops, ...fb.loops].map((l) => l))
    // findContact also reports contacts within one face; faces are already known clean, so any contact is between A and B
    if (contact) return true
    // no boundary contact: each outline lies wholly inside or outside the other's region, so testing one
    // boundary point of each outline decides it
    const outerOf = (f: PlanarFace) => f.loops.reduce((b, l) => (Math.abs(loopArea(l)) > Math.abs(loopArea(b)) ? l : b))
    const inRegion = (p: V, f: PlanarFace) => {
      const o = outerOf(f)
      return insideLoop(p, o) && !f.loops.some((l) => l !== o && insideLoop(p, l))
    }
    if (inRegion(outerOf(fa)[0].a, fb) || inRegion(outerOf(fb)[0].a, fa)) return true
  }
  return false
}

// =====================================================================================================

const FORBIDDEN: [RegExp, string][] = [
  [/^FACETED_BREP$/, 'a faceted (polygon mesh) solid'],
  [/^FACETED_BREP_SHAPE_REPRESENTATION$/, 'a faceted (polygon mesh) solid'],
  [/^BREP_WITH_VOIDS$/, 'a solid with internal voids'],
  [/^(TESSELLATED_|TRIANGULATED_|COMPLEX_TRIANGULATED_|CUBIC_BEZIER_TRIANGULATED)/, 'tessellated (mesh) geometry'],
  [/^SHELL_BASED_SURFACE_MODEL$/, 'a surface model (not a closed solid)'],
  [/^MANIFOLD_SURFACE_SHAPE_REPRESENTATION$/, 'a surface model (not a closed solid)'],
  [/^OPEN_SHELL$/, 'an open shell (not a closed solid)'],
]

export function parseStep(text: string): ParsedStep {
  const p21 = readP21(text)
  const errors = [...p21.errors]
  const warnings: string[] = []
  const E = new Ents(p21.ents)

  const forbidden = new Map<string, { ids: number[]; name: string }>()
  for (const [id, ps] of E.map) for (const p of ps) for (const [re, what] of FORBIDDEN) {
    if (!re.test(p.name)) continue
    const f = forbidden.get(what) ?? { ids: [], name: p.name }
    if (!f.ids.includes(id)) f.ids.push(id)
    forbidden.set(what, f)
  }
  for (const [what, f] of forbidden)
    errors.push(`The file contains ${what} (${f.name} #${f.ids[0]}${f.ids.length > 1 ? ` and ${f.ids.length - 1} more` : ''}); only exact closed solids (MANIFOLD_SOLID_BREP) can be cut.`)

  let instances: Instance[] = []
  try {
    instances = findInstances(E, errors, warnings)
  } catch (e) {
    if (!(e instanceof Refusal)) throw e
    errors.push(`${e.message}.`)
  }

  // names: one per instance
  const count = new Map<number, number>()
  for (const i of instances) count.set(i.solid, (count.get(i.solid) ?? 0) + 1)
  const seen = new Map<number, number>()
  const named = instances.map((inst) => {
    const k = (seen.get(inst.solid) ?? 0) + 1
    seen.set(inst.solid, k)
    const p = E.map.get(inst.solid)!.find((q) => q.name === 'MANIFOLD_SOLID_BREP')!
    const base = typeof p.args[0] === 'string' && p.args[0].trim() ? p.args[0].trim() : `Solid #${inst.solid}`
    return { inst, name: count.get(inst.solid)! > 1 && k > 1 ? `${base} (${k})` : base, k: count.get(inst.solid)! > 1 ? k : undefined }
  })

  // orientation: thickness along Z, or a sheet standing on edge turned an exact quarter turn
  let turn: Mat = IDENTITY
  const infos: FaceInfo[][] = []
  for (const { inst } of named) {
    try {
      infos.push(shellFaces(E, inst.solid).map((fr) => faceInfo(E, fr, inst.m, inst.unit.toInch)))
    } catch {
      infos.push([]) // reported when the solid is read
    }
  }
  if (infos.some((l) => l.length)) {
    const fz = fitsDirection(infos, [0, 0, 1])
    if (!(fz.ok && !fz.underside)) {
      const cands: [string, P3][] = [['+X', [1, 0, 0]], ['-X', [-1, 0, 0]], ['+Y', [0, 1, 0]], ['-Y', [0, -1, 0]]]
      const fits = cands.map(([k, d]) => ({ k, f: fitsDirection(infos, d) }))
      // A file that is already 2.5D along Z is turned only when that is clearly a sheet standing on edge:
      // the new thickness is smaller than the old one. It is never flipped over.
      const better = (c: { f: { span: number } }) => !fz.ok || (fz.span > 0 && c.f.span < fz.span - PLANE_TOL)
      const pick = fits.find((c) => c.f.ok && !c.f.underside && better(c)) ?? (!fz.ok ? fits.find((c) => c.f.ok) : undefined)
      if (pick) {
        turn = QUARTER_TO_Z[pick.k]
        warnings.push(`The sheet stands on edge in the file (its thickness runs along ${pick.k[1]}); it was turned an exact quarter turn so the ${pick.k} side faces up.`)
      }
    }
  }

  const solids: StepSolid[] = []
  const outs: SolidOut[] = []
  for (const { inst, name, k } of named) {
    const label = `${name}${name.includes(`#${inst.solid}`) ? '' : ` (#${inst.solid})`}`
    try {
      const o = readSolid(E, inst, compose(turn, inst.m), name, label)
      o.solid.instance = k
      if (o.errors.length) {
        const shown = o.errors.slice(0, MAX_ERRORS_PER_SOLID)
        for (const e of shown) errors.push(`${label}: ${e}.`)
        if (o.errors.length > shown.length) errors.push(`${label}: ${o.errors.length - shown.length} more problems.`)
      }
      solids.push(o.solid)
      if (!o.errors.length) outs.push(o)
    } catch (e) {
      if (!(e instanceof Refusal)) throw e
      errors.push(`${label}: ${e.message}.`)
    }
  }

  if (!instances.length && !errors.length) errors.push('No solid bodies (MANIFOLD_SOLID_BREP) found in this STEP file.')

  // mixed thickness
  if (outs.length > 1) {
    const t0 = outs[0].thickness
    const odd = outs.find((o) => Math.abs(o.thickness - t0) > THICK_TOL)
    if (odd) errors.push(`Parts have different thicknesses (${outs[0].label} is ${fmt(t0)} in, ${odd.label} is ${fmt(odd.thickness)} in); one file must be cut from one sheet thickness.`)
  }
  // duplicate / overlapping solids (seen from above)
  const boxes = outs.map((o) => footprintBox(o.bottoms))
  const order = outs.map((_, i) => i).sort((a, b) => boxes[a].x0 - boxes[b].x0)
  let reported = 0
  for (let ii = 0; ii < order.length && reported < 5; ii++) {
    const i = order[ii]
    for (let jj = ii + 1; jj < order.length && reported < 5; jj++) {
      const j = order[jj]
      if (boxes[j].x0 > boxes[i].x1 + 1e-6) break
      if (boxes[j].y0 > boxes[i].y1 + 1e-6 || boxes[i].y0 > boxes[j].y1 + 1e-6) continue
      if (overlaps(outs[i].bottoms, outs[j].bottoms)) {
        const same = Math.abs(boxes[i].x0 - boxes[j].x0) < 1e-6 && Math.abs(boxes[i].y1 - boxes[j].y1) < 1e-6 && Math.abs(boxes[i].x1 - boxes[j].x1) < 1e-6
        errors.push(`${outs[i].label} and ${outs[j].label} ${same ? 'are duplicates in the same place' : 'overlap or touch'} (seen from above); parts on one sheet must be apart.`)
        reported++
      }
    }
  }

  const units = [...new Set(instances.map((i) => i.unit.name))]
  return {
    unitName: units.length ? units.join(' + ') : 'none',
    toInch: instances[0]?.unit.toInch ?? 1,
    solids,
    warnings,
    errors,
  }
}
