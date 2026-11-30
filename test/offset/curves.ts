// Closed curves flattened the way the STEP importer flattens splines: short LINE segments (0.0001-0.003 in).
import type { Loop } from '../../src/geom'
import { P, polygon, rng } from '../pocket/shapes'

/** Closed curve sampled into segments whose lengths vary between 0.0001 and 0.003 in. */
export function flatten(f: (t: number) => { x: number; y: number }, seed: number): Loop {
  const R = rng(seed)
  const pts = []
  let t = 0
  while (t < 1) {
    pts.push(f(t))
    const p = f(t), q = f(Math.min(1, t + 1e-4))
    const speed = Math.hypot(q.x - p.x, q.y - p.y) / 1e-4
    t += (R.next() < 0.3 ? 0.0001 : R.range(0.0005, 0.003)) / speed
  }
  return polygon(pts.map((p) => P(p.x, p.y)))
}

// 4 in wavy "spline" outline (an ellipse with ripples)
export const wavy = (t: number) => {
  const a = t * 2 * Math.PI, rr = 1 + 0.08 * Math.sin(5 * a)
  return { x: 2 * rr * Math.cos(a), y: 1.3 * rr * Math.sin(a) }
}
// 0.5 in long slot, 0.3 in wide, its round ends flattened as an ellipse-ish spline
export const slot = (t: number) => {
  const a = t * 2 * Math.PI, c = Math.cos(a), s = Math.sin(a)
  const x = 0.25 * Math.sign(c) * Math.pow(Math.abs(c), 0.6) + 0.1 * c
  return { x, y: 0.15 * s }
}

