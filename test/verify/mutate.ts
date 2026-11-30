// Text-level edits of posted files for the mutation tests. They work on the posted TEXT, as an operator's
// editor or a post-processor bug would, never on the in-memory Program.

export interface Section { name: string; start: number; end: number }

const f4 = (n: number) => (Math.abs(n) < 5e-5 ? 0 : n).toFixed(4)

export function lines(text: string): string[] {
  const L = text.split('\n')
  L.pop() // final newline
  return L
}
export const join = (L: string[]) => L.join('\n') + '\n'

/** Operation sections: from a comment line to the line before the next comment (the last ends before C7/END). */
export function sections(L: string[]): Section[] {
  const out: Section[] = []
  const end = L.lastIndexOf('C7')
  for (let i = 0; i < L.length; i++) {
    if (!L[i].startsWith("' ") || i < 3) continue
    if (out.length) out[out.length - 1].end = i
    out.push({ name: L[i].slice(2), start: i, end })
  }
  if (out.length) out[out.length - 1].end = Math.min(out[out.length - 1].end, end)
  return out.filter((s) => s.start < end)
}

export const findSection = (L: string[], re: RegExp, nth = 0) => sections(L).filter((s) => re.test(s.name))[nth]

/** Numbers of a command line, or null. */
export function nums(line: string): number[] | null {
  const m = /^(J2|J3|JZ|M2|M3|MZ|CG|MS)(, .*)$/.exec(line)
  if (!m) return null
  return m[2].split(', ').slice(1).filter((t) => t !== '').map(Number)
}

/** Replace a command's numbers by position (CG: x, y, i, j, dir). */
export function setNums(line: string, v: number[]): string {
  const cmd = line.split(', ')[0]
  if (cmd === 'CG') return `CG, , ${f4(v[0])}, ${f4(v[1])}, ${f4(v[2])}, ${f4(v[3])}, , ${v[4]}`
  if (cmd === 'MS') return `MS, ${v.map((x) => x.toFixed(4)).join(', ')}`
  return `${cmd}, ${v.map(f4).join(', ')}`
}

/** Shift every absolute X/Y in lines [a, b) by (dx, dy). */
export function shiftLines(L: string[], a: number, b: number, dx: number, dy: number) {
  for (let i = a; i < b; i++) {
    const cmd = L[i].split(', ')[0]
    const v = nums(L[i])
    if (!v || cmd === 'JZ' || cmd === 'MZ' || cmd === 'MS') continue
    v[0] += dx; v[1] += dy
    L[i] = setNums(L[i], v)
  }
}

/**
 * The recovered generator links pocket laps with XY rapids at the approach height (known bug S-4). For tests
 * that need an otherwise clean file, rewrite each such hop as up to the clearance plane, across, and down.
 */
export function liftLowHops(text: string, clearZ = 0.25): string {
  const L = lines(text)
  const out: string[] = []
  let x = NaN, y = NaN, z = NaN
  for (const l of L) {
    const cmd = l.split(', ')[0]
    const v = nums(l)
    if (v && cmd === 'J3' && (v[0] !== x || v[1] !== y) && (z < clearZ - 1e-9 || v[2] < clearZ - 1e-9)) {
      if (z < clearZ) out.push(`JZ, ${f4(clearZ)}`)
      out.push(`J2, ${f4(v[0])}, ${f4(v[1])}`)
      if (v[2] < clearZ) out.push(`JZ, ${f4(v[2])}`)
      x = v[0]; y = v[1]; z = v[2]
      continue
    }
    out.push(l)
    if (!v) continue
    if (cmd === 'J2' || cmd === 'M2' || cmd === 'CG') { x = v[0]; y = v[1] }
    else if (cmd === 'J3' || cmd === 'M3') { x = v[0]; y = v[1]; z = v[2] }
    else if (cmd === 'JZ' || cmd === 'MZ') z = v[0]
  }
  return join(out)
}

/** Cutting runs inside a section: index of the plunge line and of the XY moves that follow it. */
export function runs(L: string[], s: Section): { plunge: number; moves: number[] }[] {
  const out: { plunge: number; moves: number[] }[] = []
  let x = NaN, y = NaN, z = NaN
  let cur: { plunge: number; moves: number[] } | null = null
  for (let i = s.start; i < s.end; i++) {
    const cmd = L[i].split(', ')[0]
    const v = nums(L[i])
    if (!v || cmd === 'MS') continue
    if (cmd === 'M3' && v[0] === x && v[1] === y && v[2] < z) { cur = { plunge: i, moves: [] }; out.push(cur) }
    else if ((cmd === 'M3' && v[2] === z) || cmd === 'CG') cur?.moves.push(i)
    else cur = null
    if (cmd === 'J2' || cmd === 'CG') { x = v[0]; y = v[1] }
    else if (cmd === 'J3' || cmd === 'M3') { x = v[0]; y = v[1]; z = v[2] }
    else if (cmd === 'JZ' || cmd === 'MZ') z = v[0]
  }
  return out
}

/** Points of a run of straight M3 moves (plunge point first). */
export function runPoints(L: string[], r: { plunge: number; moves: number[] }): { x: number; y: number }[] {
  return [r.plunge, ...r.moves].map((i) => { const v = nums(L[i])!; return { x: v[0], y: v[1] } })
}

/** Reverse a closed lap of straight moves in place (same start point, opposite direction). */
export function reverseLap(L: string[], r: { plunge: number; moves: number[] }) {
  const z = nums(L[r.plunge])![2]
  const pts = runPoints(L, r)
  const rev = [...pts.slice(0, -1)].reverse() // p(n-1) .. p0
  r.moves.forEach((i, k) => { L[i] = `M3, ${f4(rev[k].x)}, ${f4(rev[k].y)}, ${f4(z)}` })
}

/**
 * The opposite of liftLowHops: re-create the recovered generator's low hops (known bug S-4, fixed) in a posted
 * file, so the verifier tests can show it still catches them. Every "retract to the clearance plane, rapid
 * across, rapid down to the approach plane" inside an operation (not its first move) becomes an XY rapid at
 * the approach plane.
 */
export function lowerHops(text: string, clearZ = 0.25, approachZ = 0.05): string {
  const L = lines(text)
  const out: string[] = []
  for (let i = 0; i < L.length; i++) {
    const a = nums(L[i]), b = nums(L[i + 1] ?? ''), c = nums(L[i + 2] ?? '')
    const is = (l: string, cmd: string) => l?.split(', ')[0] === cmd
    if (a && b && c && is(L[i], 'J3') && is(L[i + 1], 'J3') && is(L[i + 2], 'J3')
      && Math.abs(a[2] - clearZ) < 1e-9 && Math.abs(b[2] - clearZ) < 1e-9 && Math.abs(c[2] - approachZ) < 1e-9
      && b[0] === c[0] && b[1] === c[1] && (a[0] !== b[0] || a[1] !== b[1])) {
      out.push(`J3, ${f4(a[0])}, ${f4(a[1])}, ${f4(approachZ)}`, `J3, ${f4(b[0])}, ${f4(b[1])}, ${f4(approachZ)}`)
      i += 2
      continue
    }
    out.push(L[i])
  }
  return join(out)
}
