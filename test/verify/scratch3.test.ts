import { it } from 'vitest'
import { codes, line, model, pipeline, rect, summary } from './helpers'
import type { Loop } from '../../src/geom'
const poly = (pts: [number, number][]): Loop => pts.map((p, i) => line(p, pts[(i + 1) % pts.length]))
it('scratch3', () => {
  const show = (name: string, m: any, o: any = {}) => {
    const run = pipeline(m, o); const r = run.verify()
    console.log(`== ${name}: gen=${JSON.stringify(run.prog.warnings)} codes=${codes(r)}\n${summary(r).slice(0, 500)}`)
  }
  for (const w of [0.2, 0.24, 0.15]) for (const tool of ['0.25', '0.1875']) {
    show(`notch ${w} ${tool}`, model([{ name: 'Notch', outline: poly([[0, 0], [2, 0], [2, 1], [2 + w, 1], [2 + w, 0], [4, 0], [4, 2], [0, 2]]) }]), { tool })
    show(`dumbbell ${w} ${tool}`, model([{ name: 'Plate', outline: rect(0, 0, 4, 3), holes: [poly([[0.5, 0.5], [1.5, 0.5], [1.5, 1.5 - w / 2], [2.5, 1.5 - w / 2], [2.5, 0.5], [3.5, 0.5], [3.5, 2.5], [2.5, 2.5], [2.5, 1.5 + w / 2], [1.5, 1.5 + w / 2], [1.5, 2.5], [0.5, 2.5]].reverse() as [number, number][])] }]), { tool })
  }
}, 120000)
