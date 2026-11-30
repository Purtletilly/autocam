import './style.css'
import { Corner, Detection, detectFeatures, Feature, placeDetection } from './cam/features'
import { CutParams, materials, paramsFor, tools } from './cam/library'
import { defaultSettings, generate, Program, Settings } from './cam/toolpath'
import { buildTimeline, stateAt, Timeline } from './cam/timeline'
import { postOpenSBP } from './post/opensbp'
import { parseStep, StepModel } from './step/parser'
import { verifyPostedAsync, VerifyOptions, VerifyResult } from './verify'
import lplateStep from '../public/samples/l-plate.step?raw'
import counterboreStep from '../public/samples/counterbore-plate.step?raw'
import nestedStep from '../public/samples/nested-sheet.step?raw'
import { featureColor, Viewer } from './view/canvas'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

const state = {
  fileName: '',
  raw: null as Detection | null,
  /** parseStep output: the only thing the verifier shares with the generator. */
  model: null as StepModel | null,
  det: null as Detection | null,
  corner: 'bl' as Corner,
  turns: 0, // quarter turns counter-clockwise
  extents: { minx: 0, miny: 0, maxx: 0, maxy: 0 },
  toolId: tools[0].id,
  materialId: materials[0].id,
  params: paramsFor(tools[0], materials[0]) as CutParams,
  settings: { ...defaultSettings } as Settings,
  enabled: new Set<string>(),
  hover: new Set<string>(),
  prog: null as Program | null,
  code: '',
  /**
   * Owner override ("I accept the risk"): valid only for exactly this posted program (`code`); any change resets
   * it. `accepted` lists every error that was blocking when it was typed; the saved file lists them all.
   */
  override: null as { code: string; accepted: string[] } | null,
}

const OVERRIDE_PHRASE = 'I accept the risk'

// ---- playback ----
const pb = { tl: null as Timeline | null, t: 0, playing: false, last: 0, raf: 0 }
const SLIDER_MAX = 5000
const pbActive = () => !!pb.tl && pb.tl.total > 0 && (pb.t > 0 || pb.playing)

const viewer = new Viewer($<HTMLCanvasElement>('cv'))
// Colours come from CSS tokens, so repaint when the theme changes.
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => viewer.draw())
new MutationObserver(() => viewer.draw()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
const tool = () => tools.find((t) => t.id === state.toolId)!
const material = () => materials.find((m) => m.id === state.materialId)!

// ---- setup static controls ----
const toolSel = $<HTMLSelectElement>('tool')
const matSel = $<HTMLSelectElement>('material')
matSel.innerHTML = materials.map((m) => `<option value="${m.id}">${m.name}</option>`).join('')

const numInputs = ['rpm', 'feedXY', 'feedPlunge', 'stepdownPct', 'stepoverPct'] as const
const setInputs = ['overcut', 'clearHeight', 'approachHeight', 'screwMaxDia', 'workX', 'workY'] as const

function syncInputs() {
  for (const k of numInputs) $<HTMLInputElement>(k).value = String(+state.params[k].toFixed(4))
  for (const k of setInputs) $<HTMLInputElement>(k).value = (k === 'workX' || k === 'workY') && !state.settings[k] ? '' : String(state.settings[k])
  $<HTMLSelectElement>('direction').value = state.settings.direction
  toolSel.value = state.toolId
  matSel.value = state.materialId
}

function resetParams() { state.params = paramsFor(tool(), material()); syncInputs() }

toolSel.onchange = () => { state.toolId = toolSel.value; resetParams(); recompute() }
matSel.onchange = () => { state.materialId = matSel.value; resetParams(); recompute() }
$('resetParams').onclick = () => { resetParams(); recompute() }
// Every typed value goes to the generator, which validates it: an out-of-range or empty field is shown as an
// error and blocks the file (it is never silently ignored or clamped).
for (const k of numInputs) {
  $<HTMLInputElement>(k).oninput = (e) => {
    state.params[k] = parseFloat((e.target as HTMLInputElement).value)
    recompute(k)
  }
}
for (const k of setInputs) {
  $<HTMLInputElement>(k).oninput = (e) => {
    const raw = (e.target as HTMLInputElement).value.trim()
    state.settings[k] = raw === '' && (k === 'workX' || k === 'workY') ? 0 : parseFloat(raw) // empty work area = no check
    recompute()
  }
}
$<HTMLSelectElement>('direction').onchange = (e) => { state.settings.direction = (e.target as HTMLSelectElement).value as Settings['direction']; recompute() }
$('showPath').onchange = () => recompute()
$('showTool').onchange = () => recompute()

// ---- datum + orientation ----
function applyPlacement() {
  if (!state.raw) return
  const placed = placeDetection(state.raw, state.turns, state.corner)
  state.det = placed.det
  state.extents = placed.extents
}
for (const btn of document.querySelectorAll<HTMLButtonElement>('#datum .corner')) {
  btn.onclick = () => { state.corner = btn.dataset.c as Corner; applyPlacement(); recompute(undefined, true) }
}
$('rotCCW').onclick = () => { state.turns = (state.turns + 1) % 4; applyPlacement(); recompute(undefined, true) }
$('rotCW').onclick = () => { state.turns = (state.turns + 3) % 4; applyPlacement(); recompute(undefined, true) }

// ---- loading ----
async function loadText(name: string, text: string) {
  try {
    const model = parseStep(text)
    const raw = detectFeatures(model)
    state.fileName = name
    state.model = model
    state.raw = raw
    state.enabled = new Set(raw.features.filter((f) => f.enabled).map((f) => f.id))
    applyPlacement()
    recompute(undefined, true)
  } catch (err) {
    state.det = null
    state.prog = null
    state.code = ''
    resetOverride()
    startCheck()
    $('warnings').innerHTML = `<li class="err">Could not read ${esc(name)}: ${esc((err as Error).message)}</li>`
  }
}
$<HTMLInputElement>('file').onchange = async (e) => {
  const f = (e.target as HTMLInputElement).files?.[0]
  if (f) loadText(f.name, await f.text())
}
// Samples are bundled into the page, so it works from a single file with no network.
$('sample').onclick = () => loadText('l-plate.step', lplateStep)
$('sample2').onclick = () => loadText('counterbore-plate.step', counterboreStep)
$('sample3').onclick = () => loadText('nested-sheet.step', nestedStep)
const wrap = $('canvasWrap')
wrap.addEventListener('dragover', (e) => { e.preventDefault(); wrap.classList.add('over') })
wrap.addEventListener('dragleave', () => wrap.classList.remove('over'))
wrap.addEventListener('drop', async (e) => {
  e.preventDefault(); wrap.classList.remove('over')
  const f = e.dataTransfer?.files[0]
  if (f) loadText(f.name, await f.text())
})

// ---- compute + render ----
function runFor(toolId: string): Program | null {
  if (!state.det) return null
  const t = tools.find((x) => x.id === toolId)!
  // Tool comparison uses the chart values for the chosen material.
  return generate(state.det, t.diameter, paramsFor(t, material()), state.settings, state.enabled)
}

function recompute(edited?: string, refit = false) {
  const det = state.det
  // Keep plunge tied to feed (25 %) until the user edits plunge directly.
  if (edited === 'feedXY' && Number.isFinite(state.params.feedXY)) { state.params.feedPlunge = state.params.feedXY * 0.25; $<HTMLInputElement>('feedPlunge').value = String(+state.params.feedPlunge.toFixed(4)) }
  state.prog = det ? generate(det, tool().diameter, state.params, state.settings, state.enabled) : null
  pb.playing = false
  cancelAnimationFrame(pb.raf)
  pb.tl = state.prog?.ops.length ? buildTimeline(state.prog) : null
  pb.t = 0
  state.code = state.prog ? postOpenSBP(state.prog, postMeta()) : ''
  resetOverride() // any change (even back to the same program) needs a new override
  startCheck()
  render(refit)
}

function postMeta() {
  return { part: state.fileName.replace(/\.(step|stp)$/i, ''), tool: tool().name, material: material().name, toolNumber: tool().toolNumber }
}

// ---- blocking errors and the owner override ----
/** Importer and generator errors: they block Save/Copy on their own (the verifier's errors block too). */
function ownErrors(): string[] {
  return [...(state.det?.errors ?? []), ...(state.prog?.errors ?? [])]
}
/** Every error blocking the current program, as listed in an overridden file. */
function blockingErrors(): string[] {
  const v = gate.code === state.code ? (gate.result?.errors ?? []).map((e) => `Safety check ${e.code}: ${e.message}`) : []
  return [...new Set([...ownErrors(), ...v])]
}
/** The check has finished (passed or failed, not crashed) for exactly the current text. */
const checkDone = () => !!state.code && gate.code === state.code && (gate.status === 'ok' || gate.status === 'failed')
/** An override can be typed: there is motion to save, the check finished, and something blocks it. */
const overrideOffered = () => !!state.prog?.ops.length && checkDone() && blockingErrors().length > 0
const overrideActive = () => !!state.override && state.override.code === state.code && checkDone()

function resetOverride() {
  state.override = null
  const inp = document.getElementById('overrideInput') as HTMLInputElement | null
  if (inp) inp.value = ''
}

/** The text Save/Copy hand out: the checked file, or with an active override the same motion plus the accepted errors. */
function exportText(): string | null {
  if (!canExport() || !state.prog) return null
  if (!overrideActive()) return state.code
  const text = postOpenSBP(state.prog, postMeta(), state.override!.accepted)
  const moves = (t: string) => t.split('\n').filter((l) => !l.startsWith("'")).join('\n')
  return moves(text) === moves(state.code) ? text : null // the override may only add comment lines
}

// ---- safety check (independent verifier) ----
// Save and Copy stay disabled until the verifier has checked exactly the text that would be exported and found
// no errors. Any change starts a new check (300 ms after the last change); a crash of the check blocks export.
const gate = {
  status: 'idle' as 'idle' | 'checking' | 'ok' | 'failed' | 'crashed',
  code: '',
  result: null as VerifyResult | null,
  crash: '',
  timer: 0,
  abort: null as AbortController | null,
}
const canExport = () => {
  if (!state.code || !state.prog?.ops.length || !checkDone()) return false
  if (gate.status === 'ok' && !ownErrors().length) return true
  return overrideActive()
}

function verifyOptions(): VerifyOptions {
  const disabled = (state.raw?.features ?? []).filter((f) => !state.enabled.has(f.id))
  return {
    turns: state.turns, corner: state.corner, toolDiameter: tool().diameter,
    thickness: state.prog?.thickness ?? 0, overcut: state.settings.overcut,
    climb: state.settings.direction === 'climb',
    feeds: { xy: state.params.feedXY, plunge: state.params.feedPlunge },
    clearHeight: state.settings.clearHeight, toolNumber: tool().toolNumber,
    workArea: state.settings.workX || state.settings.workY ? { x: state.settings.workX, y: state.settings.workY } : undefined,
    excluded: {
      loops: disabled.filter((f) => f.kind !== 'profile').map((f) => f.loop),
      outlines: disabled.filter((f) => f.kind === 'profile').map((f) => f.part),
    },
  }
}

function startCheck() {
  clearTimeout(gate.timer)
  gate.abort?.abort()
  gate.abort = null
  gate.result = null
  gate.crash = ''
  gate.code = state.code
  if (!state.code || !state.model || !state.prog?.ops.length) { gate.status = 'idle'; renderCheck(); return }
  gate.status = 'checking'
  renderCheck()
  const code = state.code, model = state.model, opts = verifyOptions()
  gate.timer = window.setTimeout(async () => {
    const ac = new AbortController()
    gate.abort = ac
    try {
      const r = await verifyPostedAsync(code, model, opts, ac.signal)
      if (ac.signal.aborted || gate.code !== code) return
      gate.result = r
      gate.status = r.ok ? 'ok' : 'failed'
    } catch (e) {
      if (ac.signal.aborted || gate.code !== code) return
      gate.status = 'crashed'
      gate.crash = (e as Error)?.message ?? String(e)
    }
    renderCheck()
  }, 300)
}

const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

function renderCheck() {
  const box = $('check'), list = $('checkList')
  box.className = `check ${gate.status}`
  const r = gate.result
  const n = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`
  box.textContent =
    gate.status === 'idle' ? 'Nothing to check yet.'
      : gate.status === 'checking' ? 'Checking...'
        : gate.status === 'crashed' ? `The safety check crashed, so export is blocked: ${gate.crash}`
          : gate.status === 'ok' ? `Passed: the posted file was re-read and simulated (${r!.stats.cell} in grid, ${(r!.stats.ms / 1000).toFixed(1)} s)${r!.warnings.length ? `, ${n(r!.warnings.length, 'note')}` : ''}.`
            : `Failed: ${n(r!.errors.length, 'error')}. ${overrideActive() ? 'Overridden by the owner for this exact program.' : 'Save and Copy are blocked.'}`
  const items = r ? [...r.errors.map((e) => ({ e, cls: 'err' })), ...r.warnings.map((e) => ({ e, cls: 'note' }))] : []
  list.innerHTML = items.map(({ e, cls }) => `<li class="${cls}"><b>${e.code}</b> ${esc(e.message)}</li>`).join('')
  renderOverride()
}

function renderOverride() {
  const box = $('override'), inp = $<HTMLInputElement>('overrideInput'), st = $('overrideStatus')
  const offered = overrideOffered()
  box.hidden = !offered && !state.override
  inp.disabled = !offered
  if (state.override && !overrideActive()) state.override = null
  const n = blockingErrors().length
  st.className = overrideActive() ? 'hint overridden' : 'hint'
  st.textContent = overrideActive()
    ? `Overridden: Save and Copy are unlocked for this exact program only. The file lists all ${n} accepted error${n === 1 ? '' : 's'} at the top. Cuts the generator refused stay out of the file.`
    : offered ? `${n} error${n === 1 ? '' : 's'} block${n === 1 ? 's' : ''} this file. Any change resets the override.` : ''
  const ok = canExport()
  ;($('export') as HTMLButtonElement).disabled = !ok
  ;($('copy') as HTMLButtonElement).disabled = !ok
  $('exportBlocked').textContent = ok ? '' : !state.prog ? '' : !state.prog.ops.length ? 'Nothing can be cut: see Errors and warnings.' : !checkDone() ? (gate.status === 'crashed' ? 'The safety check crashed: export is blocked.' : 'Waiting for the safety check.') : 'Blocked by the errors listed under Errors and warnings.'
}

$<HTMLInputElement>('overrideInput').oninput = (e) => {
  const typed = (e.target as HTMLInputElement).value.trim()
  state.override = typed === OVERRIDE_PHRASE && overrideOffered() ? { code: state.code, accepted: blockingErrors() } : null
  renderCheck()
}

function render(refit = false) {
  const det = state.det
  const prog = state.prog
  $('fileName').textContent = state.fileName || 'no file'

  // Tool menu with fit hints.
  toolSel.innerHTML = tools.map((t) => {
    const p = runFor(t.id)
    const blocked = p ? p.errors.length + (det?.errors?.length ?? 0) : 0
    const bad = p ? p.warnings.length : 0
    const hint = !p ? '' : blocked ? ' – blocked' : bad ? ` – ${bad} warning${bad > 1 ? 's' : ''}` : ' – fits'
    return `<option value="${t.id}">${t.name} ${t.flutes}-flute ${t.type}${hint}</option>`
  }).join('')
  toolSel.value = state.toolId

  const p = state.params
  const sd = (p.stepdownPct / 100) * tool().diameter
  $('paramHint').textContent = prog
    ? `Stepdown ${sd.toFixed(4)}" → ${prog.passes} pass${prog.passes > 1 ? 'es' : ''} to ${(det!.parts[0]?.thickness ?? 0).toFixed(3)}" + ${state.settings.overcut}" overcut. Stepover ${((p.stepoverPct / 100) * tool().diameter).toFixed(4)}" is used for pockets.`
    : 'Chart values for this tool and material. Edit any field to override.'
  $('toolHint').textContent = `Ø${tool().diameter}" · ${tool().flutes}-flute ${tool().type}`

  // Part + features
  const part = det?.parts[0]
  const cornerName: Record<Corner, string> = { bl: 'bottom-left', br: 'bottom-right', tl: 'top-left', tr: 'top-right' }
  const ex = state.extents
  $('partInfo').innerHTML = det && part
    ? `${det.parts.length > 1 ? `${det.parts.length} parts on the sheet<br>` : ''}Bounding box ${(ex.maxx - ex.minx).toFixed(3)} × ${(ex.maxy - ex.miny).toFixed(3)} in<br>Thickness ${part.thickness.toFixed(4)} in (stock = part)<br><small>File units: ${det.unitName}<br>X0 Y0 = ${cornerName[state.corner]} of bounding box<br>X ${ex.minx.toFixed(3)} to ${ex.maxx.toFixed(3)}, Y ${ex.miny.toFixed(3)} to ${ex.maxy.toFixed(3)}</small>`
    : 'Open or drop a STEP file.'
  for (const btn of document.querySelectorAll<HTMLButtonElement>('#datum .corner')) btn.setAttribute('aria-checked', String(btn.dataset.c === state.corner))
  $('rotLabel').textContent = `Rotation ${state.turns * 90}° CCW`

  const ul = $('features')
  ul.innerHTML = ''
  // Group identical features (a nested sheet has dozens of the same pocket).
  const groups = new Map<string, Feature[]>()
  for (const f of det?.features ?? []) {
    const key = `${f.kind}|${f.label}|${f.note ?? ''}`
    groups.set(key, [...(groups.get(key) ?? []), f])
  }
  for (const fs of groups.values()) {
    const f0 = fs[0]
    const li = document.createElement('li')
    const onCount = fs.filter((f) => state.enabled.has(f.id)).length
    li.className = onCount ? '' : 'off'
    const detail = fs.length === 1 && f0.kind === 'hole' && f0.center ? `<small>at ${f0.center.x.toFixed(3)}, ${f0.center.y.toFixed(3)}</small>` : ''
    li.innerHTML = `<input type="checkbox" ${onCount === fs.length ? 'checked' : ''} ${f0.supported ? '' : 'disabled'} aria-label="Cut ${f0.label}"/>
      <span class="dot" style="background:${featureColor(f0)}"></span>
      <span>${f0.label}${fs.length > 1 ? ` <b>× ${fs.length}</b>` : ''}${detail}${f0.note ? `<small>${f0.note}</small>` : ''}</span>`
    const cb = li.querySelector('input')!
    cb.indeterminate = onCount > 0 && onCount < fs.length
    cb.onchange = (e) => {
      for (const f of fs) { if ((e.target as HTMLInputElement).checked) state.enabled.add(f.id); else state.enabled.delete(f.id) }
      recompute()
    }
    li.onmouseenter = () => { state.hover = new Set(fs.map((f) => f.id)); viewer.set(det, prog, viewOpts()) }
    li.onmouseleave = () => { state.hover = new Set(); viewer.set(det, prog, viewOpts()) }
    ul.appendChild(li)
  }

  const errs = ownErrors()
  const warns = [...(det?.warnings ?? []), ...(prog?.warnings ?? [])]
  $('warnings').innerHTML = errs.length || warns.length
    ? [...errs.map((w) => `<li class="err">${esc(w)}</li>`), ...warns.map((w) => `<li>${esc(w)}</li>`)].join('')
    : '<li class="ok">None</li>'
  $('errCount').textContent = errs.length ? `${errs.length} error${errs.length === 1 ? '' : 's'}` : ''

  $('stats').textContent = prog
    ? `${prog.ops.length} operation${prog.ops.length === 1 ? '' : 's'} · ${prog.passes} pass${prog.passes > 1 ? 'es' : ''} · est. ${prog.minutes < 1 ? Math.round(prog.minutes * 60) + ' s' : prog.minutes.toFixed(1) + ' min'} cutting`
    : ''
  $('code').textContent = state.code
  renderOverride()
  $('exportHint').textContent = 'Follows your ShopBot post (OpenSBP, SB3 v3.6+). Air-cut once before cutting material.'
  pbUI()
  viewer.set(det, prog, viewOpts(), refit)
}

function viewOpts() {
  return {
    showPath: $<HTMLInputElement>('showPath').checked,
    showTool: $<HTMLInputElement>('showTool').checked,
    hover: state.hover,
    enabled: state.enabled,
    playback: pbActive() ? { tl: pb.tl!, t: pb.t } : null,
  }
}

const fmtTime = (sec: number) => {
  const s = Math.round(sec)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`
}
const pbSpeed = () => {
  const v = $<HTMLSelectElement>('pbSpeed').value
  return v === 'auto' ? Math.max(1, (pb.tl?.total ?? 0) / 20) : Number(v)
}

function pbUI() {
  const tl = pb.tl
  const has = !!tl && tl.total > 0
  for (const id of ['pbReset', 'pbPlay', 'pbNext', 'pbSlider']) ($(id) as HTMLButtonElement).disabled = !has
  ;($('pbSlider') as HTMLInputElement).value = has ? String(Math.round((pb.t / tl!.total) * SLIDER_MAX)) : '0'
  const play = $('pbPlay')
  play.textContent = pb.playing ? '⏸' : '▶'
  play.setAttribute('aria-label', pb.playing ? 'Pause' : 'Play')
  if (!has) { $('pbReadout').textContent = ''; return }
  if (!pbActive()) { $('pbReadout').textContent = `Playback ready · ${state.prog!.ops.length} operations · ${fmtTime(tl!.total)} total`; return }
  const st = stateAt(tl!, pb.t)
  const where = st.kind === 'rapid' ? 'travelling' : st.kind === 'plunge' ? 'plunging' : 'cutting'
  $('pbReadout').textContent = `Op ${st.op + 1}/${tl!.opName.length}: ${tl!.opName[st.op]} · ${where} · Z ${st.z.toFixed(3)}" · ${fmtTime(pb.t)} / ${fmtTime(tl!.total)}`
}

function pbFrame() {
  pbUI()
  viewer.set(state.det, state.prog, viewOpts())
}

function pbTick(now: number) {
  if (!pb.playing || !pb.tl) return
  pb.t = Math.min(pb.tl.total, pb.t + ((now - pb.last) / 1000) * pbSpeed())
  pb.last = now
  if (pb.t >= pb.tl.total) pb.playing = false
  pbFrame()
  if (pb.playing) pb.raf = requestAnimationFrame(pbTick)
}

$('pbPlay').onclick = () => {
  if (!pb.tl || !pb.tl.total) return
  if (pb.playing) { pb.playing = false; pbFrame(); return }
  if (pb.t >= pb.tl.total) pb.t = 0
  pb.playing = true
  pb.last = performance.now()
  pb.raf = requestAnimationFrame(pbTick)
  pbFrame()
}
$('pbReset').onclick = () => { pb.playing = false; cancelAnimationFrame(pb.raf); pb.t = 0; pbFrame() }
$('pbNext').onclick = () => {
  if (!pb.tl) return
  pb.t = pb.tl.opStart.find((s) => s > pb.t + 1e-6) ?? pb.tl.total
  pbFrame()
}
$<HTMLInputElement>('pbSlider').oninput = (e) => {
  if (!pb.tl) return
  pb.playing = false
  pb.t = (Number((e.target as HTMLInputElement).value) / SLIDER_MAX) * pb.tl.total
  pbFrame()
}

const say = (m: string) => { $('exportStatus').textContent = m }
const fileName = () => {
  const base = (state.fileName.replace(/\.(step|stp)$/i, '') || 'part').replace(/[^\w.-]+/g, '_')
  return `${base}_${tool().diameter}in_${material().id}.sbp`
}

interface SaveError { code?: string }
interface Downloads { save(r: { filename: string; data: string }): Promise<unknown> }

async function saveFile(name: string, text: string) {
  let dl: Downloads | null = null
  try {
    dl = (await (window as unknown as { claude?: { use(n: string): Promise<unknown> } }).claude?.use('downloads')) as Downloads | null ?? null
  } catch { dl = null }
  if (dl) {
    try { await dl.save({ filename: name, data: text }); say(`Saved ${name}`); return } catch (e) {
      let err = e as SaveError
      if (err?.code === 'rejected_extension') {
        // The viewer only saves some extensions; hand over a .txt the shop can rename.
        try { await dl.save({ filename: `${name}.txt`, data: text }); say(`Saved ${name}.txt. Rename it to ${name} before opening it in ShopBot.`); return } catch (e2) { err = e2 as SaveError }
      }
      say(err?.code === 'declined' ? 'Save cancelled.' : `Could not save the file (${err?.code ?? 'error'}). Use Copy code instead.`)
      return
    }
  }
  // Outside the viewer: an ordinary browser download.
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
  const a = document.createElement('a')
  a.href = url; a.download = name; a.click()
  URL.revokeObjectURL(url)
  say(`Downloaded ${name}`)
}

$('export').onclick = () => { const t = exportText(); if (t) void saveFile(fileName(), t) }
$('copy').onclick = async () => {
  const t = exportText()
  if (!t) return
  try { await navigator.clipboard.writeText(t); say('Code copied. Paste it into a text file and save it as .sbp.') } catch {
    // Clipboard refused: show the code selected so the viewer can copy it by hand.
    ;($('codeWrap') as HTMLDetailsElement).open = true
    const r = document.createRange(); r.selectNodeContents($('code'))
    const sel = window.getSelection(); sel?.removeAllRanges(); sel?.addRange(r)
    say('Copy blocked here. The code is selected below; press Ctrl+C.')
  }
}

syncInputs()
render()
void $('sample2').click()
