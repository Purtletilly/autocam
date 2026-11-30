import { describe, it } from 'vitest'
import { runProperty } from './property'

describe.skipIf(!!process.env.NOPROP)('pocket property test (part 4 of 4)', () => {
  it('random pockets 151-200 x 3 tools: zero silent uncut ground', { timeout: 600000 }, () => { runProperty(151, 200) })
})
