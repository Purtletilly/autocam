import { it } from 'vitest'
import { analyzeFragile, clearFragileCache } from '../../src/cam/fragile'
import { S0, sampleDet } from './helpers'
it('prof', () => {
  const det = sampleDet('nested-sheet')
  for (let i = 0; i < 3; i++) {
    clearFragileCache()
    const d = { ...det }
    const t0 = performance.now()
    analyzeFragile(d, S0)
    console.log('run', (performance.now() - t0).toFixed(0))
  }
})
