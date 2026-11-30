// Independent validator for offset loops (shares nothing with src/cam/offset.ts).
import type { Loop, V } from '../../src/geom'
import { polyOf, ptSeg } from '../pocket/checker'
import { signedArea } from '../pocket/shapes'

const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4)

function segsCross(a: V, b: V, c: V, d: V): boolean {
  const o = (p: V, q: V, r: V) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x)
  const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

/** Returns a list of problems (empty = valid). */
export function checkOffset(src: Loop, off: Loop, d: number): string[] {
  const bad: string[] = []
  if (!off.length) return ['empty']
  for (let i = 0; i < off.length; i++) {
    const s = off[i], n = off[(i + 1) % off.length]
    if (Math.hypot(s.b.x - n.a.x, s.b.y - n.a.y) > 1e-6) bad.push(`gap after segment ${i}`)
    if (s.kind === 'arc') {
      const full = off.length === 1
      if (!full && f4(s.a.x) === f4(s.b.x) && f4(s.a.y) === f4(s.b.y)) bad.push(`arc ${i} rounds to start == end (full circle in the post)`)
      if (Math.abs(Math.hypot(s.a.x - s.c.x, s.a.y - s.c.y) - s.r) > 2e-4 || Math.abs(Math.hypot(s.b.x - s.c.x, s.b.y - s.c.y) - s.r) > 2e-4)
        bad.push(`arc ${i} endpoints off its circle`)
    }
    const L = s.kind === 'line' ? Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) : NaN
    if (off.length > 1 && L < 2e-4) bad.push(`segment ${i} shorter than 2e-4`)
  }
  // distance band, sampled densely along the offset
  const pts = polyOf(off)
  const dense: V[] = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i], b = pts[(i + 1) % pts.length]
    const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.002))
    for (let k = 0; k < n; k++) dense.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n })
  }
  let lo = Infinity, hi = 0
  for (const p of dense) {
    const dd = Math.min(...src.map((s) => ptSeg(p, s)))
    lo = Math.min(lo, dd); hi = Math.max(hi, dd)
  }
  if (lo < d - 6e-4) bad.push(`comes within ${lo.toFixed(5)} of the source (offset ${d})`)
  if (hi > d + 1.6e-3) bad.push(`strays ${hi.toFixed(5)} from the source (offset ${d})`)
  // simple (no self-crossing) on the fine polygon
  const n = pts.length
  const cell = 0.02
  const grid = new Map<string, number[]>()
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n]
    for (let x = Math.floor(Math.min(a.x, b.x) / cell); x <= Math.floor(Math.max(a.x, b.x) / cell); x++)
      for (let y = Math.floor(Math.min(a.y, b.y) / cell); y <= Math.floor(Math.max(a.y, b.y) / cell); y++) {
        const k = `${x},${y}`
        const l = grid.get(k); if (l) l.push(i); else grid.set(k, [i])
      }
  }
  let crossings = 0
  for (const list of grid.values()) {
    for (let p = 0; p < list.length; p++) for (let q = p + 1; q < list.length; q++) {
      const i = list[p], j = list[q]
      if (Math.abs(i - j) <= 1 || Math.abs(i - j) === n - 1) continue
      if (segsCross(pts[i], pts[(i + 1) % n], pts[j], pts[(j + 1) % n])) crossings++
    }
  }
  if (crossings) bad.push(`self-intersects (${crossings})`)
  const a0 = signedArea(polyOf(src)), a1 = signedArea(pts)
  if (Math.sign(a0) !== Math.sign(a1) || a1 <= a0) bad.push(`signed area did not grow (${a0.toFixed(5)} -> ${a1.toFixed(5)})`)
  return bad
}
