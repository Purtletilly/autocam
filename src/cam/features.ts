// Turn parsed flat-sheet B-rep faces into machinable features.
//
// Orientation convention for every Loop stored here: material on the LEFT of travel.
// Outer profiles are CCW, hole/cutout boundaries are CW.

import {
  Arc, asCircle, interiorPoint, Loop, loopBBox, pointInPoly, polyArea, reverseLoop, sampleLoop, shiftLoop, V,
} from '../geom'
import { PlanarFace, StepModel } from '../step/parser'

export type FeatureKind = 'profile' | 'hole' | 'cutout' | 'pocket' | 'backside'

export interface Feature {
  id: string
  kind: FeatureKind
  label: string
  part: string
  /** Boundary, material-left orientation. For pockets: the region to remove, CCW. */
  loop: Loop
  /** Pockets only: islands inside the region (CW). */
  islands?: Loop[]
  /** Pockets only: floor height above the sheet bottom. */
  floorZ?: number
  /** Holes only. */
  center?: V
  diameter?: number
  enabled: boolean
  /** False when this build cannot generate a toolpath for the feature. */
  supported: boolean
  note?: string
}

export interface PartInfo {
  name: string
  thickness: number
  bbox: { minx: number; miny: number; maxx: number; maxy: number }
}

export interface Detection {
  parts: PartInfo[]
  features: Feature[]
  warnings: string[]
  /** Blocking problems found while importing (copied from the STEP model) or detecting features. */
  errors?: string[]
  unitName: string
}

const Z_TOL = 1e-4

interface ClassifiedFace {
  z: number
  outer: Loop
  inners: Loop[]
}

function classify(f: PlanarFace): ClassifiedFace {
  const areas = f.loops.map((l) => polyArea(sampleLoop(l)))
  let oi = 0
  areas.forEach((a, i) => { if (Math.abs(a) > Math.abs(areas[oi])) oi = i })
  const norm = (l: Loop, a: number, wantCCW: boolean) => ((a > 0) === wantCCW ? l : reverseLoop(l))
  return {
    z: f.z,
    outer: norm(f.loops[oi], areas[oi], true),
    inners: f.loops.filter((_, i) => i !== oi).map((l) => norm(l, areas[f.loops.indexOf(l)], false)),
  }
}

export function detectFeatures(model: StepModel): Detection {
  const warnings = [...model.warnings]
  const errors = [...(model.errors ?? [])]
  const parts: PartInfo[] = []
  const features: Feature[] = []
  let n = 0

  for (const solid of model.solids) {
    const up = solid.faces.filter((f) => f.nz === 1).map(classify)
    const down = solid.faces.filter((f) => f.nz === -1).map(classify)
    if (!up.length || !down.length) {
      errors.push(`${solid.name}: no flat top/bottom faces found - is the sheet lying flat (thickness along Z)?`)
      continue
    }
    if (solid.otherFaces)
      warnings.push(`${solid.name}: ${solid.otherFaces} face(s) are not flat-sheet geometry (slopes, cones, splines...) and are ignored.`)

    const zTop = Math.max(...up.map((f) => f.z))
    const zBot = Math.min(...down.map((f) => f.z))
    const thickness = zTop - zBot

    const bottoms = down.filter((f) => Math.abs(f.z - zBot) < Z_TOL)
    const bb = bottoms.map((f) => loopBBox(f.outer))
    parts.push({
      name: solid.name,
      thickness,
      bbox: {
        minx: Math.min(...bb.map((b) => b.minx)), miny: Math.min(...bb.map((b) => b.miny)),
        maxx: Math.max(...bb.map((b) => b.maxx)), maxy: Math.max(...bb.map((b) => b.maxy)),
      },
    })

    // Is a point (seen from above) covered by any upward-facing surface?
    const upPolys = up.map((f) => ({ f, outer: sampleLoop(f.outer), inners: f.inners.map((l) => sampleLoop(l)) }))
    const covered = (p: V) =>
      upPolys.some(({ outer, inners }) => pointInPoly(p, outer) && !inners.some((h) => pointInPoly(p, h)))

    for (const bf of bottoms) {
      features.push({
        id: `f${n++}`, kind: 'profile', part: solid.name, loop: bf.outer, enabled: true, supported: true,
        label: `Outer profile (${bf.outer.length} segments)`,
      })
      for (const inner of bf.inners) {
        const pt = interiorPoint(sampleLoop(inner))
        if (covered(pt)) {
          features.push({
            id: `f${n++}`, kind: 'backside', part: solid.name, loop: inner, enabled: false, supported: false,
            label: 'Feature on the underside', note: 'Not open from the top - needs the sheet flipped.',
          })
          continue
        }
        const circle = asCircle(inner)
        if (circle) {
          features.push({
            id: `f${n++}`, kind: 'hole', part: solid.name, loop: [circle], center: circle.c,
            diameter: circle.r * 2, enabled: true, supported: true,
            label: `Hole Ø${(circle.r * 2).toFixed(4)}"`,
          })
        } else {
          features.push({
            id: `f${n++}`, kind: 'cutout', part: solid.name, loop: inner, enabled: true, supported: true,
            label: `Cutout (${inner.length} segments)`,
          })
        }
      }
    }

    // Floors between the bottom and the top surface are pockets / shoulders.
    for (const f of up) {
      if (f.z > zBot + Z_TOL && f.z < zTop - Z_TOL) {
        const depth = zTop - f.z
        const round = asCircle(f.outer)
        features.push({
          id: `f${n++}`, kind: 'pocket', part: solid.name, loop: f.outer, islands: f.inners, floorZ: f.z - zBot,
          enabled: true, supported: true,
          label: round && !f.inners.length
            ? `Blind hole Ø${(round.r * 2).toFixed(4)}" × ${depth.toFixed(4)}" deep`
            : round
              ? `Round pocket Ø${(round.r * 2).toFixed(4)}" × ${depth.toFixed(4)}" deep`
              : `Pocket ${depth.toFixed(4)}" deep`,
          note: f.inners.length ? `${f.inners.length} island/hole${f.inners.length > 1 ? 's' : ''} left uncut` : undefined,
        })
      }
    }
  }

  if (!features.length && !warnings.length && !errors.length) warnings.push('No machinable features found.')
  return { parts, features, warnings, errors, unitName: model.unitName }
}

/** Move everything by (dx, dy) - used to put machine zero where the shop wants it. */
export function translateDetection(det: Detection, dx: number, dy: number): Detection {
  if (!dx && !dy) return det
  return {
    ...det,
    parts: det.parts.map((p) => ({ ...p, bbox: { minx: p.bbox.minx + dx, maxx: p.bbox.maxx + dx, miny: p.bbox.miny + dy, maxy: p.bbox.maxy + dy } })),
    features: det.features.map((f) => ({
      ...f,
      loop: shiftLoop(f.loop, dx, dy),
      islands: f.islands?.map((l) => shiftLoop(l, dx, dy)),
      center: f.center ? { x: f.center.x + dx, y: f.center.y + dy } : undefined,
    })),
  }
}

export type Corner = 'bl' | 'br' | 'tl' | 'tr'

/** Exact quarter-turn (CCW) of a point about the origin. */
const quarter = (p: V, k: number): V => {
  switch (((k % 4) + 4) % 4) {
    case 1: return { x: -p.y, y: p.x }
    case 2: return { x: -p.x, y: -p.y }
    case 3: return { x: p.y, y: -p.x }
    default: return p
  }
}

const rotateLoop = (l: Loop, k: number): Loop =>
  l.map((s) => s.kind === 'line'
    ? { kind: 'line', a: quarter(s.a, k), b: quarter(s.b, k) }
    : { kind: 'arc', a: quarter(s.a, k), b: quarter(s.b, k), c: quarter(s.c, k), r: s.r, ccw: s.ccw })

/** Rotate the whole drawing by k quarter turns counter-clockwise (negative = clockwise). */
export function rotateDetection(det: Detection, turns: number): Detection {
  if (((turns % 4) + 4) % 4 === 0) return det
  return {
    ...det,
    parts: det.parts.map((p) => {
      const c = [
        quarter({ x: p.bbox.minx, y: p.bbox.miny }, turns), quarter({ x: p.bbox.maxx, y: p.bbox.maxy }, turns),
      ]
      return {
        ...p,
        bbox: {
          minx: Math.min(c[0].x, c[1].x), maxx: Math.max(c[0].x, c[1].x),
          miny: Math.min(c[0].y, c[1].y), maxy: Math.max(c[0].y, c[1].y),
        },
      }
    }),
    features: det.features.map((f) => ({
      ...f,
      loop: rotateLoop(f.loop, turns),
      islands: f.islands?.map((l) => rotateLoop(l, turns)),
      center: f.center ? quarter(f.center, turns) : undefined,
    })),
  }
}

export interface Placed {
  det: Detection
  /** Bounding box of the whole cut file after placement (datum corner is 0,0). */
  extents: { minx: number; miny: number; maxx: number; maxy: number }
}

/**
 * Rotate the drawing, then put the chosen corner of the cut file's bounding box at X0 Y0.
 * Coordinates are negative on the far side of a right/top datum, as they are on the machine.
 */
export function placeDetection(det: Detection, turns: number, corner: Corner): Placed {
  const rot = rotateDetection(det, turns)
  const minx = Math.min(...rot.parts.map((p) => p.bbox.minx)), maxx = Math.max(...rot.parts.map((p) => p.bbox.maxx))
  const miny = Math.min(...rot.parts.map((p) => p.bbox.miny)), maxy = Math.max(...rot.parts.map((p) => p.bbox.maxy))
  const dx = corner.endsWith('l') ? -minx : -maxx
  const dy = corner.startsWith('b') ? -miny : -maxy
  return {
    det: translateDetection(rot, dx, dy),
    extents: { minx: minx + dx, maxx: maxx + dx, miny: miny + dy, maxy: maxy + dy },
  }
}

export function circleOf(f: Feature): Arc | null {
  return f.kind === 'hole' ? (f.loop[0] as Arc) : null
}
