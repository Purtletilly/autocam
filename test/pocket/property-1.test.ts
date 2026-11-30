import { describe, it } from 'vitest'
import { runProperty } from './property'

describe.skipIf(!!process.env.NOPROP)('pocket property test (part 1 of 4)', () => {
  it('random pockets 1-50 x 3 tools: zero silent uncut ground', { timeout: 600000 }, () => { runProperty(1, 50) })
})
