import { describe, it } from 'vitest'
import { runProperty } from './property'

describe.skipIf(!!process.env.NOPROP)('pocket property test (part 3 of 4)', () => {
  it('random pockets 101-150 x 3 tools: zero silent uncut ground', { timeout: 600000 }, () => { runProperty(101, 150) })
})
