// Strict reader of the OpenSBP subset that postOpenSBP writes, turned back into machine motion (S12).
//
// Anything outside the subset is an S10 error: an unknown command, a malformed number, extra spaces,
// non-ASCII text, a missing final newline, motion after END. The reader never guesses.
//
// Semantics used (ShopBot OpenSBP):
//   J2 x,y / J3 x,y,z / JZ z     jog (rapid) moves, straight lines
//   M2 x,y / M3 x,y,z / MZ z     feed moves at the MS speeds (XY speed for moves with XY travel, Z speed otherwise)
//   CG, , x, y, i, j, , dir      arc at the current Z, centre = start + (i, j), dir 1 = CW, -1 = CCW;
//                                an end point equal to the start is a FULL circle
//   MS, xy, z                    move speeds in inches per SECOND
//   TR rpm, C6 spindle on, C7 spindle off, C9 tool change macro, PAUSE n dwell

import { Code, Issues } from './types'

export type CmdName =
  | 'SA' | 'CN' | 'IF' | 'SET' | 'C6' | 'C7' | 'C9' | 'TR' | 'PAUSE' | 'MS' | 'JS'
  | 'J2' | 'J3' | 'JZ' | 'M2' | 'M3' | 'MZ' | 'CG' | 'END' | 'LABEL' | 'COMMENT' | 'BLANK'

export interface SbpCmd {
  line: number
  name: CmdName
  /** Numeric arguments (CG: x, y, i, j, dir). */
  args: number[]
  /** SET: variable name and value text; LABEL: label; COMMENT: text. */
  key?: string
  text?: string
}

const NUM = /^-?\d+(\.\d+)?$/
const num = (t: string) => (NUM.test(t) ? parseFloat(t) : NaN)

const ARGC: Partial<Record<CmdName, number>> = {
  SA: 0, C6: 0, C7: 0, C9: 0, END: 0, CN: 1, TR: 1, MS: 2, JS: 2, JZ: 1, MZ: 1, J2: 2, M2: 2, J3: 3, M3: 3,
}

export interface ParsedText { cmds: SbpCmd[]; issues: Issues }

/** Syntax only: every line must be one of the known forms. */
export function parseSbpText(text: string, issues = new Issues()): ParsedText {
  const cmds: SbpCmd[] = []
  const bad = (line: number, msg: string, code: Code = 'S10') =>
    issues.error(code, `Line ${line}: ${msg}`, { line }, `${code}|syntax`, 8)

  if (!text.length) { issues.error('S10', 'The file is empty.'); return { cmds, issues } }
  if (!text.endsWith('\n')) issues.error('S10', 'The file does not end with a newline: it may be truncated.')
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()

  lines.forEach((raw, k) => {
    const line = k + 1
    // eslint-disable-next-line no-control-regex
    if (/[^\x20-\x7E]/.test(raw)) { bad(line, 'contains a non-ASCII or control character.'); return }
    const s = raw
    if (s === '') { cmds.push({ line, name: 'BLANK', args: [] }); return }
    if (s.startsWith("'")) { cmds.push({ line, name: 'COMMENT', args: [], text: s.slice(1).trim() }); return }
    if (s !== s.trim()) { bad(line, `unexpected spaces around "${s.trim().slice(0, 30)}".`); return }
    if (/^[A-Z_][A-Z0-9_]*:$/.test(s)) { cmds.push({ line, name: 'LABEL', args: [], key: s.slice(0, -1) }); return }
    if (s === 'IF %(25)=1 THEN GOTO UNIT_ERROR') { cmds.push({ line, name: 'IF', args: [], key: 'UNIT_ERROR' }); return }
    let m = /^&([A-Za-z]+) = (.+)$/.exec(s)
    if (m) { cmds.push({ line, name: 'SET', args: [], key: m[1], text: m[2] }); return }
    m = /^PAUSE(?: (\d+(?:\.\d+)?))?$/.exec(s)
    if (m) { cmds.push({ line, name: 'PAUSE', args: m[1] ? [parseFloat(m[1])] : [] }); return }

    const parts = s.split(', ')
    const name = parts[0] as CmdName
    if (name === 'CG') {
      // CG, , x, y, i, j, , dir   (diameter and O/I/T fields empty: plain arc, no plunge, no repeats)
      if (parts.length !== 8 || parts[1] !== '' || parts[6] !== '') { bad(line, `malformed arc "${s.slice(0, 40)}".`); return }
      const a = [parts[2], parts[3], parts[4], parts[5], parts[7]].map(num)
      if (a.some((x) => !Number.isFinite(x)) || (a[4] !== 1 && a[4] !== -1)) { bad(line, `malformed arc "${s.slice(0, 40)}".`); return }
      cmds.push({ line, name, args: a })
      return
    }
    const argc = ARGC[name]
    if (argc === undefined) { bad(line, `unknown command "${s.slice(0, 30)}".`); return }
    if (parts.length - 1 !== argc) { bad(line, `${name} needs ${argc} value${argc === 1 ? '' : 's'}: "${s.slice(0, 40)}".`); return }
    const a = parts.slice(1).map(num)
    if (a.some((x) => !Number.isFinite(x))) { bad(line, `malformed number in "${s.slice(0, 40)}".`); return }
    cmds.push({ line, name, args: a })
  })
  return { cmds, issues }
}

/** One motion of the machine, in machine coordinates (inches). */
export interface Move {
  line: number
  cmd: 'J2' | 'J3' | 'JZ' | 'M2' | 'M3' | 'MZ' | 'CG'
  rapid: boolean
  x0: number; y0: number; z0: number
  x1: number; y1: number; z1: number
  /** Arcs: centre, start/end radius, start angle, signed sweep (positive = CCW). */
  arc?: { cx: number; cy: number; r0: number; r1: number; a0: number; sweep: number }
  /** Feed speeds in force (in/s); NaN when none was set. */
  msXY: number
  msZ: number
  spindleOn: boolean
  /** Index into Program.sections. */
  section: number
}

export interface Section { name: string; line: number }

export interface Program {
  cmds: SbpCmd[]
  moves: Move[]
  sections: Section[]
  vars: Record<string, string>
  rpm?: number
  /** Line of the first cutting (M/CG) move, if any. */
  firstFeedLine?: number
}

const TAU = Math.PI * 2
const MOTION = new Set<CmdName>(['J2', 'J3', 'JZ', 'M2', 'M3', 'MZ', 'CG'])

/**
 * Interpret the commands as a ShopBot would. Structure (S10), spindle (S9), feed (S6) and arc geometry (S8)
 * problems that are visible without the stock are reported here.
 */
export function interpret(parsed: ParsedText): Program {
  const { cmds, issues } = parsed
  const moves: Move[] = []
  const sections: Section[] = [{ name: 'File header', line: 1 }]
  const vars: Record<string, string> = {}
  let x = NaN, y = NaN, z = NaN
  let msXY = NaN, msZ = NaN
  let spindle = false, rpm: number | undefined, toolSet = false, dwell = false
  let firstFeedLine: number | undefined
  let ended = false
  let pendingComment: { text: string; line: number } | null = null
  const exec = cmds.filter((c) => c.name !== 'BLANK' && c.name !== 'COMMENT')

  // ---- header (S10) ----
  const head = exec.slice(0, 3).map((c) => c.name === 'CN' ? `CN${c.args[0]}` : c.name)
  if (head[0] !== 'SA' || head[1] !== 'CN90' || head[2] !== 'IF')
    issues.error('S10', 'The file must start with SA, CN, 90 and the unit check (IF %(25)=1 THEN GOTO UNIT_ERROR).')

  const err = (code: Code, line: number, msg: string, key?: string, limit = 3) =>
    issues.error(code, `Line ${line}: ${msg}`, { line }, key ?? `${code}|${msg}`, limit)

  let mainEnd = -1
  for (let k = 0; k < cmds.length; k++) {
    const c = cmds[k]
    if (c.name === 'COMMENT') { pendingComment = { text: c.text ?? '', line: c.line }; continue }
    if (c.name === 'BLANK') continue
    if (ended) continue // only the unit-error block may follow the main END (checked below)
    if (pendingComment) {
      // A comment directly followed by commands names the next section (posted: one comment per operation).
      sections.push({ name: pendingComment.text, line: pendingComment.line })
      pendingComment = null
    }
    switch (c.name) {
      case 'SA': case 'IF': case 'C9': break
      case 'CN':
        if (c.args[0] !== 90) err('S10', c.line, `unexpected CN, ${c.args[0]} before the end of the program.`)
        break
      case 'SET': {
        vars[c.key!] = c.text!
        if (c.key === 'Tool') {
          if (!/^\d+$/.test(c.text!)) err('S10', c.line, `tool number "${c.text}" is not a whole number.`)
          toolSet = true
        } else if (c.key === 'PWMaterial') {
          if (!NUM.test(c.text!)) err('S10', c.line, `material thickness "${c.text}" is not a number.`)
        } else if (c.key === 'PWZorigin') {
          if (c.text !== 'Part Surface') err('S10', c.line, `Z origin must be "Part Surface" (Z0 = top of the stock), not "${c.text}".`)
        } else if (c.key === 'ToolName') {
          if (!/^"[^"]*"$/.test(c.text!)) err('S10', c.line, 'tool name must be one quoted string.')
        } else err('S10', c.line, `unknown variable &${c.key}.`)
        break
      }
      case 'TR':
        rpm = c.args[0]
        if (rpm < 5000 || rpm > 24000) err('S9', c.line, `spindle speed ${rpm} rpm is outside 5000-24000.`)
        break
      case 'C6':
        if (rpm === undefined) err('S9', c.line, 'spindle started (C6) before its speed was set (TR).')
        if (!toolSet) err('S9', c.line, 'spindle started (C6) before the tool number (&Tool) was set.')
        spindle = true; dwell = false
        break
      case 'PAUSE': if (spindle) dwell = true; break
      case 'C7': spindle = false; break
      case 'MS':
      case 'JS': {
        const [a, b] = c.args
        for (const v of [a, b]) {
          if (!(v > 0)) err('S6', c.line, `${c.name} speed ${v} is not above zero.`)
          else if (c.name === 'MS' && v > 10) err('S6', c.line, `${c.name} speed ${v} in/s is above the 600 in/min limit.`)
        }
        if (c.name === 'MS') { msXY = a; msZ = b }
        break
      }
      case 'END':
        ended = true; mainEnd = k
        break
      case 'LABEL':
        err('S10', c.line, `label ${c.key}: inside the program.`)
        break
      default: {
        // motion
        const name = c.name as Move['cmd']
        const feed = name[0] === 'M' || name === 'CG'
        if (feed) {
          if (firstFeedLine === undefined) {
            firstFeedLine = c.line
            if (!spindle) err('S9', c.line, 'cutting move before the spindle was started (TR, C6).', 'S9|nospindle', 1)
            else if (!dwell) err('S9', c.line, 'cutting move without a dwell (PAUSE) after the spindle start.')
          } else if (!spindle) err('S9', c.line, 'cutting move while the spindle is stopped.', 'S9|nospindle', 1)
          if (!(msXY > 0) || !(msZ > 0)) err('S6', c.line, 'cutting move without a valid move speed (MS).', 'S6|noms', 1)
        }
        let nx = x, ny = y, nz = z
        const a = c.args
        if (name === 'J2' || name === 'M2') { nx = a[0]; ny = a[1] }
        else if (name === 'J3' || name === 'M3') { nx = a[0]; ny = a[1]; nz = a[2] }
        else if (name === 'JZ' || name === 'MZ') nz = a[0]
        else { nx = a[0]; ny = a[1] }
        const xyChange = name !== 'JZ' && name !== 'MZ' && (nx !== x || ny !== y)
        if (Number.isNaN(z) && xyChange)
          err('S4', c.line, 'XY move before the tool height is known (start with JZ to the clearance height).', 'S4|unknownz', 1)
        else if ((Number.isNaN(x) || Number.isNaN(y)) && (feed || name === 'J2' && Number.isNaN(z)))
          err('S4', c.line, `${name} from an unknown XY position.`, 'S4|unknownxy', 1)
        const m: Move = {
          line: c.line, cmd: name, rapid: !feed,
          x0: Number.isNaN(x) ? nx : x, y0: Number.isNaN(y) ? ny : y, z0: Number.isNaN(z) ? Math.max(nz, 0) : z,
          x1: nx, y1: ny, z1: nz, msXY, msZ, spindleOn: spindle, section: sections.length - 1,
        }
        if (Number.isNaN(m.z1)) m.z1 = m.z0
        if (name === 'CG') {
          const [ex, ey, i, j, dir] = a
          const cx = m.x0 + i, cy = m.y0 + j
          const r0 = Math.hypot(i, j), r1 = Math.hypot(ex - cx, ey - cy)
          const a0 = Math.atan2(m.y0 - cy, m.x0 - cx)
          const a1 = Math.atan2(ey - cy, ex - cx)
          const full = ex === m.x0 && ey === m.y0
          const raw = a1 - a0
          const sweep = dir === 1
            ? (full ? -TAU : -(((-raw % TAU) + TAU) % TAU))
            : (full ? TAU : ((raw % TAU) + TAU) % TAU)
          m.arc = { cx, cy, r0, r1, a0, sweep }
          if (r0 < 1e-4) err('S8', c.line, 'arc with zero radius.')
          if (Math.abs(r0 - r1) >= 0.002)
            err('S8', c.line, `arc centre does not fit: start radius ${r0.toFixed(4)}, end radius ${r1.toFixed(4)} (limit 0.002 in).`, 'S8|radius', 3)
          if (full) err('S8', c.line, 'arc ends where it starts, which OpenSBP cuts as a FULL circle.', 'S8|full', 3)
          else if (Math.abs(sweep) > Math.PI + 1e-6)
            err('S8', c.line, `arc sweeps ${(Math.abs(sweep) * 180 / Math.PI).toFixed(1)} degrees; at most 180 are allowed.`, 'S8|sweep', 3)
        }
        x = m.x1; y = m.y1; z = m.z1
        moves.push(m)
      }
    }
  }
  if (!ended) issues.error('S10', 'The program has no END: the file is incomplete.')
  else {
    // C7 must come after the last move, right before END.
    let lastMove = -1, lastC7 = -1
    for (let k = 0; k < mainEnd; k++) {
      const nm = cmds[k].name
      if (nm === 'C7') lastC7 = k
      else if (MOTION.has(nm)) lastMove = k
    }
    if (lastC7 < 0 || lastC7 < lastMove) issues.error('S9', 'The spindle is not stopped (C7) after the last move.')
    const tail = cmds.slice(mainEnd + 1).filter((c) => c.name !== 'BLANK' && c.name !== 'COMMENT')
      .map((c) => c.name === 'CN' ? `CN${c.args[0]}` : c.name === 'LABEL' ? `L:${c.key}` : c.name)
    if (tail.join(' ') !== 'L:UNIT_ERROR CN91 END')
      issues.error('S10', 'After END the file must hold exactly the unit-error block (UNIT_ERROR:, CN, 91, END).')
  }
  if (!exec.some((c) => c.name === 'IF')) issues.error('S10', 'The unit check (IF %(25)=1 THEN GOTO UNIT_ERROR) is missing.')
  if (vars.PWZorigin === undefined) issues.error('S10', 'The file does not say where Z0 is (&PWZorigin).')
  if (vars.PWMaterial === undefined) issues.error('S10', 'The file does not give the material thickness (&PWMaterial).')
  return { cmds, moves, sections, vars, rpm, firstFeedLine }
}

export function parseSbp(text: string, issues = new Issues()): Program {
  return interpret(parseSbpText(text, issues))
}
