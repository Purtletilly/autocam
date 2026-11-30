// Exact curve handling for the STEP importer.
//
// Every free-form curve (B-spline of any kind, rational or not, Bezier, ellipse) is turned into rational
// Bezier pieces in homogeneous coordinates. A piece whose control points are all within `tol` of the chord
// between its end points lies, with positive weights, inside the convex hull of those points, so the whole
// piece is within `tol` of the chord; because the piece is continuous and joins the chord's end points, every
// point of the chord is also within `tol` of the piece (two-sided bound). Pieces are halved (de Casteljau)
// until that test passes. Rational quadratic pieces that are exactly circular arcs are returned as arcs.

import { P3 } from './math'

/** Homogeneous control point: (w x, w y, w z, w). */
export type H = [number, number, number, number]

export interface Bez {
  /** Control points, homogeneous. */
  p: H[]
  /** Parameter range of this piece on the original curve. */
  t0: number
  t1: number
}

export class CurveError extends Error {}

const cart = (h: H): P3 => [h[0] / h[3], h[1] / h[3], h[2] / h[3]]
const lerpH = (a: H, b: H, s: number): H => [
  a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s, a[3] + (b[3] - a[3]) * s,
]

export function toH(pts: P3[], w: number[] | null): H[] {
  return pts.map((p, i) => {
    const wi = w ? w[i] : 1
    return [p[0] * wi, p[1] * wi, p[2] * wi, wi]
  })
}

/**
 * Bezier extraction of a B-spline with an arbitrary (clamped or unclamped) knot vector by knot insertion.
 * knots has ctrl.length + degree + 1 entries. Returns the pieces covering [knots[p], knots[n]].
 */
export function bsplineToBezier(degree: number, ctrl: H[], knotsIn: number[]): Bez[] {
  const p = degree
  if (!Number.isInteger(p) || p < 1 || p > 30) throw new CurveError(`unsupported degree ${p}`)
  const n = ctrl.length
  if (n < p + 1) throw new CurveError(`${n} control points are too few for degree ${p}`)
  if (knotsIn.length !== n + p + 1) throw new CurveError(`knot vector has ${knotsIn.length} entries, expected ${n + p + 1}`)
  for (let i = 1; i < knotsIn.length; i++)
    if (!(knotsIn[i] >= knotsIn[i - 1])) throw new CurveError('knot vector is not non-decreasing')
  for (const h of ctrl) if (!h.every(Number.isFinite)) throw new CurveError('non-numeric control point')
  let U = knotsIn.slice()
  let P = ctrl.slice()
  const a = U[p], b = U[n]
  if (!(b > a)) throw new CurveError('empty parameter range')
  const span = b - a
  const eq = (x: number, y: number) => Math.abs(x - y) <= 1e-12 * Math.max(1, Math.abs(span))
  const distinct: number[] = []
  for (const u of U) if (u >= a - 1e-15 && u <= b + 1e-15 && !distinct.some((d) => eq(d, u))) distinct.push(u)
  distinct.sort((x, y) => x - y)
  for (const u of distinct) {
    for (let guard = 0; guard < p + 1; guard++) {
      const mult = U.filter((k) => eq(k, u)).length
      if (mult >= p) break
      // span index k: U[k] <= u < U[k+1]; at the end of the range use U[k] < u <= U[k+1]
      let k = -1
      if (u < b - 1e-12 * Math.max(1, span)) {
        for (let i = 0; i < U.length - 1; i++) if (U[i] <= u && u < U[i + 1]) k = i
      } else {
        for (let i = U.length - 2; i >= 0; i--) if (U[i] < u && u <= U[i + 1]) { k = i; break }
      }
      if (k < p || k > P.length - 1) throw new CurveError('knot insertion failed')
      const Q: H[] = []
      for (let i = 0; i <= P.length; i++) {
        if (i <= k - p) Q.push(P[i])
        else if (i >= k + 1) Q.push(P[i - 1])
        else {
          const den = U[i + p] - U[i]
          const al = den > 0 ? (u - U[i]) / den : 0
          Q.push(lerpH(P[i - 1], P[i], al))
        }
      }
      U = [...U.slice(0, k + 1), u, ...U.slice(k + 1)]
      P = Q
    }
  }
  const pieces: Bez[] = []
  for (let j = 0; j + 1 < distinct.length; j++) {
    const u0 = distinct[j], u1 = distinct[j + 1]
    let k = -1
    for (let i = 0; i < U.length - 1; i++) if (eq(U[i], u0) && !eq(U[i + 1], u0)) { k = i; break }
    if (k < p || k > P.length - 1) throw new CurveError('Bezier extraction failed')
    pieces.push({ p: P.slice(k - p, k + 1), t0: u0, t1: u1 })
  }
  return pieces
}

/** De Casteljau split of a homogeneous Bezier at local parameter s. */
export function splitBez(b: Bez, s: number): [Bez, Bez] {
  const n = b.p.length - 1
  let cur = b.p.slice()
  const left: H[] = [cur[0]], right: H[] = [cur[n]]
  for (let r = 1; r <= n; r++) {
    const nxt: H[] = []
    for (let i = 0; i < cur.length - 1; i++) nxt.push(lerpH(cur[i], cur[i + 1], s))
    left.push(nxt[0])
    right.push(nxt[nxt.length - 1])
    cur = nxt
  }
  const tm = b.t0 + (b.t1 - b.t0) * s
  return [{ p: left, t0: b.t0, t1: tm }, { p: right.reverse(), t0: tm, t1: b.t1 }]
}

export function evalBez(b: Bez, s: number): P3 {
  let cur = b.p.slice()
  while (cur.length > 1) {
    const nxt: H[] = []
    for (let i = 0; i < cur.length - 1; i++) nxt.push(lerpH(cur[i], cur[i + 1], s))
    cur = nxt
  }
  return cart(cur[0])
}

/** Restrict a list of pieces (sorted by parameter) to [lo, hi]. */
export function restrict(pieces: Bez[], lo: number, hi: number): Bez[] {
  const out: Bez[] = []
  for (const pc of pieces) {
    if (pc.t1 <= lo || pc.t0 >= hi) continue
    let q = pc
    if (q.t0 < lo) q = splitBez(q, (lo - q.t0) / (q.t1 - q.t0))[1]
    if (q.t1 > hi) q = splitBez(q, (hi - q.t0) / (q.t1 - q.t0))[0]
    if (q.t1 - q.t0 > 0) out.push(q)
  }
  return out
}

export function checkWeights(pieces: Bez[]) {
  for (const pc of pieces)
    for (const h of pc.p)
      if (!(h[3] > 0)) throw new CurveError('has a zero or negative weight (the curve may leave its control polygon)')
}

const distToSeg2 = (px: number, py: number, ax: number, ay: number, bx: number, by: number) => {
  const dx = bx - ax, dy = by - ay
  const l2 = dx * dx + dy * dy
  let t = l2 > 0 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0
  t = t < 0 ? 0 : t > 1 ? 1 : t
  return Math.hypot(px - ax - t * dx, py - ay - t * dy)
}

export interface ArcPiece { kind: 'arc'; a: P3; b: P3; c: P3; r: number; ccw: boolean }

/**
 * If a rational quadratic piece is exactly a circular arc in the XY plane, return it.
 * (Isosceles control triangle with normalized middle weight = cos of the base angle.)
 */
export function bezAsArc(b: Bez): ArcPiece | null {
  if (b.p.length !== 3) return null
  const [h0, h1, h2] = b.p
  if (!(h0[3] > 0 && h1[3] > 0 && h2[3] > 0)) return null
  const P0 = cart(h0), P1 = cart(h1), P2 = cart(h2)
  const w = h1[3] / Math.sqrt(h0[3] * h2[3])
  const ux = P1[0] - P0[0], uy = P1[1] - P0[1]
  const vx = P1[0] - P2[0], vy = P1[1] - P2[1]
  const L0 = Math.hypot(ux, uy), L2 = Math.hypot(vx, vy)
  const scale = Math.max(L0, L2)
  if (scale < 1e-9 || Math.abs(L0 - L2) > 1e-9 * Math.max(1, scale)) return null
  const cx = P2[0] - P0[0], cy = P2[1] - P0[1]
  const C = Math.hypot(cx, cy)
  if (C < 1e-9) return null
  const cosA = (ux * cx + uy * cy) / (L0 * C)
  if (Math.abs(w - cosA) > 1e-9 || cosA <= 1e-9) return null
  const cr = ux * cy - uy * cx // >0: P2 left of P0->P1, arc turns left = CCW
  if (Math.abs(cr) < 1e-15) return null
  const ccw = cr > 0
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA))
  const r = (L0 * cosA) / sinA // tangent length L = r tan(alpha)
  const nx = (ccw ? -uy : uy) / L0, ny = (ccw ? ux : -ux) / L0
  const c: P3 = [P0[0] + nx * r, P0[1] + ny * r, P0[2]]
  // verify on the exact curve
  for (const s of [0.125, 0.25, 0.5, 0.75, 0.875]) {
    const q = evalBez(b, s)
    if (Math.abs(Math.hypot(q[0] - c[0], q[1] - c[1]) - r) > 1e-9 * Math.max(1, r)) return null
  }
  return { kind: 'arc', a: P0, b: P2, c, r, ccw }
}

/**
 * Flatten pieces to a polyline in XY with a proven two-sided chord bound `tol` (see the file header).
 * Returns points including both end points; z values are those of the curve.
 */
export function flatten(pieces: Bez[], tol: number, out: P3[] = []): P3[] {
  const rec = (b: Bez, depth: number) => {
    const n = b.p.length - 1
    const A = cart(b.p[0]), B = cart(b.p[n])
    let flat = true
    for (let i = 1; i < n && flat; i++) {
      const q = cart(b.p[i])
      if (distToSeg2(q[0], q[1], A[0], A[1], B[0], B[1]) > tol) flat = false
    }
    if (flat || n === 1) { out.push(B); return }
    if (depth > 48) throw new CurveError('could not be flattened (too much curvature)')
    const [l, r] = splitBez(b, 0.5)
    rec(l, depth + 1)
    rec(r, depth + 1)
  }
  if (pieces.length && !out.length) out.push(cart(pieces[0].p[0]))
  for (const pc of pieces) rec(pc, 0)
  return out
}

/** Drop interior points closer than delta to the previously kept point (adds at most delta to the bound). */
export function thin(pts: P3[], delta: number): P3[] {
  if (pts.length <= 2) return pts
  const out: P3[] = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    const k = out[out.length - 1]
    if (Math.hypot(pts[i][0] - k[0], pts[i][1] - k[1]) >= delta) out.push(pts[i])
  }
  const last = pts[pts.length - 1]
  // the last kept interior point may be too close to the end: drop it (same argument, from the other end)
  while (out.length > 1) {
    const k = out[out.length - 1]
    if (Math.hypot(last[0] - k[0], last[1] - k[1]) >= delta) break
    out.pop()
  }
  out.push(last)
  return out
}

/** Bounding box (3D) of a piece's control points. */
const hullBox = (b: Bez) => {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity
  for (const h of b.p) {
    const q = cart(h)
    x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0])
    y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1])
    z0 = Math.min(z0, q[2]); z1 = Math.max(z1, q[2])
  }
  return { x0, y0, z0, x1, y1, z1 }
}

/**
 * Parameter of the curve point closest to q (branch and bound over the convex hulls). Returns the parameter and
 * its distance. Ties are resolved toward the lowest parameter unless preferHigh.
 */
export function closestParam(pieces: Bez[], q: P3, preferHigh = false): { t: number; d: number } {
  let best = { t: pieces[0].t0, d: Infinity }
  const consider = (t: number, p: P3) => {
    const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
    if (d < best.d - 1e-12 || (Math.abs(d - best.d) <= 1e-12 && (preferHigh ? t > best.t : t < best.t))) best = { t, d }
  }
  // quick checks: the ends of every piece
  for (const pc of pieces) { consider(pc.t0, cart(pc.p[0])); consider(pc.t1, cart(pc.p[pc.p.length - 1])) }
  const boxDist = (b: Bez) => {
    const h = hullBox(b)
    const dx = Math.max(h.x0 - q[0], 0, q[0] - h.x1), dy = Math.max(h.y0 - q[1], 0, q[1] - h.y1), dz = Math.max(h.z0 - q[2], 0, q[2] - h.z1)
    return Math.hypot(dx, dy, dz)
  }
  const rec = (b: Bez, depth: number) => {
    if (boxDist(b) > best.d + 1e-12) return
    const n = b.p.length - 1
    const A = cart(b.p[0]), B = cart(b.p[n])
    const h = hullBox(b)
    const size = Math.max(h.x1 - h.x0, h.y1 - h.y0, h.z1 - h.z0)
    if (size < 1e-10 || depth > 60) {
      const ab = [B[0] - A[0], B[1] - A[1], B[2] - A[2]]
      const l2 = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2]
      let s = l2 > 0 ? ((q[0] - A[0]) * ab[0] + (q[1] - A[1]) * ab[1] + (q[2] - A[2]) * ab[2]) / l2 : 0
      s = Math.min(1, Math.max(0, s))
      consider(b.t0 + (b.t1 - b.t0) * s, evalBez(b, s))
      return
    }
    const [l, r] = splitBez(b, 0.5)
    const dl = boxDist(l), dr = boxDist(r)
    if (dl <= dr) { rec(l, depth + 1); rec(r, depth + 1) } else { rec(r, depth + 1); rec(l, depth + 1) }
  }
  for (const pc of pieces) rec(pc, 0)
  return best
}

/** Point on the piecewise curve at parameter t. */
export function evalAt(pieces: Bez[], t: number): P3 {
  for (const pc of pieces) if (t <= pc.t1 || pc === pieces[pieces.length - 1]) return evalBez(pc, (t - pc.t0) / (pc.t1 - pc.t0))
  return evalBez(pieces[0], 0)
}

/**
 * Rational quadratic pieces of the elliptic arc c + a cos(t) X + b sin(t) Y for t from t0 to t1 (t1 may be
 * smaller than t0). Each piece spans at most 90 degrees.
 */
export function ellipsePieces(c: P3, X: P3, Y: P3, a: number, b: number, t0: number, t1: number): Bez[] {
  const sweep = t1 - t0
  const k = Math.max(1, Math.ceil(Math.abs(sweep) / (Math.PI / 2) - 1e-12))
  const E = (t: number): P3 => [
    c[0] + a * Math.cos(t) * X[0] + b * Math.sin(t) * Y[0],
    c[1] + a * Math.cos(t) * X[1] + b * Math.sin(t) * Y[1],
    c[2] + a * Math.cos(t) * X[2] + b * Math.sin(t) * Y[2],
  ]
  const out: Bez[] = []
  for (let i = 0; i < k; i++) {
    const s0 = t0 + (sweep * i) / k, s1 = t0 + (sweep * (i + 1)) / k
    const half = (s1 - s0) / 2, m = s0 + half
    const w = Math.cos(half)
    const P0 = E(s0), P2 = E(s1)
    const mid: P3 = [
      c[0] + (a * Math.cos(m) * X[0] + b * Math.sin(m) * Y[0]) / w,
      c[1] + (a * Math.cos(m) * X[1] + b * Math.sin(m) * Y[1]) / w,
      c[2] + (a * Math.cos(m) * X[2] + b * Math.sin(m) * Y[2]) / w,
    ]
    out.push({ p: [[...P0, 1], [mid[0] * w, mid[1] * w, mid[2] * w, w], [...P2, 1]], t0: s0, t1: s1 })
  }
  return out
}
