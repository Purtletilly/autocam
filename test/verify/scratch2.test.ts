import { it } from 'vitest'
import { circle, model, pipeline, rect, summary } from './helpers'
import { liftLowHops } from './mutate'
it('scratch2', () => {
  const m = model([{ name: 'Boss plate', outline: rect(0, 0, 4, 4), pockets: [{ loop: circle(2, 2, 1.5), floor: 0.125, islands: [circle(2, 2, 0.5, false)] }] }])
  for (const direction of ['climb', 'conventional'] as const) for (const tool of ['0.125', '0.1875', '0.25']) for (const material of ['polycarbonate', 'aluminum']) {
    const run = pipeline(m, { direction, tool, material })
    const r = run.verify(liftLowHops(run.text))
    console.log(direction, tool, material, run.prog.warnings, r.ok, r.stats.judged, summary(r))
  }
  const m2 = model([{ name: 'A', outline: rect(0, 0, 3, 2) }, { name: 'B', outline: rect(3.5, 0, 6.5, 2) }])
  const run = pipeline(m2, { tool: '0.25' }); const r = run.verify(); console.log('two', r.ok, summary(r))
}, 60000)
