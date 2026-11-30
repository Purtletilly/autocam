// The three samples x 3 tools x 2 materials x climb/conventional, posted by the recovered generator and checked
// by the verifier. Every failure is expected EXACTLY (rule codes, and which operations the messages name), and
// each one is a generator bug reproduced in found-bugs.test.ts. Nothing is hidden: when a generator fix lands,
// the case changes and this table must be updated.
import { describe, expect, it } from 'vitest'
import { codes, pipeline, sample, summary } from './helpers'
import { liftLowHops } from './mutate'
import type { Code, VerifyResult } from '../../src/verify'

type Expect = Partial<Record<Code, RegExp>>

const lowHop = /rapid XY move at Z 0\.0500, below the clearance plane/ // S-4: pocket laps linked at the approach height
const neighbourGouge = /^Gouge: Part \d+ .*\(by line \d+ \(Outer profile/ // S-1
const pocketOrNeighbour = /\((Pocket 0\.1250" deep|Outer profile \(8 segments\))\): cut (climb|conventional)/ // cut-time direction
const uncut = /^Uncut: /

/** Expected verifier errors per sample and tool (the same for both materials and both directions). */
const TABLE: Record<string, Record<string, Expect>> = {
  'l-plate': {
    '0.125': {},
    '0.1875': {},
    // the 0.1875 in holes are smaller than the 1/4 in tool: the generator skips them with a warning only
    '0.25': { S2: uncut },
  },
  'counterbore-plate': {
    '0.125': { S4: lowHop },
    '0.1875': { S4: lowHop },
    '0.25': { S4: lowHop },
  },
  'nested-sheet': {
    // neighbour gouge (0.1 in gaps), low hops, pocket corner pieces cut against the chosen direction (and
    // outlines cutting conventional into the neighbour they gouge), open-edge shoulder lips left uncut
    '0.125': { S1: neighbourGouge, S2: uncut, S4: lowHop, S8: pocketOrNeighbour },
    '0.1875': { S1: neighbourGouge, S4: lowHop, S8: pocketOrNeighbour },
    // as above; the shoulder pockets are unreachable with 1/4 in and only warned about, so they stay uncut
    '0.25': { S1: neighbourGouge, S2: uncut, S4: lowHop, S8: pocketOrNeighbour },
  },
}

function check(r: VerifyResult, want: Expect) {
  expect(codes(r), summary(r)).toEqual((Object.keys(want) as Code[]).sort())
  for (const e of r.errors) expect(e.message, `${e.code} not explained by a known bug`).toMatch(want[e.code]!)
}

describe('samples x tools x materials x directions', () => {
  for (const [name, tools] of Object.entries(TABLE)) {
    const m = sample(name)
    for (const [tool, want] of Object.entries(tools)) {
      for (const material of ['polycarbonate', 'aluminum']) {
        it(`${name} ${tool} in ${material}: ${Object.keys(want).join(', ') || 'verifies clean'}`, () => {
          for (const direction of ['climb', 'conventional'] as const) {
            const run = pipeline(m, { tool, material, direction })
            check(run.verify(), want)
          }
        }, 60000)
      }
    }
  }
})

describe('nothing hides behind the low-hop errors', () => {
  it('counterbore with the hops lifted to the clearance plane verifies clean (all tools, materials, directions)', () => {
    const m = sample('counterbore-plate')
    for (const tool of ['0.125', '0.1875', '0.25']) for (const material of ['polycarbonate', 'aluminum']) {
      for (const direction of ['climb', 'conventional'] as const) {
        const run = pipeline(m, { tool, material, direction })
        const r = run.verify(liftLowHops(run.text))
        expect(r.errors, `${tool} ${material} ${direction}\n${summary(r)}`).toEqual([])
      }
    }
  }, 60000)
  it('nested sheet with the hops lifted keeps exactly its other failures', () => {
    const run = pipeline(sample('nested-sheet'), { tool: '0.1875' })
    check(run.verify(liftLowHops(run.text)), { S1: neighbourGouge, S8: pocketOrNeighbour })
  }, 60000)
})

describe('rotations and datum corners do not change the verdict (S14)', () => {
  it('l-plate and counterbore, 4 rotations x 4 corners', () => {
    for (const [name, tool, want] of [['l-plate', '0.125', {}], ['counterbore-plate', '0.1875', { S4: lowHop }]] as const) {
      const m = sample(name)
      for (let turns = 0; turns < 4; turns++) for (const corner of ['bl', 'br', 'tl', 'tr'] as const) {
        check(pipeline(m, { tool, turns, corner }).verify(), want)
      }
    }
  }, 60000)
})
