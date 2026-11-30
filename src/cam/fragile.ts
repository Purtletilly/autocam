// Fragile geometry (docs/REBUILD.md W5, DECISIONS.md 2026-11-26): thin walls, ribs, webs and tabs, thin floor
// skins under pockets, and small parts.
//
// Thin material, per part and per depth level (the top surface and every pocket floor):
//   material(level) = outline - enabled through openings - enabled pockets whose floor is below the level
// A morphological opening (erode then dilate, round joins) by (t + 0.002)/2, t = the larger thin limit, removes
// every place narrower than about t; what it removed are the candidates (pieces narrower than 0.002 in are
// rounding slivers and dropped). Each candidate is measured by rays cast from the material boundary inside it
// along the inward normal: the first wall a ray meets must FACE it (its normal within 30 degrees of opposite),
// otherwise the ray measured a convex corner, not a thin place. So a 90 degree corner never counts, while a corner
// sharper than 30 degrees does (policy: a point that sharp breaks off). The thinnest ray is the measured value.
//
// The geometry here is self-contained (own sampler, own Clipper helpers) so a change in geom.ts / pocket.ts
// cannot silently change what is reported.

import ClipperLib from 'clipper-lib'
import type { Loop, V } from '../geom'
import type { Detection, Feature } from './features'

export interface FragileSettings {
  /** Warn when material is thinner than this (in); 0 = no warning. */
  thinWarn: number
  /** Block the file when material is thinner than this (in); 0 = no block. */
  thinBlock: number
  /** Warn when a part is smaller than this in X or Y (in); 0 = no check. */
  smallPartWarn: number
}

export const FRAGILE_LIMITS = { thinMax: 1, smallMax: 12 } as const
/** A measurement this close to a limit is not "below" it (chord sampling of arcs, Clipper rounding). */
export const CHORD_ALLOWANCE = 0.0003
/** Pieces narrower than this are rounding slivers, not material. */
const SLIVER = 0.002
/** Facing walls: normals within 30 degrees of opposite. */
const FACING_COS = Math.cos((30 * Math.PI) / 180)
/** Chord error of the polygons the analysis works on. */
const SAMPLE_TOL = 0.0001
/** Spacing of the rays along the material boundary. */
const RAY_STEP = 0.002
/** At most this many warnings per part (blocks are always listed). */
export const MAX_WARNINGS_PER_PART = 6

export type FragileKind = 'wall' | 'rib' | 'web' | 'tab' | 'floor' | 'small'

export interface FragileFinding {
  part: string
  kind: FragileKind
  severity: 'error' | 'warning'
  /** Measured thickness (floor skin: height above the sheet bottom; small part: the smaller size). */
  value: number
  /** The limit it is below. */
  limit: number
  /** Where (machine coordinates of the placed detection). */
  at: V
  /** Depth band below Z0 (positive inches) where the thin place exists; not for small parts. */
  depth?: [number, number]
  /** A corner sharper than 30 degrees: its angle in degrees. */
  pointDeg?: number
  message: string
}

export interface FragileResult {
  errors: string[]
  warnings: string[]
  findings: FragileFinding[]
}

// ------------------------------------------------------------------ settings

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)
const num = (n: unknown) =>
  typeof n !== 'number' ? (n === undefined || n === null ? 'missing' : 'not a number')
    : Number.isNaN(n) ? 'not a number' : !Number.isFinite(n) ? 'infinite' : String(+n.toFixed(4))

/** 0 <= thinBlock <= thinWarn <= 1 (thinWarn 0 = warnings off, then thinBlock may be any value 0..1), small 0..12. */
export function validateFragileSettings(s: FragileSettings): string[] {
  const e: string[] = []
  const L = FRAGILE_LIMITS
  const okW = finite(s.thinWarn) && s.thinWarn >= 0 && s.thinWarn <= L.thinMax
  const okB = finite(s.thinBlock) && s.thinBlock >= 0 && s.thinBlock <= L.thinMax
  if (!okW) e.push(`Thin material warning limit is ${num(s.thinWarn)} in; it must be between 0 (off) and ${L.thinMax} in.`)
  if (!okB) e.push(`Thin material block limit is ${num(s.thinBlock)} in; it must be between 0 (off) and ${L.thinMax} in.`)
  if (okW && okB && s.thinWarn > 0 && s.thinBlock > s.thinWarn + 1e-12)
    e.push(`Thin material block limit (${num(s.thinBlock)} in) is larger than the warning limit (${num(s.thinWarn)} in); it must be the same or smaller.`)
  if (!finite(s.smallPartWarn) || s.smallPartWarn < 0 || s.smallPartWarn > L.smallMax)
    e.push(`Small part warning size is ${num(s.smallPartWarn)} in; it must be between 0 (off) and ${L.smallMax} in.`)
  return e
}

// ------------------------------------------------------------------ Clipper helpers (copied from pocket.ts on purpose)

const S = 100000 // 1 unit = 0.00001 in
type Path = { X: number; Y: number }[]
const toPath = (pts: V[]): Path => pts.map((p) => ({ X: Math.round(p.x * S), Y: Math.round(p.y * S) }))
const orient = (p: Path, ccw: boolean): Path => (ClipperLib.Clipper.Orientation(p) === ccw ? p : [...p].reverse())

function offset(paths: Path[], delta: number, arcTol = 0.00005): Path[] {
  if (!paths.length) return []
  const co = new ClipperLib.ClipperOffset(2, arcTol * S)
  co.AddPaths(paths, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon)
  const out: Path[] = []
  co.Execute(out, delta * S)
  return out
}
function boolOp(subject: Path[], clip: Path[], type: number): Path[] {
  const c = new ClipperLib.Clipper()
  c.AddPaths(subject, ClipperLib.PolyType.ptSubject, true)
  c.AddPaths(clip, ClipperLib.PolyType.ptClip, true)
  const out: Path[] = []
  c.Execute(type, out, ClipperLib.PolyFillType.pftNonZero, ClipperLib.PolyFillType.pftNonZero)
  return out
}
const union = (a: Path[], b: Path[] = []) => boolOp(a, b, ClipperLib.ClipType.ctUnion)
const minus = (a: Path[], b: Path[]) => (b.length ? boolOp(a, b, ClipperLib.ClipType.ctDifference) : a)

// ------------------------------------------------------------------ exact loop geometry (own, independent of geom.ts)

const TAU = Math.PI * 2
const isFull = (s: Loop[number]) => Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) < 1e-9

function sweepOf(s: Extract<Loop[number], { kind: 'arc' }>): number {
  if (isFull(s)) return TAU
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
  const d = s.ccw ? a1 - a0 : a0 - a1
  return ((d % TAU) + TAU) % TAU
}

/** Polyline with vertices on the curve, chord error <= tol. */
function sample(loop: Loop, tol = SAMPLE_TOL): V[] {
  const pts: V[] = []
  for (const s of loop) {
    if (s.kind === 'line') { pts.push(s.a); continue }
    const sw = sweepOf(s)
    const step = s.r > tol ? 2 * Math.acos(1 - tol / s.r) : Math.PI / 2
    const n = Math.max(2, Math.ceil(sw / Math.max(step, 1e-6)))
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    for (let i = 0; i < n; i++) {
      const t = a0 + ((s.ccw ? 1 : -1) * sw * i) / n
      pts.push({ x: s.c.x + s.r * Math.cos(t), y: s.c.y + s.r * Math.sin(t) })
    }
  }
  return pts
}

/** Exact bounding box: segment ends plus the axis extremes inside each arc's sweep. */
export function exactBBox(loop: Loop) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  const g = (x: number, y: number) => { minx = Math.min(minx, x); maxx = Math.max(maxx, x); miny = Math.min(miny, y); maxy = Math.max(maxy, y) }
  for (const s of loop) {
    g(s.a.x, s.a.y); g(s.b.x, s.b.y)
    if (s.kind !== 'arc') continue
    const sw = sweepOf(s)
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    for (let k = 0; k < 4; k++) {
      const ang = (k * Math.PI) / 2
      const d = s.ccw ? ang - a0 : a0 - ang
      if ((((d % TAU) + TAU) % TAU) <= sw + 1e-12) g(s.c.x + s.r * Math.cos(ang), s.c.y + s.r * Math.sin(ang))
    }
  }
  return { minx, miny, maxx, maxy }
}

function distToSeg(p: V, s: Loop[number]): number {
  if (s.kind === 'line') {
    const dx = s.b.x - s.a.x, dy = s.b.y - s.a.y
    const t = Math.max(0, Math.min(1, ((p.x - s.a.x) * dx + (p.y - s.a.y) * dy) / (dx * dx + dy * dy || 1)))
    return Math.hypot(p.x - s.a.x - t * dx, p.y - s.a.y - t * dy)
  }
  const ends = Math.min(Math.hypot(p.x - s.a.x, p.y - s.a.y), Math.hypot(p.x - s.b.x, p.y - s.b.y))
  const ang = Math.atan2(p.y - s.c.y, p.x - s.c.x)
  const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
  const d = s.ccw ? ang - a0 : a0 - ang
  if ((((d % TAU) + TAU) % TAU) <= sweepOf(s) + 1e-12) return Math.abs(Math.hypot(p.x - s.c.x, p.y - s.c.y) - s.r)
  return ends
}
/** Unit tangent of a segment at its start (end = 0) or its end (end = 1), in the direction of travel. */
function tangentAt(s: Loop[number], end: 0 | 1): V {
  if (s.kind === 'line') {
    const l = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) || 1
    return { x: (s.b.x - s.a.x) / l, y: (s.b.y - s.a.y) / l }
  }
  const p = end ? s.b : s.a
  const rx = (p.x - s.c.x) / s.r, ry = (p.y - s.c.y) / s.r
  return s.ccw ? { x: -ry, y: rx } : { x: ry, y: -rx }
}
const distToLoop = (p: V, l: Loop) => l.reduce((m, s) => Math.min(m, distToSeg(p, s)), Infinity)

const shiftLoop = (l: Loop, dx: number, dy: number): Loop => l.map((s) => s.kind === 'line'
  ? { kind: 'line', a: { x: s.a.x + dx, y: s.a.y + dy }, b: { x: s.b.x + dx, y: s.b.y + dy } }
  : { kind: 'arc', a: { x: s.a.x + dx, y: s.a.y + dy }, b: { x: s.b.x + dx, y: s.b.y + dy }, c: { x: s.c.x + dx, y: s.c.y + dy }, r: s.r, ccw: s.ccw })

// ------------------------------------------------------------------ one part

type Owner = 'outline' | 'opening' | 'pocket'
interface PartInput {
  thickness: number
  profiles: Loop[]
  openings: Loop[]
  pockets: { loop: Loop; islands: Loop[]; floorZ: number }[]
}
interface ThinRaw {
  kind: Exclude<FragileKind, 'floor' | 'small'>
  value: number
  at: V
  depth: [number, number]
  pointDeg?: number
  box: { minx: number; miny: number; maxx: number; maxy: number }
}

interface Edge { ax: number; ay: number; bx: number; by: number; nx: number; ny: number; path: number; idx: number; n: number }

function edgesOf(paths: Path[]): Edge[] {
  const out: Edge[] = []
  paths.forEach((p, pi) => {
    for (let i = 0; i < p.length; i++) {
      const a = p[i], b = p[(i + 1) % p.length]
      const ax = a.X / S, ay = a.Y / S, bx = b.X / S, by = b.Y / S
      const l = Math.hypot(bx - ax, by - ay)
      if (l < 1e-9) continue
      // Clipper output: outers CCW, holes CW, so the material is always on the left: inward normal = left normal.
      out.push({ ax, ay, bx, by, nx: -(by - ay) / l, ny: (bx - ax) / l, path: pi, idx: i, n: p.length })
    }
  })
  return out
}

/** Split Clipper output into pieces (outer path + the holes inside it). */
function pieces(paths: Path[]): Path[][] {
  const outers = paths.filter((p) => ClipperLib.Clipper.Orientation(p))
  const holes = paths.filter((p) => !ClipperLib.Clipper.Orientation(p))
  const groups = outers.map((o) => [o])
  for (const h of holes) {
    const g = groups.find((gr) => ClipperLib.Clipper.PointInPolygon(h[0], gr[0]) !== 0)
    if (g) g.push(h)
  }
  return groups
}

const inPiece = (piece: Path[], x: number, y: number) => {
  const pt = { X: Math.round(x * S), Y: Math.round(y * S) }
  if (ClipperLib.Clipper.PointInPolygon(pt, piece[0]) === 0) return false
  return !piece.slice(1).some((h) => ClipperLib.Clipper.PointInPolygon(pt, h) === 1)
}

function boxOf(paths: Path[]) {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const p of paths) for (const q of p) {
    minx = Math.min(minx, q.X / S); maxx = Math.max(maxx, q.X / S); miny = Math.min(miny, q.Y / S); maxy = Math.max(maxy, q.Y / S)
  }
  return { minx, miny, maxx, maxy }
}

const region = (outer: Loop, islands: Loop[] = []): Path[] =>
  minus([orient(toPath(sample(outer)), true)], islands.map((l) => orient(toPath(sample(l)), true)))

/** Thin places of one part at every depth level (coordinates as given). */
function thinPlaces(inp: PartInput, t: number): ThinRaw[] {
  const d = (t + SLIVER) / 2
  const rayMax = 2 * d + 0.01
  const outline = union(inp.profiles.map((l) => orient(toPath(sample(l)), true)))
  const openings = union(inp.openings.map((l) => orient(toPath(sample(l)), true)))
  const pocketRegions = inp.pockets.map((p) => region(p.loop, p.islands))
  const H = inp.thickness
  const floors = [...new Set(inp.pockets.map((p) => +p.floorZ.toFixed(5)))].filter((z) => z > 1e-4 && z < H - 1e-4).sort((a, b) => a - b)
  const heights = [...floors, H]
  const out: ThinRaw[] = []

  heights.forEach((h, li) => {
    const below = li > 0 ? heights[li - 1] : 0
    const depth: [number, number] = [H - h, H - below]
    const removed: Path[] = [...openings]
    inp.pockets.forEach((p, k) => { if (p.floorZ < h - 1e-4) removed.push(...pocketRegions[k]) })
    let material = minus(outline, union(removed))
    // clean rounding slivers (< 0.001 in) left between loops that share a boundary (e.g. an island that is a hole)
    // material = offset(offset(material, -0.0005), 0.0005)
    if (!material.length) return
    // (the eroded shape is thinned out before it is grown back: dense chord vertices make Clipper's offset very slow,
    // and the opening only has to find candidates - the rays measure on the exact material)
    const opened = offset(ClipperLib.Clipper.CleanPolygons(offset(material, -d), 0.0003 * S), d)
    const removedByOpening = minus(material, opened)
    if (!removedByOpening.length) return
    // drop slivers narrower than 0.002 in; keep the rest slightly grown so the boundary lies inside it
    const sig = offset(offset(removedByOpening, -SLIVER / 2), SLIVER / 2 + 0.0005)
    if (!sig.length) return
    const edges = edgesOf(material)
    // owners of the boundary (for naming)
    const owners: { loop: Loop; owner: Owner; id: number; edge: boolean }[] = [
      ...inp.profiles.map((loop) => ({ loop, owner: 'outline' as Owner })),
      ...inp.openings.map((loop) => ({ loop, owner: 'opening' as Owner })),
      ...inp.pockets.filter((p) => p.floorZ < h - 1e-4).flatMap((p) => [p.loop, ...p.islands].map((loop) => ({ loop, owner: 'pocket' as Owner }))),
    ].map((o, id) => ({
      ...o, id,
      // a pocket open to the part edge (shoulder, rabbet) makes the part's edge at this level: name it like the outline
      edge: o.owner === 'outline' || (o.owner === 'pocket' && o.loop.some((sg) => inp.profiles.some((pl) => distToLoop(sg.a, pl) < 1e-4 && distToLoop(sg.b, pl) < 1e-4))),
    }))
    // Corners sharper than 30 degrees on the material side (outline/openings: material left; pockets: right).
    const sharp: { deg: number; at: V }[] = []
    for (const o of owners) {
      const l = o.loop
      for (let i = 0; i < l.length; i++) {
        const t1 = tangentAt(l[i], 1), t2 = tangentAt(l[(i + 1) % l.length], 0)
        const turn = Math.atan2(t1.x * t2.y - t1.y * t2.x, t1.x * t2.x + t1.y * t2.y)
        const inside = o.owner === 'pocket' ? Math.PI + turn : Math.PI - turn
        const deg = (inside * 180) / Math.PI
        if (deg < 30 - 1e-6) sharp.push({ deg, at: l[i].b })
      }
    }
    const ownerAt = (p: V) => {
      let best = owners[0], bd = Infinity
      for (const o of owners) { const dd = distToLoop(p, o.loop); if (dd < bd) { bd = dd; best = o } }
      return best
    }

    for (const piece of pieces(sig)) {
      const box = boxOf(piece)
      const near = (e: Edge, m: number) =>
        Math.max(e.ax, e.bx) >= box.minx - m && Math.min(e.ax, e.bx) <= box.maxx + m
        && Math.max(e.ay, e.by) >= box.miny - m && Math.min(e.ay, e.by) <= box.maxy + m
      const starts = edges.filter((e) => near(e, 0.001))
      const targets = edges.filter((e) => near(e, rayMax))
      let best: { u: number; p: V; q: V; e: Edge; f: Edge } | null = null
      for (const e of starts) {
        const len = Math.hypot(e.bx - e.ax, e.by - e.ay)
        const n = Math.max(1, Math.ceil(len / RAY_STEP))
        for (let k = 0; k < n; k++) {
          const s = (k + 0.5) / n
          const px = e.ax + (e.bx - e.ax) * s, py = e.ay + (e.by - e.ay) * s
          if (!inPiece(piece, px, py)) continue
          // first wall the ray meets
          let hu = rayMax, hit: Edge | null = null
          for (const f of targets) {
            if (f === e) continue
            const ex = f.bx - f.ax, ey = f.by - f.ay
            const den = e.nx * ey - e.ny * ex
            if (Math.abs(den) < 1e-14) continue
            const wx = f.ax - px, wy = f.ay - py
            const u = (wx * ey - wy * ex) / den
            const v = (wx * e.ny - wy * e.nx) / den
            if (u > 1e-7 && u < hu && v >= -1e-9 && v <= 1 + 1e-9) { hu = u; hit = f }
          }
          if (!hit) continue
          if (hit.nx * e.nx + hit.ny * e.ny > -FACING_COS) continue // not a facing wall: a corner, not a thin place
          if (!best || hu < best.u) best = { u: hu, p: { x: px, y: py }, q: { x: px + e.nx * hu, y: py + e.ny * hu }, e, f: hit }
        }
      }
      if (!best) continue
      // a corner sharper than 30 degrees inside this piece: the material comes to a point
      let point: { deg: number; at: V } | undefined
      for (const c of sharp) {
        if (c.at.x < box.minx - 0.02 || c.at.x > box.maxx + 0.02 || c.at.y < box.miny - 0.02 || c.at.y > box.maxy + 0.02) continue // the tip itself is narrower than a sliver
        if (!point || c.deg < point.deg) point = c
      }
      const pointDeg = point?.deg
      const oa = ownerAt(best.p), ob = ownerAt(best.q)
      let kind: ThinRaw['kind']
      if (oa.id === ob.id) kind = oa.owner === 'pocket' && !oa.edge ? 'rib' : 'tab'
      else if (oa.edge || ob.edge) kind = 'wall'
      else if (oa.owner === 'opening' && ob.owner === 'opening') kind = 'web'
      else kind = 'rib'
      out.push({
        kind, value: pointDeg !== undefined ? 0 : best.u, pointDeg, depth,
        at: point ? point.at : { x: (best.p.x + best.q.x) / 2, y: (best.p.y + best.q.y) / 2 }, box,
      })
    }
  })

  // Report each thin place once across the levels: keep the thinnest, widen the depth band.
  const merged: ThinRaw[] = []
  const overlap = (a: ThinRaw['box'], b: ThinRaw['box']) =>
    a.minx <= b.maxx + 0.005 && b.minx <= a.maxx + 0.005 && a.miny <= b.maxy + 0.005 && b.miny <= a.maxy + 0.005
  for (const r of out.sort((a, b) => a.depth[0] - b.depth[0])) {
    const m = merged.find((x) => overlap(x.box, r.box))
    if (!m) { merged.push({ ...r, depth: [...r.depth] as [number, number] }); continue }
    const depth: [number, number] = [Math.min(m.depth[0], r.depth[0]), Math.max(m.depth[1], r.depth[1])]
    const box = { minx: Math.min(m.box.minx, r.box.minx), miny: Math.min(m.box.miny, r.box.miny), maxx: Math.max(m.box.maxx, r.box.maxx), maxy: Math.max(m.box.maxy, r.box.maxy) }
    if (r.value < m.value - 1e-9) Object.assign(m, r)
    m.depth = depth
    m.box = box
  }
  return merged
}

// A part analysed once is reused for identical copies (nested sheets): keyed by geometry relative to its first point.
const partCache = new Map<string, ThinRaw[]>()
const q5 = (n: number) => n.toFixed(5)
const ser = (l: Loop) => l.map((s) => s.kind === 'line'
  ? `L${q5(s.a.x)},${q5(s.a.y)},${q5(s.b.x)},${q5(s.b.y)}`
  : `A${q5(s.a.x)},${q5(s.a.y)},${q5(s.b.x)},${q5(s.b.y)},${q5(s.c.x)},${q5(s.c.y)},${q5(s.r)},${s.ccw ? 1 : 0}`).join(';')

function thinPlacesCached(inp: PartInput, t: number): ThinRaw[] {
  const o = inp.profiles[0]?.[0]?.a ?? { x: 0, y: 0 }
  const sh = (l: Loop) => shiftLoop(l, -o.x, -o.y)
  const rel: PartInput = {
    thickness: inp.thickness,
    profiles: inp.profiles.map(sh),
    openings: inp.openings.map(sh),
    pockets: inp.pockets.map((p) => ({ loop: sh(p.loop), islands: p.islands.map(sh), floorZ: p.floorZ })),
  }
  const key = [q5(t), q5(inp.thickness), rel.profiles.map(ser).join('|'), rel.openings.map(ser).sort().join('|'),
    rel.pockets.map((p) => `${q5(p.floorZ)}:${ser(p.loop)}/${p.islands.map(ser).join('/')}`).sort().join('|')].join('#')
  let res = partCache.get(key)
  if (!res) {
    res = thinPlaces(rel, t)
    partCache.set(key, res)
    if (partCache.size > 200) partCache.delete(partCache.keys().next().value as string)
  }
  const mv = (p: V) => ({ x: p.x + o.x, y: p.y + o.y })
  return res.map((r) => ({
    ...r, at: mv(r.at), depth: [...r.depth] as [number, number],
    box: { minx: r.box.minx + o.x, maxx: r.box.maxx + o.x, miny: r.box.miny + o.y, maxy: r.box.maxy + o.y },
  }))
}

// ------------------------------------------------------------------ messages

const f3 = (n: number) => n.toFixed(3)
const zf = (d: number) => (Math.abs(d) < 5e-5 ? 'Z 0' : `Z -${f3(d)}`)

function levelText(depth: [number, number], thickness: number): string {
  if (depth[0] < 1e-4 && depth[1] > thickness - 1e-4) return `through the full thickness (Z 0 to ${zf(thickness)})`
  if (depth[0] < 1e-4) return `between Z 0 and ${zf(depth[1])} (top surface level, beside the pockets)`
  return `between ${zf(depth[0])} and ${zf(depth[1])} (below the pocket floor at ${zf(depth[0])})`
}

const WHAT: Record<ThinRaw['kind'], { name: string; fix: string }> = {
  wall: { name: 'wall', fix: 'move the opening or pocket away from the part edge so the wall is thicker' },
  web: { name: 'web between openings', fix: 'move the holes or cutouts further apart' },
  rib: { name: 'rib', fix: 'widen the rib or move the pockets apart' },
  tab: { name: 'tab', fix: 'widen the tab or remove it from the model' },
}

function thinMessage(part: string, r: ThinRaw, sev: 'error' | 'warning', limit: number, s: FragileSettings, thickness: number): string {
  const w = WHAT[r.kind]
  const where = `at X ${f3(r.at.x)} Y ${f3(r.at.y)}, ${levelText(r.depth, thickness)}`
  const what = r.pointDeg !== undefined
    ? `thin ${w.name}: it comes to a sharp ${r.pointDeg.toFixed(0)} degree point (0.000 in at the tip; corners sharper than 30 degrees count as thin)`
    : `thin ${w.name} ${f3(r.value)} in thick`
  if (sev === 'error')
    return `${part}: ${what} ${where} - below the ${f3(limit)} in block limit. Material this thin breaks, bends or tears out while it is cut. `
      + `To fix: ${w.fix} (at least ${f3(limit)} in, ${f3(Math.max(limit, s.thinWarn))} in recommended), or switch off the feature that makes it. The limit is "Thin block" under Operation.`
  return `${part}: ${what} ${where} - below the ${f3(limit)} in warning limit. It may flex, chatter or break while it is cut. `
    + `To fix: ${w.fix} (at least ${f3(limit)} in), or switch off the feature that makes it; cut slowly if you keep it. The limit is "Thin warn" under Operation.`
}

// ------------------------------------------------------------------ the analysis

function analyze(det: Detection, s: FragileSettings, on: (f: Feature) => boolean): FragileResult {
  const findings: FragileFinding[] = []
  const thin = Math.max(s.thinWarn, s.thinBlock)
  const grade = (v: number): ['error' | 'warning', number] | null => {
    if (s.thinBlock > 0 && v < s.thinBlock - CHORD_ALLOWANCE) return ['error', s.thinBlock]
    if (s.thinWarn > 0 && v < s.thinWarn - CHORD_ALLOWANCE) return ['warning', s.thinWarn]
    return null
  }
  const names = [...new Set(det.parts.map((p) => p.name))]
  for (const part of names) {
    const thickness = Math.max(...det.parts.filter((p) => p.name === part).map((p) => p.thickness))
    if (!finite(thickness) || thickness <= 0) continue
    const fs = det.features.filter((f) => f.part === part)
    const profiles = fs.filter((f) => f.kind === 'profile').map((f) => f.loop)
    if (!profiles.length) continue
    const openings = fs.filter((f) => (f.kind === 'hole' || f.kind === 'cutout') && on(f)).map((f) => f.loop)
    const pockets = fs.filter((f) => f.kind === 'pocket' && on(f) && finite(f.floorZ) && f.floorZ! > 1e-4 && f.floorZ! < thickness - 1e-4)
    const own: FragileFinding[] = []

    if (thin > 0) {
      const raws = thinPlacesCached({ thickness, profiles, openings, pockets: pockets.map((f) => ({ loop: f.loop, islands: f.islands ?? [], floorZ: f.floorZ! })) }, thin)
      for (const r of raws) {
        const g = grade(r.value)
        if (!g) continue
        own.push({ part, kind: r.kind, severity: g[0], value: r.value, limit: g[1], at: r.at, depth: r.depth, pointDeg: r.pointDeg, message: thinMessage(part, r, g[0], g[1], s, thickness) })
      }
    }

    // Floor skins: a blind floor's height above the sheet bottom (a floor at 0 is a through cut).
    if (thin > 0) {
      for (const f of pockets) {
        const v = f.floorZ!
        const g = grade(v)
        if (!g) continue
        const at = regionPoint(f.loop, f.islands ?? [])
        const msg = g[0] === 'error'
          ? `${part}: floor skin under "${f.label}" is only ${f3(v)} in thick (the floor at ${zf(thickness - v)} is ${f3(v)} in above the sheet bottom) at X ${f3(at.x)} Y ${f3(at.y)} - below the ${f3(g[1])} in block limit. The bit can break through or the skin can tear or lift. To fix: make the pocket shallower (leave at least ${f3(g[1])} in, ${f3(Math.max(g[1], s.thinWarn))} in recommended), cut it through, or switch it off. The limit is "Thin block" under Operation.`
          : `${part}: floor skin under "${f.label}" is ${f3(v)} in thick (the floor at ${zf(thickness - v)} is ${f3(v)} in above the sheet bottom) at X ${f3(at.x)} Y ${f3(at.y)} - below the ${f3(g[1])} in warning limit. It may flex or tear and shows sheet thickness variation. To fix: make the pocket shallower (leave at least ${f3(g[1])} in) or check the sheet thickness before cutting. The limit is "Thin warn" under Operation.`
        own.push({ part, kind: 'floor', severity: g[0], value: v, limit: g[1], at, depth: [thickness - v, thickness - v], message: msg })
      }
    }

    // Small parts (once cut free): bounding box below the limit in either direction. Warning only.
    if (s.smallPartWarn > 0) {
      for (const f of fs.filter((x) => x.kind === 'profile' && on(x))) {
        const b = exactBBox(f.loop)
        const w = b.maxx - b.minx, h = b.maxy - b.miny
        const lim = s.smallPartWarn
        if (!(w < lim - 1e-6 || h < lim - 1e-6)) continue
        const dir = w < lim - 1e-6 && h < lim - 1e-6 ? 'X and Y' : w < lim - 1e-6 ? 'X' : 'Y'
        own.push({
          part, kind: 'small', severity: 'warning', value: Math.min(w, h), limit: lim,
          at: { x: (b.minx + b.maxx) / 2, y: (b.miny + b.maxy) / 2 },
          message: `${part} is only ${f3(w)} x ${f3(h)} in (below the ${+lim.toFixed(3)} in small-part limit in ${dir}), centred at X ${f3((b.minx + b.maxx) / 2)} Y ${f3((b.miny + b.maxy) / 2)}. Once its outline is cut free it can come loose, be thrown by the bit or be cut up. To fix: hold it down (screws, tabs, onion skin or vacuum) or nest it with tabs; cut it last. The limit is "Small part" under Operation.`,
        })
      }
    }

    // Worst first; at most 6 warnings per part, blocks always listed.
    own.sort((a, b) => (a.severity === b.severity ? a.value - b.value || a.at.x - b.at.x || a.at.y - b.at.y : a.severity === 'error' ? -1 : 1))
    const errs = own.filter((x) => x.severity === 'error')
    const warns = own.filter((x) => x.severity === 'warning')
    findings.push(...errs, ...warns.slice(0, MAX_WARNINGS_PER_PART))
    if (warns.length > MAX_WARNINGS_PER_PART) {
      const more = warns.length - MAX_WARNINGS_PER_PART
      findings.push({
        part, kind: warns[MAX_WARNINGS_PER_PART].kind, severity: 'warning', value: warns[MAX_WARNINGS_PER_PART].value, limit: s.thinWarn,
        at: warns[MAX_WARNINGS_PER_PART].at,
        message: `${part}: ${more} more fragile place${more === 1 ? '' : 's'} below the warning limits ${more === 1 ? 'is' : 'are'} not listed (only the ${MAX_WARNINGS_PER_PART} worst are shown).`,
      })
    }
  }
  return {
    findings,
    errors: findings.filter((x) => x.severity === 'error').map((x) => x.message),
    warnings: findings.filter((x) => x.severity === 'warning').map((x) => x.message),
  }
}

/** A point inside a pocket's region (outer minus islands). */
function regionPoint(outer: Loop, islands: Loop[]): V {
  const reg = region(outer, islands)
  const inner = offset(reg, -0.001)
  const use = inner.length ? inner : reg
  const b = boxOf(use)
  const c = { x: (b.minx + b.maxx) / 2, y: (b.miny + b.maxy) / 2 }
  const pcs = pieces(use)
  if (pcs.some((p) => inPiece(p, c.x, c.y))) return c
  // scanline through the middle: midpoint of the first inside interval
  const xs: number[] = []
  for (const p of use) for (let i = 0; i < p.length; i++) {
    const a = p[i], q = p[(i + 1) % p.length]
    const ay = a.Y / S, qy = q.Y / S
    if ((ay > c.y) !== (qy > c.y)) xs.push(a.X / S + ((c.y - ay) / (qy - ay)) * (q.X / S - a.X / S))
  }
  xs.sort((m, n) => m - n)
  return xs.length >= 2 ? { x: (xs[0] + xs[1]) / 2, y: c.y } : c
}

/** Forget cached results (tests measure cold timings with it). */
export function clearFragileCache() { partCache.clear() }

// Per-Detection cache: the UI regenerates for every tool on each change; the analysis does not depend on the tool.
const detCache = new WeakMap<Detection, Map<string, FragileResult>>()

/**
 * Thin material, thin floor skins and small parts of the enabled features (all features when `enabled` is not
 * given). Errors (below thinBlock) block the file; warnings are shown.
 */
export function analyzeFragile(det: Detection, s: FragileSettings, enabled?: Set<string>): FragileResult {
  const on = (f: Feature) => f.supported && (enabled ? enabled.has(f.id) : f.enabled)
  const key = [s.thinWarn, s.thinBlock, s.smallPartWarn].join(',') + '|' + det.features.filter(on).map((f) => f.id).join(',')
  let m = detCache.get(det)
  if (!m) { m = new Map(); detCache.set(det, m) }
  let res = m.get(key)
  if (!res) {
    res = analyze(det, s, on)
    m.set(key, res)
    if (m.size > 32) m.delete(m.keys().next().value as string)
  }
  return res
}
