import { describe, it } from 'vitest'
import { runProperty } from './property'

describe.skipIf(!!process.env.NOPROP)('pocket property test (part 2 of 4)', () => {
  it('random pockets 51-100 x 3 tools: zero silent uncut ground', { timeout: 600000 }, () => { runProperty(51, 100) })
})
