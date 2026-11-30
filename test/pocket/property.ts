// Property test (split over property-1..4.test.ts so it runs in parallel): 200 random pockets x 3 tools. Every pocket is either refused with an error or, judged by the
// independent checker, left with ZERO significant uncut ground (outside the corner-remnant exemption), the tool
// never leaves the pocket, and no piece is cut against the stock (conventional) at cut time.
import { expect } from 'vitest'
import { pocketRings } from '../../src/cam/pocket'
import type { Loop } from '../../src/geom'
import { checkPocket } from './checker'
import { circle, filleted, P, reverse, rng, rotateLoop } from './shapes'

const TOOLS = [0.0625, 0.09375, 0.125]

export function randomPocket(seed: number): { outer: Loop; islands: Loop[]; kind: string } {
  const R = rng(seed * 7919 + 13)
  const kind = ['rect', 'L', 'islands', 'star', 'circle'][seed % 5]
  const fil = (n: number) => Array.from({ length: n }, () => (R.next() < 0.5 ? 0 : [0.01, 0.03, 0.06, 0.1, 0.2][R.int(0, 4)]))
  if (kind === 'rect') {
    const w = R.range(0.15, 2.5), h = R.range(0.15, 2.5)
    const l = filleted([P(0, 0), P(w, 0), P(w, h), P(0, h)], fil(4))
    return { outer: rotateLoop(l, R.next() < 0.5 ? 0 : R.range(0, Math.PI)), islands: [], kind }
  }
  if (kind === 'L') {
    const W = R.range(0.6, 2.5), H = R.range(0.6, 2.5), a = R.range(0.15, W * 0.7), b = R.range(0.15, H * 0.7)
    const pts = [P(0, 0), P(W, 0), P(W, b), P(a, b), P(a, H), P(0, H)]
    return { outer: rotateLoop(filleted(pts, fil(6)), R.next() < 0.5 ? 0 : R.range(0, Math.PI)), islands: [], kind }
  }
  if (kind === 'islands') {
    const w = R.range(1, 3), h = R.range(0.8, 2.5)
    const outer = filleted([P(0, 0), P(w, 0), P(w, h), P(0, h)], fil(4))
    const islands: Loop[] = []
    const n = R.int(1, 2)
    for (let i = 0; i < n; i++) {
      // island i lives in its own vertical band; gaps to the walls are random (some narrower than the tool)
      const x0 = (w * i) / n, x1 = (w * (i + 1)) / n
      const gx = R.range(0.03, 0.4), gy = R.range(0.03, 0.4)
      const iw = x1 - x0 - 2 * gx, ih = h - 2 * gy
      if (iw < 0.1 || ih < 0.1) continue
      if (R.next() < 0.5) islands.push(reverse(filleted([P(x0 + gx, gy), P(x1 - gx, gy), P(x1 - gx, h - gy), P(x0 + gx, h - gy)], fil(4))))
      else { const rr = Math.min(iw, ih) / 2; islands.push(reverse(circle(P((x0 + x1) / 2, h / 2), rr))) }
    }
    return { outer, islands, kind }
  }
  if (kind === 'star') {
    const n = R.int(4, 8), ro = R.range(0.6, 1.6), ri = ro * R.range(0.4, 0.8)
    const pts = Array.from({ length: 2 * n }, (_, i) => {
      const a = (i / (2 * n)) * Math.PI * 2, rad = i % 2 ? ri : ro
      return P(rad * Math.cos(a), rad * Math.sin(a))
    })
    return { outer: filleted(pts, fil(2 * n)), islands: [], kind }
  }
  const Rr = R.range(0.2, 1.5)
  const islands: Loop[] = []
  if (R.next() < 0.5) {
    const ri = R.range(0.05, Rr * 0.6), off = R.range(0, Rr - ri - 0.03)
    islands.push(reverse(circle(P(off, 0), ri)))
  }
  return { outer: circle(P(0, 0), Rr), islands, kind }
}

/** Runs seeds [from, to] x 3 tools and asserts the property; returns counts for the report. */
export function runProperty(from: number, to: number) {
  let ok = 0, refused = 0
  const silent: string[] = [], leaves: string[] = [], wrong: string[] = []
  const reasons = new Map<string, number>()
  let ms = 0
  for (let seed = from; seed <= to; seed++) {
    const { outer, islands, kind } = randomPocket(seed)
    for (const r of TOOLS) {
      const step = (seed % 3 === 0 ? 1 : 2) * r // 50% and 100% stepover
      const t = performance.now()
      const res = pocketRings(outer, islands, [], r, step)
      ms += performance.now() - t
      if (res.error) {
        refused++
        const k = `${kind}: ${res.error.replace(/\(.*\)/, '').trim()}`
        reasons.set(k, (reasons.get(k) ?? 0) + 1)
        continue
      }
      const c = checkPocket(outer, islands, r, res.pieces)
      const tag = `seed ${seed} (${kind}) r=${r}`
      if (c.uncut) silent.push(`${tag}: uncut ${c.uncut.depth.toFixed(4)} at ${c.uncut.at.x.toFixed(3)},${c.uncut.at.y.toFixed(3)}`)
      if (c.leaves) leaves.push(`${tag}: leaves the pocket by ${c.leaves.toFixed(4)}`)
      if (c.wrongPieces) wrong.push(`${tag}: ${c.wrongPieces} piece(s) conventional at cut time`)
      if (!c.uncut && !c.leaves && !c.wrongPieces) ok++
    }
  }
  const n = (to - from + 1) * TOOLS.length
  console.log(`pocket property seeds ${from}-${to}: ${ok} clean, ${refused} refused, ${silent.length} SILENT UNCUT, ${leaves.length} leave, ${wrong.length} wrong direction; ${(ms / n).toFixed(1)} ms avg`)
  console.log([...reasons].map(([k, c]) => `  ${c}x ${k}`).join('\n'))
  expect(silent).toEqual([])
  expect(leaves).toEqual([])
  expect(wrong).toEqual([])
  expect(ok + refused).toBe(n)
  return { ok, refused }
}
