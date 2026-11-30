// The finished sheet, built from parseStep faces ONLY (never from the generator's feature detection).
//
// Seen from above, a point inside a part's silhouette (the outer loop of its bottom face) has the height of the
// highest up-facing face covering it; inside the silhouette with no up-face above it, it is a through opening.
// Outside every silhouette is waste. The placement (quarter turns + datum corner) is computed here with an
// exact bounding box, independently of the generator's placeDetection.

import type { Loop, Seg } from '../geom'
import type { StepModel } from '../step/parser'
import { GridSpec } from './heightmap'
import { Issues } from './types'
import { Box, distSeg, emptyBox, growBox, inPoly, loopBox, loopPolygon, P, polyArea, segPolyline } from './vgeom'

export type Corner = 'bl' | 'br' | 'tl' | 'tr'

/** Machine = quarter-turn(STEP) + (dx, dy). */
export interface Placement { turns: number; corner: Corner; dx: number; dy: number }

const quarter = (x: number, y: number, k: number): [number, number] => {
  switch (((k % 4) + 4) % 4) {
    case 1: return [-y, x]
    case 2: return [-x, -y]
    case 3: return [y, -x]
    default: return [x, y]
  }
}

export function transformLoop(l: Loop, turns: number, dx = 0, dy = 0): Loop {
  const t = (p: { x: number; y: number }) => { const [x, y] = quarter(p.x, p.y, turns); return { x: x + dx, y: y + dy } }
  return l.map((s): Seg => s.kind === 'line'
    ? { kind: 'line', a: t(s.a), b: t(s.b) }
    : { kind: 'arc', a: t(s.a), b: t(s.b), c: t(s.c), r: s.r, ccw: s.ccw })
}

export interface TFace { z: number; loops: Loop[] }

export interface TPart {
  name: string
  zTop: number
  zBot: number
  /** Outer loops of the bottom faces (in STEP coordinates). */
  outlines: Loop[]
  /** Up-facing faces (STEP coordinates). */
  up: TFace[]
}

/** Parts of a STEP model as the verifier sees them; problems that make the target untrustworthy are S13 errors. */
export function stepParts(model: StepModel, issues: Issues): TPart[] {
  const parts: TPart[] = []
  const errs = (model as { errors?: string[] }).errors
  for (const e of errs ?? []) issues.error('S13', `STEP: ${e}`)
  for (const w of model.warnings) {
    if (/unsupported|chord|transform|assum/i.test(w)) issues.error('S13', `STEP geometry cannot be checked exactly: ${w}`)
  }
  for (const s of model.solids) {
    if (s.otherFaces) issues.error('S13', `${s.name}: ${s.otherFaces} face(s) are not flat-sheet geometry; the verifier cannot build its target.`)
    const up = s.faces.filter((f) => f.nz === 1)
    const down = s.faces.filter((f) => f.nz === -1)
    if (!up.length || !down.length) { issues.error('S13', `${s.name}: no flat top and bottom faces.`); continue }
    const zTop = Math.max(...up.map((f) => f.z))
    const zBot = Math.min(...down.map((f) => f.z))
    const outlines = down.filter((f) => Math.abs(f.z - zBot) < 1e-4).map((f) => {
      let best = f.loops[0], ba = -1
      for (const l of f.loops) { const a = Math.abs(polyArea(loopPolygon(l, 1e-3))); if (a > ba) { ba = a; best = l } }
      return best
    })
    parts.push({ name: s.name, zTop, zBot, outlines, up: up.map((f) => ({ z: f.z, loops: f.loops })) })
  }
  if (!parts.length) issues.error('S13', 'The STEP file has no parts the verifier can read.')
  return parts
}

/** Placement of the cut file: rotate by quarter turns, then put the chosen corner of the exact bounding box at 0,0. */
export function placementFor(parts: TPart[], turns: number, corner: Corner): Placement {
  const b = emptyBox()
  for (const p of parts) for (const o of p.outlines) loopBox(transformLoop(o, turns), b)
  const dx = corner.endsWith('l') ? -b.minx : -b.maxx
  const dy = corner.startsWith('b') ? -b.miny : -b.maxy
  return { turns, corner, dx: dx + 0, dy: dy + 0 }
}

export const CLS_WASTE = 0
export const CLS_PART = 1
export const CLS_OPENING = 2

export interface Target {
  grid: GridSpec
  /** Per cell: CLS_WASTE / CLS_PART / CLS_OPENING. */
  cls: Uint8Array
  /** Finished height per cell relative to the sheet top (0 = top, -thickness = through). Waste: NaN. */
  height: Float32Array
  /** Index of the part owning the cell (silhouette), or -1. Waste cells: nearest part within the ring band. */
  part: Int16Array
  /** Distance to the nearest plan edge of any face (capped at `band`). */
  edgeDist: Float32Array
  /** Distance to the nearest WALL: an edge with higher finished material across it (open part edges excluded). */
  wallDist: Float32Array
  /** Waste cells: distance to the nearest part outline (capped at `band`). */
  outlineDist: Float32Array
  /** 1 where the user switched the feature off (no completeness required). */
  excluded: Uint8Array
  band: number
  thickness: number
  parts: { name: string; box: Box; outlineExcluded: boolean }[]
  /** Exact box of all outlines in machine coordinates (the cut file's extents). */
  box: Box
  placement: Placement
}

export interface Excluded {
  /** Regions (STEP coordinates) the user switched off: removal is not required inside them. */
  loops?: Loop[]
  /** Part names whose outline the user switched off: separation is not required. */
  outlines?: string[]
}

/** Scan-fill a set of polygons (even-odd) row by row; calls fill(row, i0, i1) for every covered cell run. */
export function scanFill(g: GridSpec, polys: P[][], fill: (row: number, i0: number, i1: number) => void) {
  let ylo = Infinity, yhi = -Infinity
  for (const p of polys) for (const q of p) { if (q.y < ylo) ylo = q.y; if (q.y > yhi) yhi = q.y }
  const j0 = Math.max(0, Math.ceil((ylo - g.y0) / g.cell - 0.5) - 1)
  const j1 = Math.min(g.rows - 1, Math.floor((yhi - g.y0) / g.cell - 0.5) + 1)
  if (j1 < j0) return
  const rows: number[][] = Array.from({ length: j1 - j0 + 1 }, () => [])
  for (const p of polys) {
    for (let i = 0, k = p.length - 1; i < p.length; k = i++) {
      const a = p[k], b = p[i]
      if (a.y === b.y) continue
      const lo = Math.min(a.y, b.y), hi = Math.max(a.y, b.y)
      // Half-open rule: a vertex exactly on a row centre is counted once. The row range is widened by one so the
      // exact test below alone decides (rounding the range separately dropped rows through vertices).
      const r0 = Math.max(j0, Math.ceil((lo - g.y0) / g.cell - 0.5) - 1)
      const r1 = Math.min(j1, Math.floor((hi - g.y0) / g.cell - 0.5) + 1)
      for (let j = r0; j <= r1; j++) {
        const y = g.y0 + (j + 0.5) * g.cell
        if (!((a.y > y) !== (b.y > y))) continue
        rows[j - j0].push(a.x + ((y - a.y) / (b.y - a.y)) * (b.x - a.x))
      }
    }
  }
  for (let j = j0; j <= j1; j++) {
    const xs = rows[j - j0].sort((m, n) => m - n)
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const i0 = Math.max(0, Math.ceil((xs[k] - g.x0) / g.cell - 0.5))
      const i1 = Math.min(g.cols - 1, Math.floor((xs[k + 1] - g.x0) / g.cell - 0.5))
      if (i1 >= i0) fill(j, i0, i1)
    }
  }
}

/** Write min(current, distance to the polyline) into field for cells within `band` of it. */
function distBand(g: GridSpec, field: Float32Array, pts: P[], band: number, onSet?: (c: number) => void) {
  for (let k = 0; k + 1 < pts.length; k++) {
    const a = pts[k], b = pts[k + 1]
    const i0 = Math.max(0, Math.ceil((Math.min(a.x, b.x) - band - g.x0) / g.cell - 0.5))
    const i1 = Math.min(g.cols - 1, Math.floor((Math.max(a.x, b.x) + band - g.x0) / g.cell - 0.5))
    const j0 = Math.max(0, Math.ceil((Math.min(a.y, b.y) - band - g.y0) / g.cell - 0.5))
    const j1 = Math.min(g.rows - 1, Math.floor((Math.max(a.y, b.y) + band - g.y0) / g.cell - 0.5))
    for (let j = j0; j <= j1; j++) {
      const y = g.y0 + (j + 0.5) * g.cell
      for (let i = i0; i <= i1; i++) {
        const c = j * g.cols + i
        const d = distSeg(g.x0 + (i + 0.5) * g.cell, y, a.x, a.y, b.x, b.y)
        if (d < field[c]) { field[c] = d; onSet?.(c) }
      }
    }
  }
}

/** Build the target on the given grid (machine coordinates). */
export function buildTarget(parts: TPart[], pl: Placement, grid: GridSpec, toolRadius: number, issues: Issues, excl: Excluded = {}): Target {
  const n = grid.cols * grid.rows
  const cls = new Uint8Array(n)
  const height = new Float32Array(n).fill(NaN)
  const part = new Int16Array(n).fill(-1)
  const band = Math.max(0.35 * toolRadius + 2 * grid.cell, 3.5 * grid.cell, 0.012)
  const edgeDist = new Float32Array(n).fill(band)
  const wallDist = new Float32Array(n).fill(band)
  const outlineDist = new Float32Array(n).fill(band)
  const excluded = new Uint8Array(n)
  const tf = (l: Loop) => transformLoop(l, pl.turns, pl.dx, pl.dy)

  const thickness = parts.length ? parts[0].zTop - parts[0].zBot : 0
  for (const p of parts) {
    if (Math.abs(p.zTop - p.zBot - thickness) > 1e-4)
      issues.error('S5', `Parts have different thicknesses (${p.name} is ${(p.zTop - p.zBot).toFixed(4)} in, ${parts[0].name} is ${thickness.toFixed(4)} in): one file cannot cut both.`, {}, 'S5|mixed')
  }

  const box = emptyBox()
  const partInfo: Target['parts'] = []
  const sil: { k: number; polys: P[][]; box: Box }[] = []
  parts.forEach((p, k) => {
    const outs = p.outlines.map(tf)
    const b = emptyBox()
    for (const o of outs) loopBox(o, b)
    growBox(box, b.minx, b.miny); growBox(box, b.maxx, b.maxy)
    partInfo.push({ name: p.name, box: b, outlineExcluded: !!excl.outlines?.includes(p.name) })
    const polys = outs.map((o) => loopPolygon(o))
    sil.push({ k, polys, box: b })
    // Silhouette: through opening until an up-face says otherwise.
    for (const poly of polys) {
      scanFill(grid, [poly], (j, i0, i1) => {
        for (let i = i0; i <= i1; i++) {
          const c = j * grid.cols + i
          if (part[c] >= 0 && part[c] !== k)
            issues.error('S13', `Parts ${parts[part[c]].name} and ${p.name} overlap on the sheet.`, {}, 'S13|overlap')
          cls[c] = CLS_OPENING; height[c] = -thickness; part[c] = k
        }
      })
    }
    // Up-faces, lowest first so the highest face covering a cell wins.
    const ups = [...p.up].sort((a, b2) => a.z - b2.z)
    for (const f of ups) {
      const h = f.z - p.zTop
      scanFill(grid, f.loops.map((l) => loopPolygon(tf(l))), (j, i0, i1) => {
        for (let i = i0; i <= i1; i++) {
          const c = j * grid.cols + i
          if (part[c] !== k) continue // an up-face outside the silhouette would be an undercut; ignore
          cls[c] = CLS_PART; height[c] = h
        }
      })
    }
  })

  // Point classification (exact, from polygons) used to tell walls from open edges.
  const upPolys = parts.map((p) => p.up.map((f) => ({ h: f.z - p.zTop, polys: f.loops.map((l) => loopPolygon(tf(l), 2e-4)) })))
  const heightAt = (x: number, y: number): number => {
    for (const s of sil) {
      if (x < s.box.minx || x > s.box.maxx || y < s.box.miny || y > s.box.maxy) continue
      if (!s.polys.some((q) => inPoly(x, y, q))) continue
      let best = -Infinity
      for (const f of upPolys[s.k]) {
        let inside = false
        for (const q of f.polys) if (inPoly(x, y, q)) inside = !inside
        if (inside && f.h > best) best = f.h
      }
      return best === -Infinity ? -thickness : best
    }
    return NaN // waste
  }

  // Edge distance fields.
  parts.forEach((p, k) => {
    for (const f of p.up) {
      for (const l of f.loops) {
        for (const s of tf(l)) {
          const pts = segPolyline(s, 2.5e-4)
          distBand(grid, edgeDist, pts, band)
          // Wall = finished material higher than this face on the other side. Probe the middle of the segment.
          const m = pts[Math.floor(pts.length / 2)], m2 = pts[Math.max(0, Math.floor(pts.length / 2) - 1)]
          const tx = m.x - m2.x, ty = m.y - m2.y, tl = Math.hypot(tx, ty) || 1
          const nx = -ty / tl * 0.003, ny = tx / tl * 0.003
          const h1 = heightAt(m.x + nx, m.y + ny), h2 = heightAt(m.x - nx, m.y - ny)
          const open = Number.isNaN(h1) || Number.isNaN(h2)
          if (!open) distBand(grid, wallDist, pts, band)
        }
      }
    }
    for (const o of p.outlines) {
      for (const s of tf(o)) {
        const pts = segPolyline(s, 2.5e-4)
        distBand(grid, edgeDist, pts, band)
        distBand(grid, outlineDist, pts, band, (c) => { if (cls[c] === CLS_WASTE) part[c] = k })
      }
    }
  })

  // Excluded regions.
  for (const l of excl.loops ?? []) {
    scanFill(grid, [loopPolygon(tf(l))], (j, i0, i1) => { for (let i = i0; i <= i1; i++) excluded[j * grid.cols + i] = 1 })
  }

  return { grid, cls, height, part, edgeDist, wallDist, outlineDist, excluded, band, thickness, parts: partInfo, box, placement: pl }
}
