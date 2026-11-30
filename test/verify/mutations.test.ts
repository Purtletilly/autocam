// Mutation tests: each edit of a clean posted file must fail with the expected rule code, and the unmutated
// file must pass. The edits are made on the posted TEXT.
import { describe, expect, it } from 'vitest'
import { circle, codes, model, pipeline, rect, sample, summary } from './helpers'
import { findSection, join, liftLowHops, lines, nums, reverseLap, runPoints, runs, sections, setNums, shiftLines } from './mutate'
import type { Code } from '../../src/verify'

const lplate = pipeline(sample('l-plate'), { tool: '0.125' })
const boss = model([{
  name: 'Boss plate', outline: rect(0, 0, 4, 4),
  pockets: [{ loop: circle(2, 2, 1.5), floor: 0.125, islands: [circle(2, 2, 0.5, false)] }],
}])
const bossClimb = pipeline(boss, { tool: '0.125' })
const bossConv = pipeline(boss, { tool: '0.125', direction: 'conventional' })
const two = pipeline(model([{ name: 'Part A', outline: rect(0, 0, 3, 2) }, { name: 'Part B', outline: rect(3.5, 0, 6.5, 2) }]), { tool: '0.25' })

function expectFails(run: typeof lplate, text: string, code: Code) {
  const r = run.verify(text)
  expect(r.ok, `expected ${code}, got none`).toBe(false)
  expect(codes(r), summary(r)).toContain(code)
  return r
}

describe('unmutated files pass', () => {
  it('l-plate, 1/8 in', () => { const r = lplate.verify(); expect(r.errors, summary(r)).toEqual([]) })
  it('boss plate (pocket with an island), climb and conventional, low hops lifted', () => {
    for (const run of [bossClimb, bossConv]) {
      const r = run.verify(liftLowHops(run.text))
      expect(r.errors, summary(r)).toEqual([])
      expect(r.stats.judged).toBeGreaterThan(100)
    }
  })
  it('two parts 0.5 in apart, 1/4 in', () => { const r = two.verify(); expect(r.errors, summary(r)).toEqual([]) })
})

describe('mutations', () => {
  it('shift one hole 0.05 in -> S1', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Hole/)
    shiftLines(L, s.start, s.end, 0.05, 0)
    const r = expectFails(lplate, join(L), 'S1')
    expect(r.errors.find((e) => e.code === 'S1')!.message).toMatch(/Hole/)
  })

  it('delete the last depth pass of a hole -> S2', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Hole/)
    const rs = runs(L, s)
    const last = rs[rs.length - 1]
    L.splice(last.plunge, last.moves.length + 1)
    expectFails(lplate, join(L), 'S2')
  })

  it('delete the last depth pass of the outline -> S3', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Outer profile/)
    const rs = runs(L, s)
    const last = rs[rs.length - 1]
    L.splice(last.plunge, last.moves.length + 1)
    expectFails(lplate, join(L), 'S3')
  })

  it('deepen a pass 0.05 in below the sheet -> S5', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Outer profile/)
    const rs = runs(L, s)
    const last = rs[rs.length - 1]
    const z = nums(L[last.plunge])![2]
    for (const i of [last.plunge, ...last.moves]) if (L[i].startsWith('M3')) { const v = nums(L[i])!; v[2] = z - 0.05; L[i] = setNums(L[i], v) }
    expectFails(lplate, join(L), 'S5')
  })

  it('rapid XY at cutting depth -> S4', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Outer profile/)
    const i = runs(L, s)[0].moves.find((k) => L[k].startsWith('M3'))!
    L[i] = L[i].replace(/^M3/, 'J3')
    expectFails(lplate, join(L), 'S4')
  })

  it('remove the final retract -> S4', () => {
    const L = lines(lplate.text)
    const end = L.lastIndexOf('C7')
    let k = end - 1
    while (!L[k].startsWith('J3')) k--
    L.splice(k, 1)
    const r = expectFails(lplate, join(L), 'S4')
    expect(summary(r)).toMatch(/final retract/)
  })

  it('swap an arc direction -> S8', () => {
    const L = lines(lplate.text)
    const i = L.findIndex((l) => l.startsWith('CG'))
    L[i] = L[i].endsWith(', -1') ? L[i].replace(/, -1$/, ', 1') : L[i].replace(/, 1$/, ', -1')
    expectFails(lplate, join(L), 'S8')
  })

  it('a 200 degree arc -> S8', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Hole/)
    const run = runs(L, s)[0]
    const [sx, sy] = nums(L[run.plunge])!
    const first = nums(L[run.moves[0]])!
    const cx = sx + first[2], cy = sy + first[3], R = Math.hypot(first[2], first[3])
    const dir = first[4]
    const a0 = Math.atan2(sy - cy, sx - cx), a = a0 + (dir === 1 ? -1 : 1) * (200 * Math.PI) / 180
    const px = cx + R * Math.cos(a), py = cy + R * Math.sin(a)
    const repl = [`CG, , ${px.toFixed(4)}, ${py.toFixed(4)}, ${(cx - sx).toFixed(4)}, ${(cy - sy).toFixed(4)}, , ${dir}`,
      `CG, , ${sx.toFixed(4)}, ${sy.toFixed(4)}, ${(cx - +px.toFixed(4)).toFixed(4)}, ${(cy - +py.toFixed(4)).toFixed(4)}, , ${dir}`]
    L.splice(run.moves[0], run.moves.length, ...repl)
    const r = expectFails(lplate, join(L), 'S8')
    expect(summary(r)).toMatch(/sweeps 200\.\d degrees/)
  })

  it('remove TR and C6 -> S9', () => {
    const L = lines(lplate.text).filter((l) => !/^TR, /.test(l) && l !== 'C6')
    expectFails(lplate, join(L), 'S9')
  })

  it('drop the outline -> S3', () => {
    const L = lines(lplate.text)
    const s = findSection(L, /^Outer profile/)
    // keep the tool-change block if the outline happens to be the first operation
    const firstMove = L.findIndex((l, i) => i > s.start && /^J2/.test(l))
    const from = sections(L)[0] === s ? firstMove : s.start
    L.splice(from, s.end - from)
    expectFails(lplate, join(L), 'S3')
  })

  it('cut into a neighbour -> S1 naming the neighbour', () => {
    const L = lines(two.text)
    const outlines = sections(L).filter((s) => /^Outer profile/.test(s.name))
    // the outline of the part on the right, moved 0.3 in towards the other part (gap 0.5, kerf 0.25)
    const right = outlines.find((s) => runPoints(L, runs(L, s)[0]).every((p) => p.x > 3.2))!
    shiftLines(L, right.start, right.end, -0.3, 0)
    const r = expectFails(two, join(L), 'S1')
    expect(r.errors.filter((e) => e.code === 'S1').map((e) => e.message).join(' ')).toMatch(/Part A/)
  })

  it('feed 0 -> S6', () => {
    const L = lines(lplate.text)
    const i = L.findIndex((l) => l.startsWith('MS, '))
    L[i] = 'MS, 0.0000, 0.1250'
    expectFails(lplate, join(L), 'S6')
  })

  it('unknown command -> S10', () => {
    const L = lines(lplate.text)
    L.splice(L.findIndex((l) => l.startsWith('J2')), 0, 'MH, 1, 2')
    expectFails(lplate, join(L), 'S10')
  })

  it('truncated file -> S10', () => {
    expectFails(lplate, lplate.text.slice(0, Math.floor(lplate.text.length / 2)), 'S10')
    const L = lines(lplate.text)
    expectFails(lplate, join(L.slice(0, L.length - 4)), 'S10') // the unit-error block is gone
  })

  // Pocket laps: which ring is the island lap, the wall lap and an interior ring follows from their distance to
  // the boss centre (2, 2): island 0.5 + r, wall 1.5 - r.
  const lapOf = (L: string[], want: 'island' | 'wall' | 'interior') => {
    const s = findSection(L, /pocket/i)
    const laps = runs(L, s).map((r) => ({ r, d: Math.max(...runPoints(L, r).map((p) => Math.hypot(p.x - 2, p.y - 2))) }))
    const pick = want === 'island' ? laps.find((l) => Math.abs(l.d - 0.5625) < 0.01)
      : want === 'wall' ? laps.find((l) => Math.abs(l.d - 1.4375) < 0.01)
        : laps.find((l) => l.d > 0.8 && l.d < 1.2)
    expect(pick, `no ${want} lap`).toBeDefined()
    return pick!.r
  }
  for (const want of ['island', 'wall', 'interior'] as const) {
    for (const run of [bossClimb, bossConv]) {
      const dir = run === bossClimb ? 'climb' : 'conventional'
      it(`reversed ${want} lap (${dir}) -> S8 at cut time`, () => {
        const L = lines(liftLowHops(run.text))
        reverseLap(L, lapOf(L, want))
        const r = expectFails(run, join(L), 'S8')
        expect(codes(r)).toEqual(['S8'])
      })
    }
  }
})
