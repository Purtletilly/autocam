// Small 3D affine math for the STEP importer. Matrices are rigid motions (possibly mirrored), in inches.

export type P3 = [number, number, number]

export const sub3 = (a: P3, b: P3): P3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
export const add3 = (a: P3, b: P3): P3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
export const mul3 = (a: P3, k: number): P3 => [a[0] * k, a[1] * k, a[2] * k]
export const dot3 = (a: P3, b: P3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
export const cross3 = (a: P3, b: P3): P3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
export const len3 = (a: P3) => Math.hypot(a[0], a[1], a[2])
export const dist3 = (a: P3, b: P3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
export function norm3(a: P3): P3 | null {
  const l = len3(a)
  return l < 1e-300 || !Number.isFinite(l) ? null : [a[0] / l, a[1] / l, a[2] / l]
}

/** Row-major 3x3 linear part r and translation t: p' = r p + t. */
export interface Mat { r: number[]; t: P3 }

export const IDENTITY: Mat = { r: [1, 0, 0, 0, 1, 0, 0, 0, 1], t: [0, 0, 0] }

export const apply = (m: Mat, p: P3): P3 => [
  m.r[0] * p[0] + m.r[1] * p[1] + m.r[2] * p[2] + m.t[0],
  m.r[3] * p[0] + m.r[4] * p[1] + m.r[5] * p[2] + m.t[1],
  m.r[6] * p[0] + m.r[7] * p[1] + m.r[8] * p[2] + m.t[2],
]
export const applyDir = (m: Mat, p: P3): P3 => [
  m.r[0] * p[0] + m.r[1] * p[1] + m.r[2] * p[2],
  m.r[3] * p[0] + m.r[4] * p[1] + m.r[5] * p[2],
  m.r[6] * p[0] + m.r[7] * p[1] + m.r[8] * p[2],
]

/** a ∘ b (apply b first). */
export function compose(a: Mat, b: Mat): Mat {
  const r = new Array<number>(9)
  for (let i = 0; i < 3; i++)
    for (let j = 0; j < 3; j++)
      r[i * 3 + j] = a.r[i * 3] * b.r[j] + a.r[i * 3 + 1] * b.r[3 + j] + a.r[i * 3 + 2] * b.r[6 + j]
  return { r, t: add3(applyDir(a, b.t), a.t) }
}

/** Inverse of an orthonormal matrix. */
export function invertRigid(m: Mat): Mat {
  const r = [m.r[0], m.r[3], m.r[6], m.r[1], m.r[4], m.r[7], m.r[2], m.r[5], m.r[8]]
  const q: Mat = { r, t: [0, 0, 0] }
  const t = applyDir(q, m.t)
  return { r, t: [-t[0], -t[1], -t[2]] }
}

export const det = (m: Mat) =>
  m.r[0] * (m.r[4] * m.r[8] - m.r[5] * m.r[7]) - m.r[1] * (m.r[3] * m.r[8] - m.r[5] * m.r[6]) + m.r[2] * (m.r[3] * m.r[7] - m.r[4] * m.r[6])

/** Matrix with the given columns (local x, y, z axes) and origin. */
export const fromAxes = (x: P3, y: P3, z: P3, o: P3): Mat => ({ r: [x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]], t: o })

export function isIdentity(m: Mat, tol = 1e-9): boolean {
  return m.r.every((x, i) => Math.abs(x - IDENTITY.r[i]) < tol) && m.t.every((x) => Math.abs(x) < tol)
}

/** Exact quarter turns that bring the given axis onto +Z (integer matrices, no rounding). */
export const QUARTER_TO_Z: Record<string, Mat> = {
  '+X': { r: [0, 0, -1, 0, 1, 0, 1, 0, 0], t: [0, 0, 0] }, // about Y: (x,y,z) -> (-z, y, x)
  '-X': { r: [0, 0, 1, 0, 1, 0, -1, 0, 0], t: [0, 0, 0] }, // (x,y,z) -> (z, y, -x)
  '+Y': { r: [1, 0, 0, 0, 0, -1, 0, 1, 0], t: [0, 0, 0] }, // about X: (x,y,z) -> (x, -z, y)
  '-Y': { r: [1, 0, 0, 0, 0, 1, 0, -1, 0], t: [0, 0, 0] }, // (x,y,z) -> (x, z, -y)
}
