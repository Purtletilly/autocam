// Shared types of the independent verifier. Nothing here comes from the generator (src/cam, src/post):
// the verifier reads the POSTED text and the STEP model (parseStep output) only (SAFETY.md S12).

/** Rule codes follow docs/SAFETY.md. S13 = the STEP target itself cannot be trusted. */
export type Code = 'S1' | 'S2' | 'S3' | 'S4' | 'S5' | 'S6' | 'S7' | 'S8' | 'S9' | 'S10' | 'S13'

export interface Issue {
  code: Code
  severity: 'error' | 'warning'
  message: string
  /** 1-based line of the posted file, when the issue belongs to one line. */
  line?: number
  /** Machine coordinates of a representative point, when known. */
  x?: number
  y?: number
}

export class Issues {
  readonly list: Issue[] = []
  private counts = new Map<string, number>()
  private keys = new Map<Issue, { key: string; limit: number }>()
  /** At most `limit` issues with the same key are kept; finalize() notes how many more there were. */
  add(i: Issue, key = `${i.code}|${i.severity}|${i.message}`, limit = 1): void {
    const n = (this.counts.get(key) ?? 0) + 1
    this.counts.set(key, n)
    if (n <= limit) { this.list.push(i); this.keys.set(i, { key, limit }) }
  }
  /** Append "(N more like this)" to the last kept issue of every key that overflowed. */
  finalize() {
    const lastOf = new Map<string, Issue>()
    for (const i of this.list) { const k = this.keys.get(i); if (k) lastOf.set(k.key, i) }
    for (const [key, i] of lastOf) {
      const extra = (this.counts.get(key) ?? 0) - this.keys.get(i)!.limit
      if (extra > 0) i.message += ` (${extra} more like this)`
      this.counts.set(key, this.keys.get(i)!.limit)
    }
  }
  error(code: Code, message: string, extra: Partial<Issue> = {}, key?: string, limit?: number) {
    this.add({ code, severity: 'error', message, ...extra }, key ?? `${code}|E|${message}`, limit)
  }
  warn(code: Code, message: string, extra: Partial<Issue> = {}, key?: string, limit?: number) {
    this.add({ code, severity: 'warning', message, ...extra }, key ?? `${code}|W|${message}`, limit)
  }
  get errors() { return this.list.filter((i) => i.severity === 'error') }
  get warnings() { return this.list.filter((i) => i.severity === 'warning') }
}

export const fmt = (n: number, d = 4) => (Math.abs(n) < 0.5 * 10 ** -d ? 0 : n).toFixed(d)
