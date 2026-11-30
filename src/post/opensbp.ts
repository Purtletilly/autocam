// ShopBot OpenSBP, following the shop's Autodesk post (ShopBot OpenSBP, 3-axis, SB3 v3.6+):
//   header   SA / CN, 90 / unit check / &PWMaterial / &PWZorigin
//   tool     C7 / &Tool / C9 / &ToolName, then TR / C6 / PAUSE 2.00
//   moves    J2, J3, M3 with every word comma separated; speeds in inches per SECOND
//   arcs     CG, , x, y, i, j, , dir   (1 = CW, -1 = CCW), at most 180 degrees each
//   end      C7 / END / UNIT_ERROR: / CN, 91 / END
//
// The post checks its input again (settings, cut parameters, the command stream) and writes a comment-only
// file with no motion when anything is wrong. Program errors are listed at the top: `' ERROR - DO NOT RUN: ...`
// unless the owner overrode them (`' OVERRIDDEN ERROR (owner accepted the risk): ...`). An override only changes
// those comment lines: cuts the generator refused are not in the program and are never put back.

import { Cmd, Program, validateProgram, validateSettings } from '../cam/toolpath'
import { validateCutParams } from '../cam/library'
import { ascii, f4, PostMeta, splitArc } from './common'

const MAX_SWEEP = Math.PI * 0.95 // the post allows 180 degrees; stay clear of the limit
/** shopbot.cps minimumChordLength: shorter arc pieces are posted as lines (or dropped when they round to nothing). */
export const MIN_CHORD = 0.0098
/** Arcs with a smaller radius are posted as lines. */
export const MIN_ARC_RADIUS = 1e-4

export const OVERRIDE_PREFIX = 'OVERRIDDEN ERROR (owner accepted the risk): '
export const ERROR_PREFIX = 'ERROR - DO NOT RUN: '

/** Comment lines of at most 80 characters (long messages wrap onto continuation lines). */
function commentLines(text: string, first = ''): string[] {
  const words = ascii(`${first}${text}`).split(/\s+/).filter(Boolean)
  const out: string[] = []
  let cur = "'"
  for (const w of words) {
    const add = `${cur} ${w}`
    if (add.length > 80 && cur.length > 4) { out.push(cur); cur = `'   ${w}` } else cur = add
  }
  out.push(cur.slice(0, 200))
  return out
}

function metaErrors(meta: PostMeta): string[] {
  const e: string[] = []
  if (!meta || !Number.isInteger(meta.toolNumber) || meta.toolNumber < 1 || meta.toolNumber > 99) e.push('The tool number must be a whole number from 1 to 99.')
  return e
}

export function postOpenSBP(prog: Program, meta: PostMeta, overriddenErrors: readonly string[] = []): string {
  const p = prog.params
  const L: string[] = []
  const comment = (t: string) => L.push(...commentLines(t))

  comment(meta?.part ?? '')
  // The post's own checks (the generator ran them too): failure means no motion at all.
  const fatal = [
    ...validateSettings(prog.settings), ...validateCutParams(p), ...metaErrors(meta),
    ...(prog.ops.length ? validateProgram(prog) : []),
  ]
  if (fatal.length || !prog.ops.length) {
    const why = [...new Set([...fatal, ...(prog.errors ?? [])])]
    if (!why.length) why.push('The program has no operations.')
    for (const m of why) L.push(...commentLines(m, ERROR_PREFIX))
    comment('No motion was written: this file must not be run.')
    return L.join('\n') + '\n'
  }

  const ips = (ipm: number) => (ipm / 60).toFixed(4)
  const clearZ = prog.topZ + prog.settings.clearHeight
  comment(`${meta.tool} 2-flute upcut, ${meta.material}: ${p.feedXY} ipm, plunge ${p.feedPlunge} ipm, ${p.rpm} rpm`)
  const accepted = new Set(overriddenErrors)
  for (const m of overriddenErrors) L.push(...commentLines(m, OVERRIDE_PREFIX))
  for (const m of prog.errors ?? []) if (!accepted.has(m)) L.push(...commentLines(m, ERROR_PREFIX))
  L.push('SA', 'CN, 90', 'IF %(25)=1 THEN GOTO UNIT_ERROR')
  L.push(`&PWMaterial = ${f4(prog.thickness)}`)
  L.push('&PWZorigin = Part Surface') // Z0 is always the top of the stock

  let x = 0, y = 0, z = clearZ
  const line = (nx: number, ny: number) => {
    if (f4(nx) !== f4(x) || f4(ny) !== f4(y)) L.push(`M3, ${f4(nx)}, ${f4(ny)}, ${f4(z)}`)
    x = nx; y = ny
  }
  const arc = (c: Extract<Cmd, { t: 'arc' }>) => {
    if (Math.hypot(c.i, c.j) < MIN_ARC_RADIUS) { line(c.x, c.y); return }
    for (const a of splitArc({ x, y }, c, MAX_SWEEP)) {
      // A piece whose chord is shorter than the controller's minimum is a straight move (its sagitta is tiny);
      // when it rounds to no move at all it is dropped, so no CG can ever read as a full circle.
      if (Math.hypot(a.x - x, a.y - y) < MIN_CHORD || f4(a.x) === f4(x) && f4(a.y) === f4(y)) { line(a.x, a.y); continue }
      L.push(`CG, , ${f4(a.x)}, ${f4(a.y)}, ${f4(a.i)}, ${f4(a.j)}, , ${a.cw ? 1 : -1}`)
      x = a.x; y = a.y
    }
  }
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
          line(c.x, c.y)
          break
        case 'arc':
          arc(c)
          break
      }
    })
  })
  L.push('', 'C7', 'END', '', '', 'UNIT_ERROR:', 'CN, 91', 'END')
  return L.join('\n') + '\n'
}
