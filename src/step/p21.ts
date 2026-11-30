// ISO 10303-21 (STEP physical file) reader: splits the DATA section into entity instances.
// Knows nothing about geometry. Every problem is reported; nothing is silently skipped.

export type Val = number | string | null | { ref: number } | { en: string } | Val[] | { type: string; args: Val[] }
export interface Part { name: string; args: Val[] }

export class Reader {
  i = 0
  constructor(readonly s: string) {}
  ws() { while (this.i < this.s.length && /\s/.test(this.s[this.i])) this.i++ }
  ident(): string {
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.s.slice(this.i, this.i + 120))
    if (!m) throw new Error(`unexpected "${this.s.slice(this.i, this.i + 30)}"`)
    this.i += m[0].length
    return m[0].toUpperCase()
  }
  value(): Val {
    this.ws()
    const c = this.s[this.i]
    if (c === undefined) throw new Error('unexpected end of entity')
    if (c === '#') {
      this.i++
      const j = this.i
      while (/\d/.test(this.s[this.i])) this.i++
      if (j === this.i) throw new Error('bad reference')
      return { ref: +this.s.slice(j, this.i) }
    }
    if (c === "'") {
      this.i++
      let out = ''
      for (;;) {
        const ch = this.s[this.i++]
        if (ch === undefined) throw new Error('unterminated string')
        if (ch === "'") {
          if (this.s[this.i] === "'") { out += "'"; this.i++; continue }
          break
        }
        out += ch
      }
      return out
    }
    if (c === '"') { // binary
      const j = this.s.indexOf('"', this.i + 1)
      if (j < 0) throw new Error('unterminated binary')
      const out = this.s.slice(this.i + 1, j)
      this.i = j + 1
      return out
    }
    if (c === '(') {
      this.i++
      const items: Val[] = []
      this.ws()
      if (this.s[this.i] === ')') { this.i++; return items }
      for (;;) {
        items.push(this.value())
        this.ws()
        const d = this.s[this.i++]
        if (d === ')') break
        if (d !== ',') throw new Error(`expected "," or ")" but found "${d ?? 'end'}"`)
      }
      return items
    }
    if (c === '.') {
      const m = /^\.([A-Za-z_][A-Za-z0-9_]*)\./.exec(this.s.slice(this.i, this.i + 80))
      if (!m) throw new Error('bad enumeration')
      this.i += m[0].length
      return { en: m[1].toUpperCase() }
    }
    if (c === '$' || c === '*') { this.i++; return null }
    const m = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(this.s.slice(this.i, this.i + 60))
    if (m) {
      this.i += m[0].length
      const x = parseFloat(m[0])
      if (!Number.isFinite(x)) throw new Error(`bad number ${m[0]}`)
      return x
    }
    const name = this.ident()
    this.ws()
    if (this.s[this.i] === '(') return { type: name, args: this.value() as Val[] }
    throw new Error(`unexpected word ${name}`)
  }
  entity(): Part[] {
    this.ws()
    let parts: Part[]
    if (this.s[this.i] === '(') {
      this.i++
      parts = []
      for (;;) {
        this.ws()
        if (this.s[this.i] === ')') { this.i++; break }
        if (this.i >= this.s.length) throw new Error('unterminated complex entity')
        const name = this.ident()
        this.ws()
        if (this.s[this.i] !== '(') throw new Error(`${name} has no argument list`)
        parts.push({ name, args: this.value() as Val[] })
      }
      if (!parts.length) throw new Error('empty complex entity')
    } else {
      const name = this.ident()
      this.ws()
      if (this.s[this.i] !== '(') throw new Error(`${name} has no argument list`)
      parts = [{ name, args: this.value() as Val[] }]
    }
    this.ws()
    if (this.i < this.s.length) throw new Error(`unexpected text after the entity: "${this.s.slice(this.i, this.i + 20)}"`)
    return parts
  }
}

/** Split on ';' outside strings and comments. Comments are removed. */
export function splitStatements(data: string): string[] {
  const out: string[] = []
  let start = 0
  let buf = ''
  const n = data.length
  let i = 0
  while (i < n) {
    const ch = data.charCodeAt(i)
    if (ch === 39 /* ' */) {
      const j = data.indexOf("'", i + 1)
      if (j < 0) { i = n; break }
      i = j + 1
      continue
    }
    if (ch === 47 /* / */ && data.charCodeAt(i + 1) === 42 /* * */) {
      const j = data.indexOf('*/', i + 2)
      buf += data.slice(start, i)
      i = j < 0 ? n : j + 2
      start = i
      continue
    }
    if (ch === 59 /* ; */) {
      out.push((buf + data.slice(start, i)).trim())
      buf = ''
      i++
      start = i
      continue
    }
    i++
  }
  const rest = (buf + data.slice(start)).trim()
  if (rest) out.push(rest)
  return out
}

export interface P21 {
  ents: Map<number, Part[]>
  errors: string[]
  /** True if the file ends before the DATA section is closed. */
  truncated: boolean
}

/** Throws only when the text is not a STEP physical file at all. */
export function readP21(text: string): P21 {
  const head = text.slice(0, 4096).replace(/\/\*[\s\S]*?\*\//g, '')
  const hasMagic = /ISO-10303-21\s*;/.test(head)
  const di = text.search(/(^|[\s;])DATA\s*(\([^;]*\))?\s*;/)
  if (!hasMagic || di < 0) throw new Error('Not a STEP file (expected "ISO-10303-21;" and a DATA section).')
  const dataStart = text.indexOf(';', di) + 1
  const errors: string[] = []
  let end = text.indexOf('ENDSEC', dataStart)
  // ENDSEC could appear inside a string; find the first ENDSEC that starts a statement.
  const re = /(^|;)\s*ENDSEC\s*;/g
  re.lastIndex = dataStart - 1
  const m = re.exec(text)
  end = m ? m.index + m[1].length : -1
  const truncated = end < 0
  if (truncated) errors.push('The STEP file is truncated: its DATA section has no ENDSEC.')
  const body = text.slice(dataStart, truncated ? text.length : end)

  const ents = new Map<number, Part[]>()
  const dupes: number[] = []
  const unreadable: string[] = []
  for (const st of splitStatements(body)) {
    if (!st) continue
    const mm = /^#(\d+)\s*=\s*/.exec(st)
    if (!mm) {
      unreadable.push(`"${st.slice(0, 40)}" (not an entity instance)`)
      continue
    }
    const id = +mm[1]
    if (ents.has(id)) { dupes.push(id); continue }
    try {
      ents.set(id, new Reader(st.slice(mm[0].length)).entity())
    } catch (e) {
      unreadable.push(`#${id}: ${(e as Error).message}`)
    }
  }
  if (dupes.length)
    errors.push(`Entity ${dupes.slice(0, 5).map((d) => '#' + d).join(', ')}${dupes.length > 5 ? ` and ${dupes.length - 5} more` : ''} ${dupes.length > 1 ? 'are' : 'is'} defined more than once; the file is ambiguous.`)
  for (const u of unreadable.slice(0, 5)) errors.push(`Unreadable STEP entity ${u}.`)
  if (unreadable.length > 5) errors.push(`${unreadable.length - 5} more unreadable STEP entities.`)
  return { ents, errors, truncated }
}
