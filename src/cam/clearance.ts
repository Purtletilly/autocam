// Neighbour clearance (docs/REBUILD.md S-1, DECISIONS.md "Neighbour clearance").
//
// Before an operation is emitted, the tool disc swept along every cutting move (lines exact, arcs as chords with
// <= 5e-5 in error, plunge points included) must not overlap any OTHER part's finished material (its outline
// minus its through holes and cutouts) by more than CLEAR_TOL. Through cuts are also checked against their own
// part's finished material (an offset that runs through the part). Geometry here is self-contained on purpose:
// it only reads loops, so a bug in the offsetter or the pocket code cannot hide itself.

import type { Loop, V } from '../geom'
import type { Cmd } from './toolpath'
import type { Detection } from './features'

/** Overlap allowed between the tool disc and finished material (rounding of chords and offsets). */
export const CLEAR_TOL = 0.002
const ARC_CHORD = 5e-5
const LOOP_CHORD = 1e-4
const CELL = 0.25

interface Edge { ax: number; ay: number; bx: number; by: number }

export interface PartMaterial {
  part: string
  /** Outline polygons (CCW) and through openings (any orientation). */
  outlines: V[][]
  holes: V[][]
  minx: number; miny: number; maxx: number; maxy: number
  edges: Edge[]
  grid: Map<string, number[]>
}

const TAU = Math.PI * 2

/** Polyline of a loop with chord error <= tol (own sampler: independent of geom.ts). */
export function samplePoly(loop: Loop, tol: number): V[] {
  const pts: V[] = []
  for (const s of loop) {
    if (s.kind === 'line') { pts.push(s.a); continue }
    const a0 = Math.atan2(s.a.y - s.c.y, s.a.x - s.c.x)
    const a1 = Math.atan2(s.b.y - s.c.y, s.b.x - s.c.x)
    const full = Math.hypot(s.a.x - s.b.x, s.a.y - s.b.y) < 1e-9
    let sweep = s.ccw ? a1 - a0 : a0 - a1
    sweep = full ? TAU : ((sweep % TAU) + TAU) % TAU
    const n = chordCount(s.r, sweep, tol)
    for (let i = 0; i < n; i++) {
      const t = a0 + ((s.ccw ? 1 : -1) * sweep * i) / n
      pts.push({ x: s.c.x + s.r * Math.cos(t), y: s.c.y + s.r * Math.sin(t) })
    }
  }
  return pts
}

function chordCount(r: number, sweep: number, tol: number): number {
  if (!(r > tol)) return Math.max(1, Math.ceil(sweep / (Math.PI / 2)))
  const step = 2 * Math.acos(1 - tol / r)
  return Math.max(1, Math.ceil(sweep / Math.max(step, 1e-6)))
}

const key = (i: number, j: number) => `${i},${j}`

function buildMaterial(part: string, outlines: Loop[], holes: Loop[]): PartMaterial {
  const o = outlines.map((l) => samplePoly(l, LOOP_CHORD))
  const h = holes.map((l) => samplePoly(l, LOOP_CHORD))
  const edges: Edge[] = []
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const poly of [...o, ...h]) {
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length]
      edges.push({ ax: a.x, ay: a.y, bx: b.x, by: b.y })
      minx = Math.min(minx, a.x); maxx = Math.max(maxx, a.x); miny = Math.min(miny, a.y); maxy = Math.max(maxy, a.y)
    }
  }
  const grid = new Map<string, number[]>()
  edges.forEach((e, k) => {
    const i0 = Math.floor(Math.min(e.ax, e.bx) / CELL), i1 = Math.floor(Math.max(e.ax, e.bx) / CELL)
    const j0 = Math.floor(Math.min(e.ay, e.by) / CELL), j1 = Math.floor(Math.max(e.ay, e.by) / CELL)
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
      const c = grid.get(key(i, j))
      if (c) c.push(k); else grid.set(key(i, j), [k])
    }
  })
  return { part, outlines: o, holes: h, minx, miny, maxx, maxy, edges, grid }
}

/** Finished material of every part: outline(s) minus through holes and cutouts (as the STEP says, not as enabled). */
export function partMaterials(det: Detection): Map<string, PartMaterial> {
  const out = new Map<string, PartMaterial>()
  const names = [...new Set(det.parts.map((p) => p.name))]
  for (const name of names) {
    const fs = det.features.filter((f) => f.part === name)
    out.set(name, buildMaterial(
      name,
      fs.filter((f) => f.kind === 'profile').map((f) => f.loop),
      fs.filter((f) => f.kind === 'hole' || f.kind === 'cutout').map((f) => f.loop),
    ))
  }
  return out
}

function inPoly(x: number, y: number, p: V[]): boolean {
  let inside = false
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    const a = p[i], b = p[j]
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

function inside(m: PartMaterial, x: number, y: number): boolean {
  if (x < m.minx || x > m.maxx || y < m.miny || y > m.maxy) return false
  return m.outlines.some((p) => inPoly(x, y, p)) && !m.holes.some((p) => inPoly(x, y, p))
}

function ptSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy))
}

function orient(ax: number, ay: number, bx: number, by: number, cx: number, cy: number) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)
}

function segSeg(s: Edge, e: Edge): number {
  const d1 = orient(s.ax, s.ay, s.bx, s.by, e.ax, e.ay), d2 = orient(s.ax, s.ay, s.bx, s.by, e.bx, e.by)
  const d3 = orient(e.ax, e.ay, e.bx, e.by, s.ax, s.ay), d4 = orient(e.ax, e.ay, e.bx, e.by, s.bx, s.by)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0
  return Math.min(
    ptSeg(s.ax, s.ay, e.ax, e.ay, e.bx, e.by), ptSeg(s.bx, s.by, e.ax, e.ay, e.bx, e.by),
    ptSeg(e.ax, e.ay, s.ax, s.ay, s.bx, s.by), ptSeg(e.bx, e.by, s.ax, s.ay, s.bx, s.by),
  )
}

/** Distance from a point to the material boundary (all edges). */
function boundaryDist(m: PartMaterial, x: number, y: number): number {
  let best = Infinity
  for (const e of m.edges) best = Math.min(best, ptSeg(x, y, e.ax, e.ay, e.bx, e.by))
  return best
}

/**
 * Signed clearance of a tool-centre segment from the material: the smallest distance from the segment to the
 * boundary, negative (minus the deepest point's depth) when part of the segment lies inside the material.
 * Only computed exactly when it is below `reach`; otherwise returns `reach`.
 */
function segClearance(m: PartMaterial, s: Edge, reach: number): number {
  const lo = { x: Math.min(s.ax, s.bx) - reach, y: Math.min(s.ay, s.by) - reach }
  const hi = { x: Math.max(s.ax, s.bx) + reach, y: Math.max(s.ay, s.by) + reach }
  const inA = inside(m, s.ax, s.ay), inB = inside(m, s.bx, s.by)
  if (!inA && !inB && (hi.x < m.minx || lo.x > m.maxx || hi.y < m.miny || lo.y > m.maxy)) return reach
  let d = reach
  const seen = new Set<number>()
  const i0 = Math.floor(lo.x / CELL), i1 = Math.floor(hi.x / CELL), j0 = Math.floor(lo.y / CELL), j1 = Math.floor(hi.y / CELL)
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
    for (const k of m.grid.get(key(i, j)) ?? []) {
      if (seen.has(k)) continue
      seen.add(k)
      d = Math.min(d, segSeg(s, m.edges[k]))
    }
  }
  if (!inA && !inB && d > 0) return d
  // Some of the segment is inside the material: report how deep (sampled every 0.005 in).
  const n = Math.max(1, Math.ceil(Math.hypot(s.bx - s.ax, s.by - s.ay) / 0.005))
  let depth = 0
  for (let k = 0; k <= n; k++) {
    const x = s.ax + ((s.bx - s.ax) * k) / n, y = s.ay + ((s.by - s.ay) * k) / n
    if (inside(m, x, y)) depth = Math.max(depth, boundaryDist(m, x, y))
  }
  return -depth
}

/** Tool-centre path of the cutting moves of an operation (XY only, duplicates across depth passes removed). */
export function cuttingPath(cmds: Cmd[]): Edge[] {
  const out: Edge[] = []
  const seen = new Set<string>()
  const push = (ax: number, ay: number, bx: number, by: number) => {
    const k = [ax, ay, bx, by].map((n) => n.toFixed(6)).join(',')
    if (seen.has(k)) return
    seen.add(k)
    out.push({ ax, ay, bx, by })
  }
  let x = NaN, y = NaN
  for (const c of cmds) {
    if (c.t === 'rapidXY') { x = c.x; y = c.y } else if (c.t === 'plunge') {
      if (Number.isFinite(x)) push(x, y, x, y)
    } else if (c.t === 'cut') {
      push(x, y, c.x, c.y); x = c.x; y = c.y
    } else if (c.t === 'arc') {
      const cx = x + c.i, cy = y + c.j
      const r = Math.hypot(c.i, c.j)
      const a0 = Math.atan2(y - cy, x - cx)
      const full = Math.hypot(c.x - x, c.y - y) < 1e-6
      const raw = Math.atan2(c.y - cy, c.x - cx) - a0
      const sweep = c.cw ? (full ? -TAU : -(((-raw % TAU) + TAU) % TAU)) : (full ? TAU : ((raw % TAU) + TAU) % TAU)
      const n = chordCount(r, Math.abs(sweep), ARC_CHORD)
      let px = x, py = y
      for (let k = 1; k <= n; k++) {
        const t = a0 + (sweep * k) / n
        const qx = k === n ? c.x : cx + r * Math.cos(t), qy = k === n ? c.y : cy + r * Math.sin(t)
        push(px, py, qx, qy); px = qx; py = qy
      }
      x = c.x; y = c.y
    }
  }
  return out
}

export interface Clash {
  /** The part whose material the tool would cut. */
  part: string
  /** How far the tool disc reaches into that material (in). */
  overlap: number
  /** Signed distance from the tool centre path to the material (negative = centre inside it). */
  clearance: number
  at: V
}

/**
 * Worst clash of a tool-centre path with each given material, or nothing when the tool disc stays clear
 * (overlap <= CLEAR_TOL).
 */
export function clashes(path: Edge[], r: number, mats: PartMaterial[]): Clash[] {
  const out: Clash[] = []
  const reach = r + 0.01
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity
  for (const s of path) {
    minx = Math.min(minx, s.ax, s.bx); maxx = Math.max(maxx, s.ax, s.bx)
    miny = Math.min(miny, s.ay, s.by); maxy = Math.max(maxy, s.ay, s.by)
  }
  for (const m of mats) {
    if (maxx + reach < m.minx || minx - reach > m.maxx || maxy + reach < m.miny || miny - reach > m.maxy) continue
    let worst: Clash | null = null
    for (const s of path) {
      const d = segClearance(m, s, reach)
      if (r - d > CLEAR_TOL && (!worst || r - d > worst.overlap))
        worst = { part: m.part, overlap: r - d, clearance: d, at: { x: s.ax, y: s.ay } }
    }
    if (worst) out.push(worst)
  }
  return out
}
