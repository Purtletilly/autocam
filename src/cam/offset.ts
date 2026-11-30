// Exact (arc-preserving) offset of a closed loop of lines and arcs.
//
// offsetRight(loop, d) moves every segment d to the right of its direction of travel.
// With the material-on-the-left convention that is where the tool centre has to be, both
// outside a part profile and inside a hole: one function covers both.

import {
  Arc, arcSweep, cross, dist, dot, EPS, endTangent, isFullCircle, Loop, mul, add, same, Seg, startTangent,
  sub, unit, v, V,
} from '../geom'

export interface OffsetResult { loop?: Loop; error?: string }

function intersectLineLine(a: Seg, b: Seg): V[] {
  if (a.kind !== 'line' || b.kind !== 'line') return []
  const d1 = sub(a.b, a.a), d2 = sub(b.b, b.a)
  const den = cross(d1, d2)
  if (Math.abs(den) < 1e-12) return []
  const t = cross(sub(b.a, a.a), d2) / den
  return [add(a.a, mul(d1, t))]
}

function intersectLineCircle(l: Seg, c: Arc): V[] {
  if (l.kind !== 'line') return []
  const d = sub(l.b, l.a)
  const f = sub(l.a, c.c)
  const A = dot(d, d), B = 2 * dot(f, d), C = dot(f, f) - c.r * c.r
  const disc = B * B - 4 * A * C
  if (disc < 0) return []
  const s = Math.sqrt(disc)
  return [(-B - s) / (2 * A), (-B + s) / (2 * A)].map((t) => add(l.a, mul(d, t)))
}

function intersectCircleCircle(p: Arc, q: Arc): V[] {
  const d = dist(p.c, q.c)
  if (d < 1e-12 || d > p.r + q.r + 1e-9 || d < Math.abs(p.r - q.r) - 1e-9) return []
  const a = (p.r * p.r - q.r * q.r + d * d) / (2 * d)
  const h = Math.sqrt(Math.max(0, p.r * p.r - a * a))
  const dir = unit(sub(q.c, p.c))
  const m = add(p.c, mul(dir, a))
  const n = v(-dir.y, dir.x)
  return [add(m, mul(n, h)), add(m, mul(n, -h))]
}

function intersect(a: Seg, b: Seg): V[] {
  if (a.kind === 'line' && b.kind === 'line') return intersectLineLine(a, b)
  if (a.kind === 'line' && b.kind === 'arc') return intersectLineCircle(a, b)
  if (a.kind === 'arc' && b.kind === 'line') return intersectLineCircle(b, a)
  return intersectCircleCircle(a as Arc, b as Arc)
}

function offsetSeg(s: Seg, d: number): Seg | 'degenerate' | 'collapsed' {
  if (s.kind === 'line') {
    const u = unit(sub(s.b, s.a))
    const n = v(u.y, -u.x)
    return { kind: 'line', a: add(s.a, mul(n, d)), b: add(s.b, mul(n, d)) }
  }
  const r = s.ccw ? s.r + d : s.r - d
  if (r < -EPS) return 'collapsed'
  if (r < 1e-5) return 'degenerate'
  const k = r / s.r
  const a = add(s.c, mul(sub(s.a, s.c), k))
  const b = isFullCircle(s) ? a : add(s.c, mul(sub(s.b, s.c), k))
  return { kind: 'arc', a, b, c: s.c, r, ccw: s.ccw }
}

export function offsetRight(loop: Loop, d: number): OffsetResult {
  if (!loop.length) return { error: 'Empty loop.' }
  if (d < 0) return { error: 'Negative offsets are not supported.' }

  // Offset every segment on its own.
  const off: Seg[] = []
  const orig: Seg[] = []
  for (const s of loop) {
    const o = offsetSeg(s, d)
    if (o === 'collapsed') return { error: `Feature too small for this tool (arc R${s.kind === 'arc' ? s.r.toFixed(4) : ''}" is smaller than the tool radius).` }
    if (o === 'degenerate') continue // arc exactly the tool radius: neighbours meet at its centre
    off.push(o)
    orig.push(s)
  }
  if (off.length === 1 && isFullCircle(off[0])) return { loop: off }
  if (off.length < 2) return { error: 'Feature collapses at this tool size.' }

  // Join neighbours.
  const n = off.length
  const out: Seg[] = off.map((s) => ({ ...s }) as Seg)
  const fill: (Seg | null)[] = new Array(n).fill(null)
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n
    const pe = out[i].b
    const qs = out[j].a
    if (same(pe, qs, 1e-6)) continue
    const t1 = endTangent(orig[i])
    const t2 = startTangent(orig[j])
    const turn = cross(t1, t2)
    if (turn > 1e-9) {
      // Turning left: right-hand offsets drift apart. Round the corner about the original vertex.
      fill[i] = { kind: 'arc', a: pe, b: qs, c: orig[i].b, r: d, ccw: true }
    } else {
      // Turning right (or straight): offsets overlap. Trim both at their intersection.
      const mid = mul(add(pe, qs), 0.5)
      const cands = intersect(out[i], out[j])
      if (!cands.length) return { error: 'Could not join offset segments (feature too small for this tool).' }
      cands.sort((p, q) => dist(p, mid) - dist(q, mid))
      const x = cands[0]
      out[i] = { ...out[i], b: x } as Seg
      out[j] = { ...out[j], a: x } as Seg
    }
  }

  // Sanity: nothing may have flipped or grown.
  for (let i = 0; i < n; i++) {
    const s = out[i], o = orig[i]
    if (s.kind === 'line') {
      if (dot(sub(s.b, s.a), sub(o.b, o.a)) <= 1e-9) return { error: 'Feature too small for this tool (a straight edge collapsed).' }
    } else if (o.kind === 'arc') {
      if (arcSweep(s) > arcSweep(o) + 1e-3) return { error: 'Feature too small for this tool (an arc collapsed).' }
    }
  }

  const result: Seg[] = []
  for (let i = 0; i < n; i++) {
    result.push(out[i])
    const f = fill[i]
    if (f) result.push({ ...f, a: out[i].b, b: out[(i + 1) % n].a } as Seg)
  }
  return { loop: result }
}
