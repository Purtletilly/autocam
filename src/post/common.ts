import { Cmd } from '../cam/toolpath'

export const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4)

/** Break an arc into line segments with chord error <= tol. */
export function flattenArc(
  from: { x: number; y: number },
  c: Extract<Cmd, { t: 'arc' }>,
  tol = 0.0005,
): { x: number; y: number }[] {
  const cx = from.x + c.i, cy = from.y + c.j
  const r = Math.hypot(c.i, c.j)
  const a0 = Math.atan2(from.y - cy, from.x - cx)
  let sweep = Math.atan2(c.y - cy, c.x - cx) - a0
  const TAU = Math.PI * 2
  const full = Math.hypot(c.x - from.x, c.y - from.y) < 1e-6
  if (c.cw) { sweep = -(((-sweep % TAU) + TAU) % TAU); if (full) sweep = -TAU }
  else { sweep = ((sweep % TAU) + TAU) % TAU; if (full) sweep = TAU }
  const step = 2 * Math.acos(Math.max(0, 1 - tol / Math.max(r, tol)))
  const n = Math.max(2, Math.ceil(Math.abs(sweep) / Math.max(step, 1e-3)))
  const pts = []
  for (let k = 1; k <= n; k++) {
    const t = a0 + (sweep * k) / n
    pts.push(k === n ? { x: c.x, y: c.y } : { x: cx + r * Math.cos(t), y: cy + r * Math.sin(t) })
  }
  return pts
}

/** Split an arc (or full circle) into pieces of at most maxSweep radians. i/j stay relative to each piece's start. */
export function splitArc(
  from: { x: number; y: number },
  c: Extract<Cmd, { t: 'arc' }>,
  maxSweep: number,
): Extract<Cmd, { t: 'arc' }>[] {
  const cx = from.x + c.i, cy = from.y + c.j
  const r = Math.hypot(c.i, c.j)
  const TAU = Math.PI * 2
  const a0 = Math.atan2(from.y - cy, from.x - cx)
  const full = Math.hypot(c.x - from.x, c.y - from.y) < 1e-6
  const raw = Math.atan2(c.y - cy, c.x - cx) - a0
  const sweep = c.cw
    ? (full ? -TAU : -(((-raw % TAU) + TAU) % TAU))
    : (full ? TAU : ((raw % TAU) + TAU) % TAU)
  const n = Math.max(1, Math.ceil(Math.abs(sweep) / maxSweep - 1e-9))
  const out: Extract<Cmd, { t: 'arc' }>[] = []
  let sx = from.x, sy = from.y
  for (let k = 1; k <= n; k++) {
    const t = a0 + (sweep * k) / n
    const ex = k === n ? c.x : cx + r * Math.cos(t)
    const ey = k === n ? c.y : cy + r * Math.sin(t)
    out.push({ t: 'arc', x: ex, y: ey, i: cx - sx, j: cy - sy, cw: c.cw })
    sx = ex; sy = ey
  }
  return out
}

/** Plain ASCII for comments and names (the ShopBot post declares an ASCII code page). */
export function ascii(text: string): string {
  return text
    .replace(/Ø/g, 'dia ').replace(/×/g, 'x').replace(/°/g, ' deg').replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E]/g, '')
}

export interface PostMeta {
  part: string
  tool: string
  material: string
  toolNumber: number
}
