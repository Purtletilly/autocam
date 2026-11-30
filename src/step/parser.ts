// Minimal STEP (AP203/214/242) B-rep reader for flat-sheet parts.
// Reads planar faces whose normal is +/-Z and returns their boundary loops as lines and arcs.
// Everything else (cylinder walls, etc.) is only counted so the UI can warn about unsupported geometry.

import { Loop, Seg, V, v } from '../geom'

type Val = number | string | null | { ref: number } | { en: string } | Val[] | { type: string; args: Val[] }
interface Part { name: string; args: Val[] }

class Reader {
  i = 0
  constructor(readonly s: string) {}
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++ }
  ident(): string {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i, this.i + 80))
    if (!m) throw new Error(`STEP parse error near "${this.s.slice(this.i, this.i + 30)}"`)
    this.i += m[0].length
    return m[0]
  }
  value(): Val {
    this.ws()
    const c = this.s[this.i]
    if (c === '#') {
      this.i++
      const j = this.i
      while (/\d/.test(this.s[this.i])) this.i++
      return { ref: +this.s.slice(j, this.i) }
    }
    if (c === "'") {
      this.i++
      let out = ''
      for (;;) {
        const ch = this.s[this.i++]
        if (ch === undefined) break
        if (ch === "'") {
          if (this.s[this.i] === "'") { out += "'"; this.i++; continue }
          break
        }
        out += ch
      }
      return out
    }
    if (c === '(') {
      this.i++
      const items: Val[] = []
      this.ws()
      if (this.s[this.i] === ')') { this.i++; return items }
      for (;;) {
        items.push(this.value())
        this.ws()
        const d = this.s[this.i++]
        if (d === ')' || d === undefined) break
      }
      return items
    }
    if (c === '.') {
      this.i++
      const j = this.i
      while (this.s[this.i] !== '.') this.i++
      const e = this.s.slice(j, this.i)
      this.i++
      return { en: e }
    }
    if (c === '$' || c === '*') { this.i++; return null }
    const m = /^[-+]?\d+\.?\d*(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i, this.i + 60))
    if (m) { this.i += m[0].length; return parseFloat(m[0]) }
    const name = this.ident()
    this.ws()
    if (this.s[this.i] === '(') return { type: name, args: this.value() as Val[] }
    return name
  }
  entity(): Part[] {
    this.ws()
    if (this.s[this.i] === '(') {
      this.i++
      const parts: Part[] = []
      for (;;) {
        this.ws()
        if (this.s[this.i] === ')') { this.i++; break }
        const name = this.ident()
        this.ws()
        parts.push({ name, args: this.s[this.i] === '(' ? (this.value() as Val[]) : [] })
      }
      return parts
    }
    const name = this.ident()
    this.ws()
    return [{ name, args: this.s[this.i] === '(' ? (this.value() as Val[]) : [] }]
  }
}

function splitStatements(data: string): string[] {
  const out: string[] = []
  let cur = ''
  let inQ = false
  for (const ch of data) {
    if (ch === "'") inQ = !inQ
    if (ch === ';' && !inQ) { out.push(cur.trim()); cur = ''; continue }
    cur += ch
  }
  return out
}

export interface PlanarFace {
  /** +1: faces up (+Z), -1: faces down. */
  nz: 1 | -1
  z: number
  /** All boundary loops. STEP does not reliably tag the outer one, so classify by area later. */
  loops: Loop[]
}

export interface StepSolid {
  name: string
  faces: PlanarFace[]
  /** Faces that are neither flat-up/down nor plain vertical walls (cones, slopes, splines...). */
  otherFaces: number
}

export interface StepModel {
  /** Original length unit as declared in the file. */
  unitName: string
  /** Multiply file coordinates by this to get inches. */
  toInch: number
  solids: StepSolid[]
  warnings: string[]
}

const PREFIX: Record<string, number> = {
  EXA: 1e18, PETA: 1e15, TERA: 1e12, GIGA: 1e9, MEGA: 1e6, KILO: 1e3, HECTO: 1e2, DECA: 10,
  DECI: 0.1, CENTI: 0.01, MILLI: 0.001, MICRO: 1e-6, NANO: 1e-9,
}

export function parseStep(text: string): StepModel {
  const warnings: string[] = []
  const di = text.search(/\bDATA\s*;/)
  if (di < 0) throw new Error('Not a STEP file (no DATA section).')
  const body = text.slice(di + 5, text.lastIndexOf('ENDSEC')).replace(/\/\*[\s\S]*?\*\//g, '')

  const ents = new Map<number, Part[]>()
  for (const st of splitStatements(body)) {
    const m = /^#(\d+)\s*=\s*/.exec(st)
    if (!m) continue
    try {
      ents.set(+m[1], new Reader(st.slice(m[0].length)).entity())
    } catch {
      /* ignore entities we cannot read; they only matter if referenced */
    }
  }

  // ---- units ----
  let toInch = 1 / 0.0254
  let unitName = 'metre (assumed)'
  for (const parts of ents.values()) {
    if (!parts.some((p) => p.name === 'LENGTH_UNIT')) continue
    const si = parts.find((p) => p.name === 'SI_UNIT')
    const conv = parts.find((p) => p.name === 'CONVERSION_BASED_UNIT')
    if (si) {
      const prefix = (si.args[0] as { en: string } | null)?.en
      const k = prefix ? PREFIX[prefix] ?? 1 : 1
      toInch = k / 0.0254
      unitName = `${prefix ? prefix.toLowerCase() : ''}metre`
    } else if (conv) {
      const nm = String(conv.args[0]).toLowerCase()
      if (nm.includes('inch')) { toInch = 1; unitName = 'inch' }
      else if (nm.includes('foot') || nm.includes('feet')) { toInch = 12; unitName = 'foot' }
      else warnings.push(`Unknown length unit "${conv.args[0]}"; assuming inches.`)
    }
    break
  }

  const get = (id: number, name?: string): Part => {
    const parts = ents.get(id)
    const p = name ? parts?.find((q) => q.name === name) : parts?.[0]
    if (!p) throw new Error(`Missing STEP entity #${id}${name ? ' ' + name : ''}`)
    return p
  }
  const ref = (x: Val): number => (x as { ref: number }).ref
  const refs = (x: Val): number[] => (x as Val[]).map(ref)
  const flag = (x: Val) => (x as { en: string })?.en === 'T'
  const num3 = (id: number): [number, number, number] => {
    const c = (get(id, 'CARTESIAN_POINT').args[1] as number[])
    return [c[0], c[1], c[2] ?? 0]
  }
  const dir3 = (id: number) => num3Dir(get(id, 'DIRECTION').args[1] as number[])
  const num3Dir = (c: number[]): [number, number, number] => [c[0], c[1], c[2] ?? 0]
  const placement = (id: number) => {
    const a = get(id, 'AXIS2_PLACEMENT_3D').args
    const loc = num3(ref(a[1]))
    return {
      loc: [loc[0] * toInch, loc[1] * toInch, loc[2] * toInch] as [number, number, number],
      axis: a[2] ? dir3(ref(a[2])) : ([0, 0, 1] as [number, number, number]),
    }
  }
  const vertexXY = (id: number): { p: V; z: number } => {
    const pt = num3(ref(get(id, 'VERTEX_POINT').args[1]))
    return { p: v(pt[0] * toInch, pt[1] * toInch), z: pt[2] * toInch }
  }

  const unsupportedCurves = new Set<string>()
  const orientedEdgeToSeg = (oeId: number): Seg => {
    const oe = get(oeId, 'ORIENTED_EDGE').args
    const orient = flag(oe[4])
    const edge = get(ref(oe[3]), 'EDGE_CURVE').args
    const sameSense = flag(edge[4])
    const [s, e] = orient ? [ref(edge[1]), ref(edge[2])] : [ref(edge[2]), ref(edge[1])]
    const a = vertexXY(s).p
    const b = vertexXY(e).p
    const curveId = ref(edge[3])
    const curve = get(curveId)
    if (curve.name === 'CIRCLE') {
      const pl = placement(ref(curve.args[1]))
      const r = (curve.args[2] as number) * toInch
      const agrees = sameSense === orient
      const ccwAboutAxis = agrees
      const ccw = pl.axis[2] >= 0 ? ccwAboutAxis : !ccwAboutAxis
      return { kind: 'arc', a, b, c: v(pl.loc[0], pl.loc[1]), r, ccw }
    }
    if (curve.name !== 'LINE') unsupportedCurves.add(curve.name)
    return { kind: 'line', a, b }
  }

  const solids: StepSolid[] = []
  for (const [id, parts] of ents) {
    const p = parts[0]
    if (p.name !== 'MANIFOLD_SOLID_BREP') continue
    const shell = get(ref(p.args[1]))
    const faceIds = refs(shell.args[1])
    const faces: PlanarFace[] = []
    let other = 0
    for (const fid of faceIds) {
      const f = get(fid)
      if (f.name !== 'ADVANCED_FACE' && f.name !== 'FACE_SURFACE') { other++; continue }
      const surf = get(ref(f.args[2]))
      const sameSense = flag(f.args[3])
      if (surf.name === 'PLANE') {
        const pl = placement(ref(surf.args[1]))
        const nz = (sameSense ? 1 : -1) * pl.axis[2]
        if (Math.abs(nz) > 0.9999) {
          const loops: Loop[] = []
          for (const bid of refs(f.args[1])) {
            const bound = get(bid)
            const edgeLoop = get(ref(bound.args[1]), 'EDGE_LOOP')
            loops.push(refs(edgeLoop.args[1]).map(orientedEdgeToSeg))
          }
          faces.push({ nz: nz > 0 ? 1 : -1, z: pl.loc[2], loops })
        } else if (Math.abs(nz) > 1e-4) other++ // sloped plane
        // vertical planes are just walls: not an error
      } else if (surf.name === 'CYLINDRICAL_SURFACE') {
        const pl = placement(ref(surf.args[1]))
        if (Math.abs(pl.axis[2]) < 0.9999) other++ // cylinder not along Z
      } else {
        other++
      }
    }
    solids.push({ name: String(p.args[0] || `Solid #${id}`), faces, otherFaces: other })
  }

  if (!solids.length) warnings.push('No solid bodies found in this STEP file.')
  if ([...ents.values()].some((ps) => ps.some((q) => q.name === 'ITEM_DEFINED_TRANSFORMATION')))
    warnings.push('File contains assembly transforms; part positions may not be applied.')
  if (unsupportedCurves.size)
    warnings.push(`Unsupported edge curve type(s): ${[...unsupportedCurves].join(', ')}. Replaced with straight chords - check the outline.`)

  return { unitName, toInch, solids, warnings }
}
