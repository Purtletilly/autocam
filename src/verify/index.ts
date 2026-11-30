// Independent verifier of posted ShopBot files (docs/SAFETY.md, docs/VERIFIER.md).
//
//   verifyPosted(text, stepModel, opts)       synchronous
//   verifyPostedAsync(text, stepModel, opts)  same result, works in ~25 ms slices so the page stays responsive
//
// The only inputs are the POSTED TEXT and parseStep's output (S12). The result is ok only when there is not a
// single error. A crash of the verifier is never ok (callers must treat a thrown error as "blocked").

import type { StepModel } from '../step/parser'
import { gridFor, GridSpec, StockSim } from './heightmap'
import { parseSbp, Program } from './sbpParse'
import { CheckContext, DirectionJudge, motionChecks, moveLength, stockChecks, TOL } from './safety'
import { buildTarget, Corner, Excluded, Placement, placementFor, stepParts, Target, TPart, transformLoop } from './target'
import { emptyBox, loopBox } from './vgeom'
import { Issue, Issues } from './types'

export type { Issue, Code } from './types'
export type { Corner, Excluded, Target } from './target'
export type { GridSpec, SimMove } from './heightmap'
export { simulate, StockSim, gridFor, RAPID_ID, UNCUT_ID } from './heightmap'
export { parseSbp } from './sbpParse'
export type { Program as SbpProgram, Move as SbpMove } from './sbpParse'
export { TOL } from './safety'
export { placementFor, stepParts, transformLoop, buildTarget } from './target'

export interface VerifyOptions {
  /** Quarter turns counter-clockwise applied to the STEP drawing (as chosen in the app). */
  turns: number
  /** Datum: which corner of the cut file's bounding box is X0 Y0. */
  corner: Corner
  toolDiameter: number
  /** Sheet thickness the user expects; must match the STEP. */
  thickness: number
  /** Allowed depth below the sheet bottom. */
  overcut: number
  /** true = climb milling chosen (material right of travel for a clockwise spindle). */
  climb: boolean
  /** Chosen feeds in in/min. Omitted: only checked to be > 0 and <= 600 in/min. */
  feeds?: { xy: number; plunge: number }
  /** Clearance height above Z0 for every XY rapid. Omitted: the height of the file's first JZ. */
  clearHeight?: number
  /** Machine work area in inches (0 or omitted = no check). */
  workArea?: { x: number; y: number }
  /** Features the user switched off. */
  excluded?: Excluded
  /** Expected &Tool number. */
  toolNumber?: number
  /** Grid cell override (inches). Default: 0.01, coarser on big sheets. */
  cell?: number
}

export interface VerifyResult {
  ok: boolean
  errors: Issue[]
  warnings: Issue[]
  stats: { cell: number; cols: number; rows: number; moves: number; lines: number; ms: number; cutLength: number; judged: number }
  /** For reuse (3D view, debugging). */
  program?: Program
  sim?: StockSim
  target?: Target
  grid?: GridSpec
}

const now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())

/** The verification as a sequence of steps; yields whenever it is a good moment to pause. */
function* run(text: string, model: StepModel, opts: VerifyOptions): Generator<void, VerifyResult> {
  const t0 = now()
  const issues = new Issues()
  const program = parseSbp(text, issues)
  const r = opts.toolDiameter / 2
  const firstJZ = program.moves.find((m) => m.cmd === 'JZ')
  const clearZ = opts.clearHeight ?? firstJZ?.z1 ?? 0.25
  if (opts.clearHeight === undefined && (!firstJZ || firstJZ.z1 < 0.05))
    issues.error('S4', 'The file does not start by raising the tool to a clearance height (JZ).')
  if (!(opts.toolDiameter > 0)) issues.error('S13', 'No tool diameter given to the verifier.')

  const parts = stepParts(model, issues)
  const thickness = parts.length ? parts[0].zTop - parts[0].zBot : opts.thickness
  if (Math.abs(thickness - opts.thickness) > 1e-4)
    issues.error('S5', `The STEP sheet is ${thickness.toFixed(4)} in thick, the settings say ${opts.thickness.toFixed(4)} in.`)
  const pw = program.vars.PWMaterial
  if (pw !== undefined && Math.abs(parseFloat(pw) - thickness) > 1e-4)
    issues.error('S5', `The file declares ${pw} in material (&PWMaterial); the STEP sheet is ${thickness.toFixed(4)} in.`)

  const ctx: CheckContext = {
    r, thickness, overcut: opts.overcut, clearZ, climb: opts.climb, corner: opts.corner,
    feeds: opts.feeds, workArea: opts.workArea, toolNumber: opts.toolNumber,
  }
  motionChecks(program, ctx, issues)
  yield

  const stats: VerifyResult['stats'] = { cell: 0, cols: 0, rows: 0, moves: program.moves.length, lines: program.cmds.length, ms: 0, cutLength: 0, judged: 0 }
  for (const m of program.moves) if (!m.rapid) stats.cutLength += moveLength(m)
  const finish = (extra: Partial<VerifyResult> = {}): VerifyResult => {
    issues.finalize()
    stats.ms = now() - t0
    const errors = issues.errors
    return { ok: errors.length === 0, errors, warnings: issues.warnings, stats, program, ...extra }
  }
  if (!parts.length || !(r > 0)) return finish()

  const pl = placementFor(parts, opts.turns, opts.corner)
  // grid: the parts plus room for the kerf
  const grid = gridFor(outlineBox(parts, pl), 2 * r + 0.1, opts.cell)
  stats.cell = grid.cell; stats.cols = grid.cols; stats.rows = grid.rows
  const target = buildTarget(parts, pl, grid, r, issues, opts.excluded)
  yield

  const sim = new StockSim(grid, r)
  // the same motion with the tool grown by half the sliver width: what it removes extra is a sliver
  const grown = new StockSim(grid, r + TOL.sliver / 2, 0, false)
  const judge = new DirectionJudge(program, sim, target, ctx, issues)
  let tSlice = now()
  for (let k = 0; k < program.moves.length; k++) {
    const m = program.moves[k]
    sim.apply(m, k)
    grown.apply(m, k)
    if (m.rapid && sim.deepest > 0.0005) {
      issues.error('S4', `Line ${m.line}: rapid move into the stock (removes ${sim.deepest.toFixed(3)} in of material${program.sections[m.section]?.name ? `, ${program.sections[m.section].name}` : ''}).`, { line: m.line, x: m.x1, y: m.y1 }, 'S4|crash', 3)
    }
    if (!m.rapid && !m.spindleOn && sim.deepest > 0.0005) {
      issues.error('S9', `Line ${m.line}: cuts material while the spindle is stopped.`, { line: m.line }, 'S9|cutoff', 1)
    }
    judge.step(m)
    if ((k & 255) === 0 && now() - tSlice > 5) { yield; tSlice = now() }
  }
  judge.flush()
  stats.judged = judge.judged
  yield
  stockChecks(program, sim, grown, target, ctx, issues)
  return finish({ sim, target, grid })
}

/** Exact box of all part outlines in machine coordinates. */
function outlineBox(parts: TPart[], pl: Placement) {
  const b = emptyBox()
  for (const p of parts) for (const o of p.outlines) loopBox(transformLoop(o, pl.turns, pl.dx, pl.dy), b)
  return b
}

/** Verify a posted file against the STEP model it was made from. Synchronous. */
export function verifyPosted(text: string, model: StepModel, opts: VerifyOptions): VerifyResult {
  const it = run(text, model, opts)
  for (;;) {
    const s = it.next()
    if (s.done) return s.value
  }
}

/**
 * Same as verifyPosted, in slices of about `sliceMs` so the page stays responsive. Pass an AbortSignal to stop
 * a check that is no longer wanted (the promise then rejects with an AbortError).
 */
export async function verifyPostedAsync(text: string, model: StepModel, opts: VerifyOptions, signal?: AbortSignal, sliceMs = 25): Promise<VerifyResult> {
  const it = run(text, model, opts)
  for (;;) {
    const t = now()
    for (;;) {
      if (signal?.aborted) throw new DOMException('Verification cancelled', 'AbortError')
      const s = it.next()
      if (s.done) return s.value
      if (now() - t > sliceMs) break
    }
    await new Promise<void>((res) => setTimeout(res, 0))
  }
}
