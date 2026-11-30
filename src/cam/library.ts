import data from '../data/library.json'

export interface Material { id: string; name: string; stepdownPct: number; stepoverPct: number }
export interface Tool {
  id: string; name: string; diameter: number; flutes: number; type: string; toolNumber: number
  feed: Record<string, number>
}
export interface CutParams {
  rpm: number
  /** inches / minute */
  feedXY: number
  feedPlunge: number
  /** percent of tool diameter */
  stepdownPct: number
  stepoverPct: number
}

/** Limits shared by the generator, the post and the UI (docs/REBUILD.md W2). */
export const LIMITS = {
  feedMin: 0.5, feedMax: 600, // in/min
  rpmMin: 5000, rpmMax: 24000,
  toolMinDia: 0.01, toolMaxDia: 1,
} as const

/**
 * A number for a message: never "NaN", "undefined" or "Infinity" (S-5). Non-numbers are described in words.
 */
export function fmtNum(n: unknown, digits = 4): string {
  if (typeof n !== 'number') return n === undefined || n === null ? 'missing' : 'not a number'
  if (Number.isNaN(n)) return 'not a number'
  if (!Number.isFinite(n)) return 'infinite'
  return String(+n.toFixed(digits))
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n)

/** Cutting parameters: feeds 0.5-600 in/min, spindle 5000-24000 rpm, stepdown/stepover in (0, 100] %. */
export function validateCutParams(p: CutParams): string[] {
  const e: string[] = []
  const feed = (n: unknown, what: string) => {
    if (!finite(n) || n < LIMITS.feedMin || n > LIMITS.feedMax)
      e.push(`${what} is ${fmtNum(n)} in/min; it must be between ${LIMITS.feedMin} and ${LIMITS.feedMax} in/min.`)
  }
  if (!p || typeof p !== 'object') return ['Cutting parameters are missing.']
  feed(p.feedXY, 'Feed XY')
  feed(p.feedPlunge, 'Plunge feed')
  if (!finite(p.rpm) || p.rpm < LIMITS.rpmMin || p.rpm > LIMITS.rpmMax)
    e.push(`Spindle speed is ${fmtNum(p.rpm)} rpm; it must be between ${LIMITS.rpmMin} and ${LIMITS.rpmMax} rpm.`)
  for (const [k, what] of [['stepdownPct', 'Stepdown'], ['stepoverPct', 'Stepover']] as const) {
    const n = p[k]
    if (!finite(n) || n <= 0 || n > 100) e.push(`${what} is ${fmtNum(n)} % of the tool diameter; it must be more than 0 and at most 100 %.`)
  }
  return e
}

interface RawLibrary {
  defaults?: { rpm?: unknown; plungeFactor?: unknown }
  materials?: unknown
  tools?: unknown
}

/** The tool/material library (src/data/library.json): every tool and every material must give valid cut parameters. */
export function validateLibrary(lib: RawLibrary = data as RawLibrary): string[] {
  const e: string[] = []
  const d = lib?.defaults
  if (!d || !finite(d.rpm) || d.rpm < LIMITS.rpmMin || d.rpm > LIMITS.rpmMax)
    e.push(`Library: default spindle speed is ${fmtNum(d?.rpm)} rpm; it must be between ${LIMITS.rpmMin} and ${LIMITS.rpmMax}.`)
  if (!d || !finite(d.plungeFactor) || d.plungeFactor <= 0 || d.plungeFactor > 1)
    e.push(`Library: plunge factor is ${fmtNum(d?.plungeFactor)}; it must be more than 0 and at most 1.`)
  const mats = Array.isArray(lib?.materials) ? lib.materials as Partial<Material>[] : []
  const tls = Array.isArray(lib?.tools) ? lib.tools as Partial<Tool>[] : []
  if (!mats.length) e.push('Library: no materials.')
  if (!tls.length) e.push('Library: no tools.')
  const ids = new Set<string>()
  for (const m of mats) {
    const name = typeof m?.id === 'string' && m.id ? m.id : '(no id)'
    if (typeof m?.id !== 'string' || !m.id) e.push('Library: a material has no id.')
    else if (ids.has(`m:${m.id}`)) e.push(`Library: material ${m.id} is listed twice.`)
    ids.add(`m:${m?.id}`)
    for (const k of ['stepdownPct', 'stepoverPct'] as const) {
      const n = m?.[k]
      if (!finite(n) || n <= 0 || n > 100) e.push(`Library: material ${name} ${k} is ${fmtNum(n)}; it must be more than 0 and at most 100.`)
    }
  }
  const dias = new Set<string>()
  for (const t of tls) {
    const name = typeof t?.id === 'string' && t.id ? t.id : '(no id)'
    if (typeof t?.id !== 'string' || !t.id) e.push('Library: a tool has no id.')
    else if (ids.has(`t:${t.id}`)) e.push(`Library: tool ${t.id} is listed twice.`)
    ids.add(`t:${t?.id}`)
    if (typeof t?.name !== 'string' || !t.name) e.push(`Library: tool ${name} has no name.`)
    if (!finite(t?.diameter) || t.diameter < LIMITS.toolMinDia || t.diameter > LIMITS.toolMaxDia)
      e.push(`Library: tool ${name} diameter is ${fmtNum(t?.diameter)} in; it must be between ${LIMITS.toolMinDia} and ${LIMITS.toolMaxDia} in.`)
    else if (dias.has(t.diameter.toFixed(4))) e.push(`Library: two tools have the diameter ${fmtNum(t.diameter)} in (tool numbers follow diameter).`)
    else dias.add(t.diameter.toFixed(4))
    if (!finite(t?.flutes) || t.flutes < 1 || !Number.isInteger(t.flutes)) e.push(`Library: tool ${name} flutes is ${fmtNum(t?.flutes)}.`)
    for (const m of mats) {
      const f = (t?.feed as Record<string, unknown> | undefined)?.[m?.id as string]
      const pf = finite(d?.plungeFactor) ? d!.plungeFactor as number : NaN
      if (!finite(f) || f < LIMITS.feedMin || f > LIMITS.feedMax)
        e.push(`Library: tool ${name} feed for ${m?.id ?? '(no id)'} is ${fmtNum(f)} in/min; it must be between ${LIMITS.feedMin} and ${LIMITS.feedMax}.`)
      else if (finite(pf) && f * pf < LIMITS.feedMin)
        e.push(`Library: tool ${name} plunge feed for ${m?.id} would be ${fmtNum(f * pf)} in/min, below ${LIMITS.feedMin}.`)
    }
  }
  return e
}

export const materials = data.materials as Material[]
// Tool numbers follow diameter: smallest = 1, next = 2, ... (written to the ShopBot file as &Tool = n).
export const tools: Tool[] = [...data.tools]
  .sort((a, b) => a.diameter - b.diameter)
  .map((t, i) => ({ ...(t as Omit<Tool, 'toolNumber'>), toolNumber: i + 1 }))

/** Errors in the bundled library; checked once at load. Any error blocks every program. */
export const libraryErrors: readonly string[] = validateLibrary()

/** "1/4 in" for a library tool, otherwise "0.3 in". Plain ASCII. */
export function toolLabel(diameter: number): string {
  const t = tools.find((x) => Math.abs(x.diameter - diameter) < 1e-6)
  return t ? `${t.name.replace(/"/g, '')} in` : `${fmtNum(diameter)} in`
}

export function paramsFor(tool: Tool, material: Material): CutParams {
  const feedXY = tool.feed[material.id]
  return {
    rpm: data.defaults.rpm,
    feedXY,
    feedPlunge: feedXY * data.defaults.plungeFactor,
    stepdownPct: material.stepdownPct,
    stepoverPct: material.stepoverPct,
  }
}
