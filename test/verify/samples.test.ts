// The three samples x 3 tools x 2 materials x climb/conventional, posted by the generator and checked by the
// verifier. Every failure is expected EXACTLY (rule codes, and which operations the messages name), and each one
// is either a refusal the generator reports itself (Program.errors, which block the file) or a generator bug
// reproduced in found-bugs.test.ts. Nothing is hidden: when a generator fix lands, the case changes and this
// table must be updated.
//
// History: S-4 (low hops) is fixed, so the counterbore verifies clean; S-1 is fixed by refusing the outlines on
// the nested sheet (0.1 in gaps are too narrow for every bit), so the nested sheet no longer gouges a
// neighbour; it is blocked by the generator (Program.errors), and the verifier reports the outlines as not cut
// (S3) and, with no outline cut, the placement check cannot find the parts' corner (S7).
import { describe, expect, it } from 'vitest'
import { codes, pipeline, sample, summary } from './helpers'
import { liftLowHops } from './mutate'
import type { Code, VerifyResult } from '../../src/verify'

type Expect = Partial<Record<Code, RegExp>>

const pocketDirection = /\(Pocket 0\.1250" deep\): cut (climb|conventional)/ // cut-time direction of shoulder corner pieces (W3)
const uncut = /^Uncut: /
const refusedOutline = /^Not cut free: the outline of Part \d+ /     // refused by the clearance check (blocked file)
const noCorner = /^Placement: the through cuts are [\d.]+ in off the STEP outline/ // no outline cut: no corner to find

/** Expected verifier errors per sample and tool (the same for both materials and both directions). */
const TABLE: Record<string, Record<string, Expect>> = {
  'l-plate': {
    '0.125': {},
    '0.1875': {},
    // the 0.1875 in holes are smaller than the 1/4 in tool: the generator refuses them (Program.errors)
    '0.25': { S2: uncut },
  },
  'counterbore-plate': {
    '0.125': {},
    '0.1875': {},
    '0.25': {},
  },
  'nested-sheet': {
    // outlines refused (blocked file), pocket corner pieces cut against the chosen direction, open-edge
    // shoulder lips left uncut
    '0.125': { S2: uncut, S3: refusedOutline, S7: noCorner, S8: pocketDirection },
    '0.1875': { S3: refusedOutline, S7: noCorner, S8: pocketDirection },
    // the shoulder pockets are unreachable with 1/4 in: refused (Program.errors), so they stay uncut
    '0.25': { S2: uncut, S3: refusedOutline, S7: noCorner },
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

describe('generator refusals are reported by the generator itself', () => {
  it('every sample case with verifier errors has Program.errors (the file is blocked before the check)', () => {
    for (const [name, tools] of Object.entries(TABLE)) for (const [tool, want] of Object.entries(tools)) {
      const run = pipeline(sample(name), { tool })
      expect(run.prog.errors.length > 0, `${name} ${tool}`).toBe(Object.keys(want).length > 0)
    }
  }, 60000)
})

describe('no low hops are left to hide (S-4 fixed)', () => {
  it('liftLowHops changes nothing in any posted sample file (all tools, materials, directions)', () => {
    for (const name of Object.keys(TABLE)) {
      const m = sample(name)
      for (const tool of ['0.125', '0.1875', '0.25']) for (const material of ['polycarbonate', 'aluminum']) {
        for (const direction of ['climb', 'conventional'] as const) {
          const run = pipeline(m, { tool, material, direction })
          expect(liftLowHops(run.text), `${name} ${tool} ${material} ${direction}`).toBe(run.text)
        }
      }
    }
  }, 60000)
})

describe('rotations and datum corners do not change the verdict (S14)', () => {
  it('l-plate and counterbore, 4 rotations x 4 corners', () => {
    for (const [name, tool, want] of [['l-plate', '0.125', {}], ['counterbore-plate', '0.1875', {}]] as const) {
      const m = sample(name)
      for (let turns = 0; turns < 4; turns++) for (const corner of ['bl', 'br', 'tl', 'tr'] as const) {
        check(pipeline(m, { tool, turns, corner }).verify(), want)
      }
    }
  }, 60000)
})
