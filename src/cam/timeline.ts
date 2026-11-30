// A time-ordered walk through a program: where the tool is at any moment.
// Durations use the same feeds and rapid speed as the cut-time estimate, so the two always agree.

import { Cmd, Program, RAPID_IPM } from './toolpath'

export interface Seg {
  /** Seconds from the start of the program. */
  t0: number
  t1: number
  kind: 'rapid' | 'plunge' | 'cut'
  /** Index into prog.ops. */
  op: number
  x0: number; y0: number; z0: number
  x1: number; y1: number; z1: number
  /** Present for arcs; sweep is signed (positive = counter-clockwise). */
  arc?: { cx: number; cy: number; r: number; a0: number; sweep: number }
}

export interface Timeline {
  segs: Seg[]
  total: number
  /** Start time of each operation. */
  opStart: number[]
  opName: string[]
  toolDiameter: number
}

export interface Pose {
  x: number; y: number; z: number
  kind: Seg['kind']
  op: number
  /** Index of the segment the time falls in. */
  idx: number
}

const TAU = Math.PI * 2

function signedSweep(from: { x: number; y: number }, c: Extract<Cmd, { t: 'arc' }>): { cx: number; cy: number; r: number; a0: number; sweep: number } {
  const cx = from.x + c.i, cy = from.y + c.j
  const a0 = Math.atan2(from.y - cy, from.x - cx)
  const full = Math.hypot(c.x - from.x, c.y - from.y) < 1e-6
  const raw = Math.atan2(c.y - cy, c.x - cx) - a0
  const sweep = c.cw
    ? (full ? -TAU : -(((-raw % TAU) + TAU) % TAU))
    : (full ? TAU : ((raw % TAU) + TAU) % TAU)
  return { cx, cy, r: Math.hypot(c.i, c.j), a0, sweep }
}

export function buildTimeline(prog: Program): Timeline {
  const p = prog.params
  let x = 0, y = 0, z = prog.topZ + prog.settings.clearHeight, t = 0
  const segs: Seg[] = []
  const opStart: number[] = []
  const opName: string[] = []

  const add = (op: number, kind: Seg['kind'], x1: number, y1: number, z1: number, seconds: number, arc?: Seg['arc']) => {
    if (seconds > 1e-9) {
      segs.push({ t0: t, t1: t + seconds, kind, op, x0: x, y0: y, z0: z, x1, y1, z1, arc })
      t += seconds
    }
    x = x1; y = y1; z = z1
  }

  prog.ops.forEach((o, oi) => {
    opStart.push(t)
    opName.push(o.name)
    for (const c of o.cmds) {
      switch (c.t) {
        case 'rapidXY': add(oi, 'rapid', c.x, c.y, z, (Math.hypot(c.x - x, c.y - y) / RAPID_IPM) * 60); break
        case 'rapidZ': add(oi, 'rapid', x, y, c.z, (Math.abs(c.z - z) / RAPID_IPM) * 60); break
        case 'plunge': add(oi, 'plunge', x, y, c.z, (Math.abs(c.z - z) / p.feedPlunge) * 60); break
        case 'cut': add(oi, 'cut', c.x, c.y, z, (Math.hypot(c.x - x, c.y - y) / p.feedXY) * 60); break
        case 'arc': {
          const arc = signedSweep({ x, y }, c)
          add(oi, 'cut', c.x, c.y, z, ((arc.r * Math.abs(arc.sweep)) / p.feedXY) * 60, arc)
          break
        }
      }
    }
  })
  return { segs, total: t, opStart, opName, toolDiameter: prog.toolDiameter }
}

/** The tool pose at time t (seconds), clamped to the program. */
export function stateAt(tl: Timeline, t: number): Pose {
  const n = tl.segs.length
  if (!n) return { x: 0, y: 0, z: 0, kind: 'rapid', op: 0, idx: 0 }
  const tt = Math.max(0, Math.min(tl.total, t))
  let lo = 0, hi = n - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (tl.segs[mid].t1 <= tt) lo = mid + 1; else hi = mid
  }
  const s = tl.segs[lo]
  const f = Math.max(0, Math.min(1, (tt - s.t0) / (s.t1 - s.t0)))
  if (s.arc) {
    const a = s.arc.a0 + s.arc.sweep * f
    return { x: s.arc.cx + s.arc.r * Math.cos(a), y: s.arc.cy + s.arc.r * Math.sin(a), z: s.z0, kind: s.kind, op: s.op, idx: lo }
  }
  return {
    x: s.x0 + (s.x1 - s.x0) * f, y: s.y0 + (s.y1 - s.y0) * f, z: s.z0 + (s.z1 - s.z0) * f,
    kind: s.kind, op: s.op, idx: lo,
  }
}
