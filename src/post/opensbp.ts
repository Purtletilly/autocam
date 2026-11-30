// ShopBot OpenSBP, following the shop's Autodesk post (ShopBot OpenSBP, 3-axis, SB3 v3.6+):
//   header   SA / CN, 90 / unit check / &PWMaterial / &PWZorigin
//   tool     C7 / &Tool / C9 / &ToolName, then TR / C6 / PAUSE 2.00
//   moves    J2, J3, M3 with every word comma separated; speeds in inches per SECOND
//   arcs     CG, , x, y, i, j, , dir   (1 = CW, -1 = CCW), at most 180 degrees each
//   end      C7 / END / UNIT_ERROR: / CN, 91 / END

import { Program } from '../cam/toolpath'
import { ascii, f4, PostMeta, splitArc } from './common'

const MAX_SWEEP = Math.PI * 0.95 // the post allows 180 degrees; stay clear of the limit

export function postOpenSBP(prog: Program, meta: PostMeta): string {
  const p = prog.params
  const ips = (ipm: number) => (ipm / 60).toFixed(4)
  const clearZ = prog.topZ + prog.settings.clearHeight
  const L: string[] = []
  const comment = (t: string) => L.push(`' ${ascii(t)}`.slice(0, 80))

  comment(meta.part)
  comment(`${meta.tool} 2-flute upcut, ${meta.material}: ${p.feedXY} ipm, plunge ${p.feedPlunge} ipm, ${p.rpm} rpm`)
  L.push('SA', 'CN, 90', 'IF %(25)=1 THEN GOTO UNIT_ERROR')
  L.push(`&PWMaterial = ${f4(prog.thickness)}`)
  L.push('&PWZorigin = Part Surface') // Z0 is always the top of the stock

  let x = 0, y = 0, z = clearZ
  prog.ops.forEach((op, n) => {
    L.push('')
    comment(op.name)
    if (n === 0) {
      L.push('C7', `&Tool = ${meta.toolNumber}`, 'C9', `&ToolName = "${ascii(meta.tool).replace(/"/g, ' in')} 2-flute upcut"`)
      L.push(`TR, ${p.rpm}`, 'C6', 'PAUSE 2.00')
      L.push(`JZ, ${f4(clearZ)}`)
    }
    op.cmds.forEach((c, k) => {
      switch (c.t) {
        case 'rapidXY':
          x = c.x; y = c.y
          L.push(k === 0 ? `J2, ${f4(x)}, ${f4(y)}` : `J3, ${f4(x)}, ${f4(y)}, ${f4(z)}`)
          if (k === 0) L.push(`MS, ${ips(p.feedXY)}, ${ips(p.feedPlunge)}`)
          break
        case 'rapidZ':
          z = c.z
          L.push(`J3, ${f4(x)}, ${f4(y)}, ${f4(z)}`)
          break
        case 'plunge':
          z = c.z
          L.push(`M3, ${f4(x)}, ${f4(y)}, ${f4(z)}`)
          break
        case 'cut':
          x = c.x; y = c.y
          L.push(`M3, ${f4(x)}, ${f4(y)}, ${f4(z)}`)
          break
        case 'arc':
          for (const a of splitArc({ x, y }, c, MAX_SWEEP)) {
            L.push(`CG, , ${f4(a.x)}, ${f4(a.y)}, ${f4(a.i)}, ${f4(a.j)}, , ${a.cw ? 1 : -1}`)
            x = a.x; y = a.y
          }
          break
      }
    })
  })
  L.push('', 'C7', 'END', '', '', 'UNIT_ERROR:', 'CN, 91', 'END')
  return L.join('\n') + '\n'
}
