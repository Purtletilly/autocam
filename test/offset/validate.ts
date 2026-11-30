// Independent validator for offset loops (shares nothing with src/cam/offset.ts).
import type { Loop, V } from '../../src/geom'
import { exemptions, polyOf, ptSeg } from '../pocket/checker'
import { reverse, signedArea } from '../pocket/shapes'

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
  const boxes = src.map((s) => s.kind === 'line'
    ? [Math.min(s.a.x, s.b.x), Math.min(s.a.y, s.b.y), Math.max(s.a.x, s.b.x), Math.max(s.a.y, s.b.y)]
    : [s.c.x - s.r, s.c.y - s.r, s.c.x + s.r, s.c.y + s.r])
  for (const p of dense) {
    let dd = Infinity
    for (let k = 0; k < src.length; k++) {
      const b = boxes[k]
      if (Math.hypot(Math.max(0, b[0] - p.x, p.x - b[2]), Math.max(0, b[1] - p.y, p.y - b[3])) >= dd) continue
      dd = Math.min(dd, ptSeg(p, src[k]))
    }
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
  // the path enters everything except the normal remnant of a concave corner (no bridged slots)
  const zones = exemptions([reverse(src)], d)
  let worstSkip = 0
  const sp = polyOf(src), sdense: V[] = []
  for (let i = 0; i < sp.length; i++) {
    const a = sp[i], b = sp[(i + 1) % sp.length]
    const k = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.005))
    for (let j = 0; j < k; j++) sdense.push({ x: a.x + ((b.x - a.x) * j) / k, y: a.y + ((b.y - a.y) * j) / k })
  }
  for (const p of sdense) {
    let dd = Infinity
    for (const s of off) dd = Math.min(dd, ptSeg(p, s))
    if (dd > d + 0.002 && !zones.some((z) => Math.hypot(p.x - z.c.x, p.y - z.c.y) <= z.R)) worstSkip = Math.max(worstSkip, dd - d)
  }
  if (worstSkip > 0) bad.push(`bridges part of the source (skips it by ${worstSkip.toFixed(4)})`)
  const a0 = signedArea(polyOf(src)), a1 = signedArea(pts)
  if (Math.sign(a0) !== Math.sign(a1) || a1 <= a0) bad.push(`signed area did not grow (${a0.toFixed(5)} -> ${a1.toFixed(5)})`)
  return bad
}
