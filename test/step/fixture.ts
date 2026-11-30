// Handcrafted STEP (ISO 10303-21) writer for importer tests. Builds closed-shell sheet parts from 2D loops of
// lines, arcs, B-splines (every form), ellipses and polylines, with optional assemblies, mapped items and units.
// It shares no code with src/step: endpoints are evaluated here independently (de Boor).

export type V2 = [number, number]

export type C2 =
  | { k: 'line'; a: V2; b: V2 }
  /** a == b: full circle. ccw is the direction of the curve's parameter (the CIRCLE is written about -Z when false). */
  | { k: 'arc'; a: V2; b: V2; c: V2; ccw: boolean; axisDown?: boolean }
  | {
    k: 'bspline'; pts: V2[]; degree: number; knots?: number[]; weights?: number[]
    /** How the spline is written. 'knots' (default): B_SPLINE_CURVE_WITH_KNOTS, 'complex': complex entity. */
    form?: 'knots' | 'complex' | 'bezier' | 'uniform' | 'quasi'
  }
  | { k: 'ellipse'; c: V2; ra: number; rb: number; rot: number; t0: number; t1: number }
  | { k: 'polyline'; pts: V2[] }
  /** Any entity text (returns the curve id); travels a -> b. For refusal tests. */
  | { k: 'raw'; a: V2; b: V2; text: (w: StepWriter, z: number) => string }

export interface Seg2 {
  curve: C2
  /** Travel from the curve's end to its start (edge same_sense .F.). */
  rev?: boolean
  /** Write the edge curve wrapped in another entity. */
  wrap?: 'trimmed' | 'trimmedRev' | 'surface' | 'seam'
  /** Use only this fraction range of the curve's parameter (vertices placed there). For a closed single curve
   *  range[0] is where its one vertex sits. */
  range?: [number, number]
  /** End this edge at its own vertex here instead of at the next segment's start (makes a gap). */
  endAt?: V2
}

export type Loop2 = Seg2[]

// ---------------------------------------------------------------- 2D evaluation (independent of src/step)

export function knotVector(c: Extract<C2, { k: 'bspline' }>): number[] {
  const n = c.pts.length, p = c.degree
  if (c.knots) return c.knots
  switch (c.form ?? 'knots') {
    case 'uniform': return Array.from({ length: n + p + 1 }, (_, i) => i - p)
    case 'bezier': {
      const s = (n - 1) / p, k: number[] = []
      for (let i = 0; i <= s; i++) for (let j = 0; j < (i === 0 || i === s ? p + 1 : p); j++) k.push(i)
      return k
    }
    default: {
      const inner = n - p - 1
      return [...Array(p + 1).fill(0), ...Array.from({ length: inner }, (_, i) => i + 1), ...Array(p + 1).fill(inner + 1)]
    }
  }
}

/** De Boor evaluation of a (rational) 2D B-spline at u. */
export function deBoor(c: Extract<C2, { k: 'bspline' }>, u: number): V2 {
  const U = knotVector(c), p = c.degree, n = c.pts.length
  const w = c.weights ?? c.pts.map(() => 1)
  let k = p
  for (let i = p; i < n; i++) if (u >= U[i]) k = i
  const d = Array.from({ length: p + 1 }, (_, j) => {
    const i = k - p + j
    return [c.pts[i][0] * w[i], c.pts[i][1] * w[i], w[i]]
  })
  for (let r = 1; r <= p; r++)
    for (let j = p; j >= r; j--) {
      const i = k - p + j
      const den = U[i + p - r + 1] - U[i]
      const a = den > 0 ? (u - U[i]) / den : 0
      for (let q = 0; q < 3; q++) d[j][q] = (1 - a) * d[j - 1][q] + a * d[j][q]
    }
  return [d[p][0] / d[p][2], d[p][1] / d[p][2]]
}

export function domain(c: Extract<C2, { k: 'bspline' }>): [number, number] {
  const U = knotVector(c)
  return [U[c.degree], U[c.pts.length]]
}

export function ellipseAt(c: Extract<C2, { k: 'ellipse' }>, t: number): V2 {
  const cr = Math.cos(c.rot), sr = Math.sin(c.rot)
  const x = c.ra * Math.cos(t), y = c.rb * Math.sin(t)
  return [c.c[0] + x * cr - y * sr, c.c[1] + x * sr + y * cr]
}

/** Point on a curve at fraction s in [0, 1] of its parameter range (curve direction). */
export function curveAt(c: C2, s: number): V2 {
  switch (c.k) {
    case 'line': return [c.a[0] + (c.b[0] - c.a[0]) * s, c.a[1] + (c.b[1] - c.a[1]) * s]
    case 'arc': {
      const r = Math.hypot(c.a[0] - c.c[0], c.a[1] - c.c[1])
      const a0 = Math.atan2(c.a[1] - c.c[1], c.a[0] - c.c[0])
      let a1 = Math.atan2(c.b[1] - c.c[1], c.b[0] - c.c[0])
      const full = c.a[0] === c.b[0] && c.a[1] === c.b[1]
      let sw: number
      if (full) sw = 2 * Math.PI
      else {
        if (c.ccw) { while (a1 <= a0) a1 += 2 * Math.PI } else { while (a1 >= a0) a1 -= 2 * Math.PI }
        sw = Math.abs(a1 - a0)
      }
      const t = a0 + (c.ccw ? 1 : -1) * sw * s
      return [c.c[0] + r * Math.cos(t), c.c[1] + r * Math.sin(t)]
    }
    case 'bspline': { const [u0, u1] = domain(c); return deBoor(c, u0 + (u1 - u0) * s) }
    case 'ellipse': return ellipseAt(c, c.t0 + (c.t1 - c.t0) * s)
    case 'raw': return [c.a[0] + (c.b[0] - c.a[0]) * s, c.a[1] + (c.b[1] - c.a[1]) * s]
    case 'polyline': {
      const n = c.pts.length - 1, x = s * n, i = Math.min(n - 1, Math.floor(x)), f = x - i
      return [c.pts[i][0] + (c.pts[i + 1][0] - c.pts[i][0]) * f, c.pts[i][1] + (c.pts[i + 1][1] - c.pts[i][1]) * f]
    }
  }
}

export const segStart = (s: Seg2): V2 => curveAt(s.curve, s.rev ? s.range?.[1] ?? 1 : s.range?.[0] ?? 0)
export const segEnd = (s: Seg2): V2 => s.endAt ?? curveAt(s.curve, s.rev ? s.range?.[0] ?? 0 : s.range?.[1] ?? 1)
export const isClosedCurve = (c: C2) => {
  if (c.k === 'arc') return c.a[0] === c.b[0] && c.a[1] === c.b[1]
  const p = curveAt(c, 0), q = curveAt(c, 1)
  return Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-12
}

/** Reverse a loop (as segments with flipped travel). */
export const reverse2 = (l: Loop2): Loop2 => l.map((s) => ({ ...s, rev: !s.rev })).reverse()

// ---------------------------------------------------------------- convenience shapes (CCW, material inside)

export const L = (a: V2, b: V2): Seg2 => ({ curve: { k: 'line', a, b } })
export function rect(x0: number, y0: number, x1: number, y1: number): Loop2 {
  return [L([x0, y0], [x1, y0]), L([x1, y0], [x1, y1]), L([x1, y1], [x0, y1]), L([x0, y1], [x0, y0])]
}
export const circle = (cx: number, cy: number, r: number, axisDown = false): Loop2 =>
  [{ curve: { k: 'arc', a: [cx + r, cy], b: [cx + r, cy], c: [cx, cy], ccw: !axisDown, axisDown }, rev: axisDown }]
export function polygon(pts: V2[]): Loop2 {
  return pts.map((p, i) => L(p, pts[(i + 1) % pts.length]))
}
/** Rounded rectangle with corner radius r, CCW. */
export function roundRect(x0: number, y0: number, x1: number, y1: number, r: number): Loop2 {
  const A = (c: V2, a: V2, b: V2): Seg2 => ({ curve: { k: 'arc', a, b, c, ccw: true } })
  return [
    L([x0 + r, y0], [x1 - r, y0]), A([x1 - r, y0 + r], [x1 - r, y0], [x1, y0 + r]),
    L([x1, y0 + r], [x1, y1 - r]), A([x1 - r, y1 - r], [x1, y1 - r], [x1 - r, y1]),
    L([x1 - r, y1], [x0 + r, y1]), A([x0 + r, y1 - r], [x0 + r, y1], [x0, y1 - r]),
    L([x0, y1 - r], [x0, y0 + r]), A([x0 + r, y0 + r], [x0, y0 + r], [x0 + r, y0]),
  ]
}

// ---------------------------------------------------------------- the writer

export type UnitSpec = 'm' | 'mm' | 'cm' | 'um' | 'inch' | 'foot' | 'none' | { name: string; factor: number; base: 'mm' | 'm' | 'inch' }

export interface WallLoop { loop: Loop2; lo: number; hi: number }
export interface HFace { z: number; up: boolean; bounds: { loop: number; at: 'lo' | 'hi'; outer?: boolean }[]; downAxis?: boolean }
export interface SolidSpec { name: string; walls: WallLoop[]; faces: HFace[] }

export interface PlateSpec {
  name?: string
  outline: Loop2
  holes?: Loop2[]
  pockets?: { loop: Loop2; depth: number; islands?: Loop2[] }[]
  t: number
  z0?: number
}

/** A sheet part: outline (CCW), through holes and pockets open to the top (loops given CCW). */
export function plate(p: PlateSpec): SolidSpec {
  const z0 = p.z0 ?? 0, zt = z0 + p.t
  const walls: WallLoop[] = [{ loop: p.outline, lo: z0, hi: zt }]
  const bottom: HFace = { z: z0, up: false, bounds: [{ loop: 0, at: 'lo', outer: true }] }
  const top: HFace = { z: zt, up: true, bounds: [{ loop: 0, at: 'hi', outer: true }] }
  const faces: HFace[] = [bottom, top]
  for (const h of p.holes ?? []) {
    walls.push({ loop: reverse2(h), lo: z0, hi: zt })
    bottom.bounds.push({ loop: walls.length - 1, at: 'lo' })
    top.bounds.push({ loop: walls.length - 1, at: 'hi' })
  }
  for (const pk of p.pockets ?? []) {
    const fz = zt - pk.depth
    walls.push({ loop: reverse2(pk.loop), lo: fz, hi: zt })
    const wi = walls.length - 1
    top.bounds.push({ loop: wi, at: 'hi' })
    const floor: HFace = { z: fz, up: true, bounds: [{ loop: wi, at: 'lo', outer: true }] }
    faces.push(floor)
    for (const is of pk.islands ?? []) {
      walls.push({ loop: is, lo: fz, hi: zt })
      floor.bounds.push({ loop: walls.length - 1, at: 'lo' })
      faces.push({ z: zt, up: true, bounds: [{ loop: walls.length - 1, at: 'hi', outer: true }] })
    }
  }
  return { name: p.name ?? 'Part', walls, faces }
}

const f = (x: number) => {
  if (!Number.isFinite(x)) throw new Error('non-finite number in fixture')
  const s = Number.isInteger(x) ? `${x}.` : `${x}`
  return s.includes('e') && !s.includes('.') ? s.replace('e', '.e') : s.replace(/^(-?\d+)e/, '$1.e')
}

export interface SolidOpts {
  /** Mutations for refusal tests. */
  dropFace?: number
  flipFaceSense?: number
  /** Replace the surface of horizontal face i by this entity text (use {P} for a placement at the face). */
  faceSurface?: { face: number; text: string }
  /** Write face i as an ORIENTED_FACE of a flipped copy. */
  orientedFace?: number
  /** Replace the surface of wall segment seg of wall loop `loop` ({P} = placement at the segment start). */
  wallSurf?: { loop: number; seg: number; text: string }
  /** Bound orientation .F. on horizontal face i WITHOUT reversing its edges (contradictory). */
  badBound?: number
  /** Mark the whole solid's shell as an ORIENTED_CLOSED_SHELL with .F. */
  invertShell?: boolean
  /** Bound orientation .F. on horizontal face i (loops reversed back, so geometry is unchanged). */
  reversedBounds?: number
  /** Write horizontal faces with the plane normal pointing down and same_sense .F. for up faces. */
  downAxes?: boolean
}

export class StepWriter {
  private lines: string[] = []
  private n = 0
  /** Free text appended to the DATA section (raw entity lines with ids already assigned by id()). */
  /** Optional rigid map applied to every point and direction written (to make tilted / on-edge files). */
  xf: { r: number[]; t?: [number, number, number] } | null = null
  constructor(readonly header = "FILE_DESCRIPTION(('test fixture'),'2;1');\nFILE_NAME('fixture.step','2026-11-30T00:00:00',(''),(''),'','','');\nFILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));") {}

  id(): string { return `#${++this.n}` }
  e(text: string): string { const id = this.id(); this.lines.push(`${id}=${text};`); return id }
  raw(line: string) { this.lines.push(line) }
  private map(x: number, y: number, z: number, isDir: boolean): [number, number, number] {
    const m = this.xf
    if (!m) return [x, y, z]
    const t = isDir || !m.t ? [0, 0, 0] : m.t
    return [m.r[0] * x + m.r[1] * y + m.r[2] * z + t[0], m.r[3] * x + m.r[4] * y + m.r[5] * z + t[1], m.r[6] * x + m.r[7] * y + m.r[8] * z + t[2]]
  }
  pt(x: number, y: number, z: number) { const p = this.map(x, y, z, false); return this.e(`CARTESIAN_POINT('',(${f(p[0])},${f(p[1])},${f(p[2])}))`) }
  dir(x: number, y: number, z: number) { const p = this.map(x, y, z, true); return this.e(`DIRECTION('',(${f(p[0])},${f(p[1])},${f(p[2])}))`) }
  ax(o: [number, number, number], z: [number, number, number] = [0, 0, 1], x: [number, number, number] | null = [1, 0, 0]) {
    return this.e(`AXIS2_PLACEMENT_3D('',${this.pt(...o)},${this.dir(...z)},${x ? this.dir(...x) : '$'})`)
  }

  lengthUnit(u: UnitSpec): string | null {
    const si = (pre: string | null) => this.e(`(LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(${pre ? `.${pre}.` : '$'},.METRE.))`)
    if (u === 'none') return null
    if (u === 'm') return si(null)
    if (u === 'mm') return si('MILLI')
    if (u === 'cm') return si('CENTI')
    if (u === 'um') return si('MICRO')
    const conv = (name: string, factor: number, base: string) => {
      const m = this.e(`LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(${f(factor)}),${base})`)
      const dims = this.e('DIMENSIONAL_EXPONENTS(1.,0.,0.,0.,0.,0.,0.)')
      return this.e(`(CONVERSION_BASED_UNIT('${name}',${m}) LENGTH_UNIT() NAMED_UNIT(${dims}))`)
    }
    if (u === 'inch') return conv('INCH', 25.4, si('MILLI'))
    if (u === 'foot') return conv('FOOT', 12, conv('INCH', 25.4, si('MILLI')))
    const base = u.base === 'inch' ? conv('INCH', 25.4, si('MILLI')) : si(u.base === 'mm' ? 'MILLI' : null)
    return conv(u.name, u.factor, base)
  }

  context(u: UnitSpec, opts: { noUnitContext?: boolean } = {}): string {
    const len = this.lengthUnit(u)
    const ang = this.e('(NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.))')
    const sr = this.e('(NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT())')
    const units = [len, ang, sr].filter(Boolean).join(',')
    if (opts.noUnitContext) return this.e(`(GEOMETRIC_REPRESENTATION_CONTEXT(3) REPRESENTATION_CONTEXT('',''))`)
    const unc = len ? `GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${this.e(`UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-07),${len},'distance_accuracy_value','')`)})) ` : ''
    return this.e(`(GEOMETRIC_REPRESENTATION_CONTEXT(3) ${unc}GLOBAL_UNIT_ASSIGNED_CONTEXT((${units})) REPRESENTATION_CONTEXT('',''))`)
  }

  // ---- curves at height z
  curve(c: C2, z: number, wrap?: Seg2['wrap']): string {
    let id: string
    switch (c.k) {
      case 'line': {
        const d = [c.b[0] - c.a[0], c.b[1] - c.a[1]], l = Math.hypot(d[0], d[1])
        id = this.e(`LINE('',${this.pt(c.a[0], c.a[1], z)},${this.e(`VECTOR('',${this.dir(d[0] / l, d[1] / l, 0)},${f(l)})`)})`)
        break
      }
      case 'arc': {
        const r = Math.hypot(c.a[0] - c.c[0], c.a[1] - c.c[1])
        // the entity's parameter runs the way the C2 arc does: about +Z when ccw, about -Z when not
        id = this.e(`CIRCLE('',${this.ax([c.c[0], c.c[1], z], [0, 0, c.ccw ? 1 : -1], [1, 0, 0])},${f(r)})`)
        break
      }
      case 'ellipse': {
        id = this.e(`ELLIPSE('',${this.ax([c.c[0], c.c[1], z], [0, 0, 1], [Math.cos(c.rot), Math.sin(c.rot), 0])},${f(c.ra)},${f(c.rb)})`)
        break
      }
      case 'raw':
        id = c.text(this, z)
        break
      case 'polyline':
        id = this.e(`POLYLINE('',(${c.pts.map((p) => this.pt(p[0], p[1], z)).join(',')}))`)
        break
      case 'bspline': {
        const pts = `(${c.pts.map((p) => this.pt(p[0], p[1], z)).join(',')})`
        const U = knotVector(c)
        const ks: number[] = [], ms: number[] = []
        for (const u of U) { if (ks.length && ks[ks.length - 1] === u) ms[ms.length - 1]++; else { ks.push(u); ms.push(1) } }
        const knotPart = `(${ms.join(',')}),(${ks.map(f).join(',')}),.UNSPECIFIED.`
        const w = c.weights
        const form = c.form ?? 'knots'
        const kindPart = form === 'bezier' ? 'BEZIER_CURVE()' : form === 'uniform' ? 'UNIFORM_CURVE()' : form === 'quasi' ? 'QUASI_UNIFORM_CURVE()' : `B_SPLINE_CURVE_WITH_KNOTS(${knotPart})`
        if (!w && form === 'knots') id = this.e(`B_SPLINE_CURVE_WITH_KNOTS('',${c.degree},${pts},.UNSPECIFIED.,.F.,.F.,${knotPart})`)
        else if (!w && form !== 'complex') {
          const nm = form === 'bezier' ? 'BEZIER_CURVE' : form === 'uniform' ? 'UNIFORM_CURVE' : 'QUASI_UNIFORM_CURVE'
          id = this.e(`${nm}('',${c.degree},${pts},.UNSPECIFIED.,.F.,.F.)`)
        } else {
          const kp = form === 'complex' ? `B_SPLINE_CURVE_WITH_KNOTS(${knotPart})` : kindPart
          id = this.e(`(BOUNDED_CURVE() B_SPLINE_CURVE(${c.degree},${pts},.UNSPECIFIED.,.F.,.F.) ${kp} CURVE() GEOMETRIC_REPRESENTATION_ITEM()${w ? ` RATIONAL_B_SPLINE_CURVE((${w.map(f).join(',')}))` : ''} REPRESENTATION_ITEM(''))`)
        }
        break
      }
    }
    if (wrap === 'trimmed' || wrap === 'trimmedRev')
      id = this.e(`TRIMMED_CURVE('',${id},(PARAMETER_VALUE(0.)),(PARAMETER_VALUE(1.)),${wrap === 'trimmed' ? '.T.' : '.F.'},.PARAMETER.)`)
    if (wrap === 'surface') id = this.e(`SURFACE_CURVE('',${id},(),.CURVE_3D.)`)
    if (wrap === 'seam') id = this.e(`SEAM_CURVE('',${id},(),.CURVE_3D.)`)
    return id
  }

  wallSurface(s: Seg2, lo: number): { surf: string; same: boolean } {
    const c = s.curve
    if (c.k === 'line' || c.k === 'raw') {
      const a = s.rev ? c.b : c.a, b = s.rev ? c.a : c.b
      const d = [b[0] - a[0], b[1] - a[1]], l = Math.hypot(d[0], d[1])
      return { surf: this.e(`PLANE('',${this.ax([a[0], a[1], lo], [d[1] / l, -d[0] / l, 0], [d[0] / l, d[1] / l, 0])})`), same: true }
    }
    if (c.k === 'arc') {
      const r = Math.hypot(c.a[0] - c.c[0], c.a[1] - c.c[1])
      const travelCcw = c.ccw !== !!s.rev
      return { surf: this.e(`CYLINDRICAL_SURFACE('',${this.ax([c.c[0], c.c[1], lo])},${f(r)})`), same: travelCcw }
    }
    return {
      surf: this.e(`SURFACE_OF_LINEAR_EXTRUSION('',${this.curve(c, lo)},${this.e(`VECTOR('',${this.dir(0, 0, 1)},1.)`)})`),
      same: !s.rev,
    }
  }

  /** Writes a MANIFOLD_SOLID_BREP; returns its id. */
  solid(spec: SolidSpec, o: SolidOpts = {}): string {
    const faceIds: string[] = []
    const edgeTop: string[][] = [], edgeBot: string[][] = []
    for (const w of spec.walls) {
      const n = w.loop.length
      const closedOne = n === 1 && isClosedCurve(w.loop[0].curve) && !w.loop[0].endAt
      const vtx = (p: V2, z: number) => this.e(`VERTEX_POINT('',${this.pt(p[0], p[1], z)})`)
      const vLo = w.loop.map((s) => vtx(segStart(s), w.lo))
      const vHi = w.loop.map((s) => vtx(segStart(s), w.hi))
      const eLo = w.loop.map((s, i) => (s.endAt ? vtx(s.endAt, w.lo) : vLo[(i + 1) % n]))
      const eHi = w.loop.map((s, i) => (s.endAt ? vtx(s.endAt, w.hi) : vHi[(i + 1) % n]))
      const sense = (s: Seg2) => (s.wrap === 'trimmedRev' ? !!s.rev : !s.rev) ? '.T.' : '.F.'
      const bot = w.loop.map((s, i) => this.e(`EDGE_CURVE('',${vLo[i]},${eLo[i]},${this.curve(s.curve, w.lo, s.wrap)},${sense(s)})`))
      const top = w.loop.map((s, i) => this.e(`EDGE_CURVE('',${vHi[i]},${eHi[i]},${this.curve(s.curve, w.hi, s.wrap)},${sense(s)})`))
      edgeBot.push(bot); edgeTop.push(top)
      const vert = closedOne ? [] : w.loop.map((s, i) => {
        const p = segStart(s)
        return this.e(`EDGE_CURVE('',${vLo[i]},${vHi[i]},${this.e(`LINE('',${this.pt(p[0], p[1], w.lo)},${this.e(`VECTOR('',${this.dir(0, 0, 1)},${f(w.hi - w.lo)})`)})`)},.T.)`)
      })
      const oe = (e: string, fwd: boolean) => this.e(`ORIENTED_EDGE('',*,*,${e},${fwd ? '.T.' : '.F.'})`)
      const wi = spec.walls.indexOf(w)
      w.loop.forEach((s, i) => {
        let { surf, same } = this.wallSurface(s, w.lo)
        if (o.wallSurf && o.wallSurf.loop === wi && o.wallSurf.seg === i) {
          const p = segStart(s)
          surf = this.e(o.wallSurf.text.replace('{P}', this.ax([p[0], p[1], w.lo])))
          same = true
        }
        let bounds: string
        if (closedOne) {
          const b1 = this.e(`FACE_BOUND('',${this.e(`EDGE_LOOP('',(${oe(bot[i], true)}))`)},.T.)`)
          const b2 = this.e(`FACE_BOUND('',${this.e(`EDGE_LOOP('',(${oe(top[i], false)}))`)},.T.)`)
          bounds = `${b1},${b2}`
        } else {
          const lp = this.e(`EDGE_LOOP('',(${oe(bot[i], true)},${oe(vert[(i + 1) % n], true)},${oe(top[i], false)},${oe(vert[i], false)}))`)
          bounds = this.e(`FACE_OUTER_BOUND('',${lp},.T.)`)
        }
        faceIds.push(this.e(`ADVANCED_FACE('',(${bounds}),${surf},${same ? '.T.' : '.F.'})`))
      })
    }
    spec.faces.forEach((hf, fi) => {
      if (o.dropFace === fi) return
      const revB = o.reversedBounds === fi
      const bounds = hf.bounds.map((b) => {
        const w = spec.walls[b.loop]
        const edges = b.at === 'hi' ? edgeTop[b.loop] : edgeBot[b.loop]
        let list: (readonly [string, boolean])[] = b.at === 'hi' ? edges.map((e) => [e, true] as const) : edges.map((e) => [e, false] as const).reverse()
        if (revB) list = list.map(([e, fw]) => [e, !fw] as const).reverse()
        void w
        const lp = this.e(`EDGE_LOOP('',(${list.map(([e, fw]) => this.e(`ORIENTED_EDGE('',*,*,${e},${fw ? '.T.' : '.F.'})`)).join(',')}))`)
        return this.e(`${b.outer ? 'FACE_OUTER_BOUND' : 'FACE_BOUND'}('',${lp},${revB || o.badBound === fi ? '.F.' : '.T.'})`)
      })
      const downAxis = o.downAxes || hf.downAxis
      let surf: string
      if (o.faceSurface?.face === fi) {
        surf = this.e(o.faceSurface.text.replace('{P}', this.ax([0, 0, hf.z])))
      } else surf = this.e(`PLANE('',${this.ax([0, 0, hf.z], [0, 0, downAxis ? -1 : 1])})`)
      let same = hf.up !== !!downAxis
      if (o.flipFaceSense === fi) same = !same
      let face = this.e(`ADVANCED_FACE('',(${bounds.join(',')}),${surf},${same ? '.T.' : '.F.'})`)
      if (o.orientedFace === fi) {
        // the same face written reversed, then used through an ORIENTED_FACE(.F.)
        const rb = hf.bounds.map((b) => {
          const edges = b.at === 'hi' ? edgeTop[b.loop] : edgeBot[b.loop]
          const list = b.at === 'hi' ? edges.map((e) => [e, false] as const).reverse() : edges.map((e) => [e, true] as const)
          const lp = this.e(`EDGE_LOOP('',(${list.map(([e, fw]) => this.e(`ORIENTED_EDGE('',*,*,${e},${fw ? '.T.' : '.F.'})`)).join(',')}))`)
          return this.e(`FACE_BOUND('',${lp},.T.)`)
        })
        const inner = this.e(`ADVANCED_FACE('',(${rb.join(',')}),${surf},${same ? '.F.' : '.T.'})`)
        face = this.e(`ORIENTED_FACE('',*,${inner},.F.)`)
      }
      faceIds.push(face)
    })
    let shell = this.e(`CLOSED_SHELL('',(${faceIds.join(',')}))`)
    if (o.invertShell) shell = this.e(`ORIENTED_CLOSED_SHELL('',*,${shell},.F.)`)
    return this.e(`MANIFOLD_SOLID_BREP('${spec.name}',${shell})`)
  }

  /** A part with product structure. items go into the ADVANCED_BREP_SHAPE_REPRESENTATION. */
  part(name: string, items: string[], ctx: string, opts: { marker?: [number, number, number] } = {}) {
    const marker = this.ax(opts.marker ?? [0, 0, 0])
    const sr = this.e(`SHAPE_REPRESENTATION('${name}',(${marker}),${ctx})`)
    const absr = items.length ? this.e(`ADVANCED_BREP_SHAPE_REPRESENTATION('',(${items.join(',')}),${ctx})`) : null
    if (absr) this.e(`SHAPE_REPRESENTATION_RELATIONSHIP('','',${sr},${absr})`)
    const appc = this.e(`APPLICATION_CONTEXT('automotive design')`)
    const prod = this.e(`PRODUCT('${name}','${name}','',(${this.e(`PRODUCT_CONTEXT('',${appc},'mechanical')`)}))`)
    const pdf = this.e(`PRODUCT_DEFINITION_FORMATION('','',${prod})`)
    const pd = this.e(`PRODUCT_DEFINITION('design','',${pdf},${this.e(`PRODUCT_DEFINITION_CONTEXT('part definition',${appc},'design')`)})`)
    const pds = this.e(`PRODUCT_DEFINITION_SHAPE('','',${pd})`)
    this.e(`SHAPE_DEFINITION_REPRESENTATION(${pds},${sr})`)
    return { sr, absr, pd, marker }
  }

  /**
   * Place child in parent with an ITEM_DEFINED_TRANSFORMATION. `at` is the child's frame in the parent.
   * swapReps writes rep_1 = parent; swapItems lists the items the other way round.
   */
  assemble(parent: { sr: string; pd: string }, child: { sr: string; pd: string; marker: string },
    at: { o: [number, number, number]; z?: [number, number, number]; x?: [number, number, number] },
    opts: { swapReps?: boolean; swapItems?: boolean; noUsage?: boolean; cto?: string } = {}) {
    const target = this.ax(at.o, at.z, at.x ?? [1, 0, 0])
    // the target placement is an item of the parent representation
    this.addItem(parent.sr, target)
    const items = opts.swapItems !== !!opts.swapReps ? `${target},${child.marker}` : `${child.marker},${target}`
    const op = opts.cto ?? this.e(`ITEM_DEFINED_TRANSFORMATION('','',${items})`)
    const reps = opts.swapReps ? `${parent.sr},${child.sr}` : `${child.sr},${parent.sr}`
    const rr = this.e(`(REPRESENTATION_RELATIONSHIP('','',${reps}) REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(${op}) SHAPE_REPRESENTATION_RELATIONSHIP())`)
    if (!opts.noUsage) {
      const nauo = this.e(`NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',${parent.pd},${child.pd},$)`)
      this.e(`CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${rr},${this.e(`PRODUCT_DEFINITION_SHAPE('','',${nauo})`)})`)
    }
    return rr
  }

  /** Append an item to an already written representation. */
  addItem(rep: string, item: string) {
    const i = this.lines.findIndex((l) => l.startsWith(`${rep}=`))
    this.lines[i] = this.lines[i].replace(/\(([^()]*)\),(#\d+)\);$/, (_m, list: string, ctx: string) => `(${list ? list + ',' : ''}${item}),${ctx});`)
  }

  text(): string {
    return `ISO-10303-21;\nHEADER;\n${this.header}\nENDSEC;\nDATA;\n${this.lines.join('\n')}\nENDSEC;\nEND-ISO-10303-21;\n`
  }
}

/** One-part file in the given unit. */
export function single(spec: SolidSpec, unit: UnitSpec = 'inch', o: SolidOpts = {}): string {
  const w = new StepWriter()
  const ctx = w.context(unit)
  w.part(spec.name, [w.solid(spec, o)], ctx)
  return w.text()
}

/** Several parts in one representation (like a part studio export). */
export function multi(specs: SolidSpec[], unit: UnitSpec = 'inch'): string {
  const w = new StepWriter()
  const ctx = w.context(unit)
  const ids = specs.map((s) => w.solid(s))
  w.part('Sheet', ids, ctx)
  return w.text()
}

/** Seeded PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
