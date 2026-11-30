import { it } from 'vitest'
import { pipeline, sample } from './helpers'
it('scratch', () => {
  for (const s of (process.env.S ?? 'l-plate,counterbore-plate').split(',')) {
    const m = sample(s)
    for (const tool of ['0.125', '0.1875', '0.25']) for (const material of ['polycarbonate', 'aluminum']) for (const direction of ['climb', 'conventional'] as const) {
      const turns = +(process.env.T ?? 0), corner = (process.env.C ?? 'bl') as any
      const run = pipeline(m, { tool, material, direction, turns, corner })
      const r = run.verify()
      console.log(`${s} ${tool} ${material} ${direction} ms=${r.stats.ms.toFixed(0)} codes=${[...new Set(r.errors.map(e=>e.code))]} gen=${run.prog.warnings.length}` + (process.env.V ? '\n' + r.errors.filter(e => e.code !== 'S4').map(e => '   ' + e.code + ' ' + e.message).slice(0, 6).join('\n') : ''))
    }
  }
}, 600000)
