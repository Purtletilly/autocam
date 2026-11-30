// The 20-part nested sample: pocketing every non-round pocket (cold cache) must stay well under a second.
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseStep } from '../../src/step/parser'
import { detectFeatures } from '../../src/cam/features'
import { pocketRingsCached } from '../../src/cam/pocket'
import { asCircle } from '../../src/geom'

describe('pocket performance', () => {
  it('nested-sheet.step: all pockets with the 1/8 in tool in well under a second', () => {
    const det = detectFeatures(parseStep(readFileSync('public/samples/nested-sheet.step', 'utf8')))
    const profiles = det.features.filter((f) => f.kind === 'profile').map((f) => f.loop)
    const pockets = det.features.filter((f) => f.kind === 'pocket' && (f.islands?.length || !asCircle(f.loop)))
    expect(pockets.length).toBe(40)
    const t = performance.now()
    let errors = 0
    for (const f of pockets) if (pocketRingsCached(f.loop, f.islands ?? [], profiles, 0.0625, 0.125).error) errors++
    const ms = performance.now() - t
    console.log(`nested sheet pocketing: ${ms.toFixed(0)} ms for ${pockets.length} pockets`)
    expect(errors).toBe(0)
    expect(ms).toBeLessThan(800)
  })
})
