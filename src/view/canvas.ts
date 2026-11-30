import { Detection, Feature } from '../cam/features'
import { Program } from '../cam/toolpath'
import { Loop, v } from '../geom'
import { stateAt, Timeline } from '../cam/timeline'

export interface ViewOpts {
  showPath: boolean
  showTool: boolean
  hover: Set<string>
  enabled: Set<string>
  /** When set, the toolpath is drawn as progress up to time t, with the tool at its position. */
  playback: { tl: Timeline; t: number } | null
}

/** Top-down 2D view with pan (drag) and zoom (wheel). World units are inches, +Y up. */
export class Viewer {
  private scale = 1
  private ox = 0
  private oy = 0
  private fitted = false
  private det: Detection | null = null
  private prog: Program | null = null
  private opts: ViewOpts = { showPath: true, showTool: true, hover: new Set(), enabled: new Set(), playback: null }
  private ctx: CanvasRenderingContext2D
  private css = getComputedStyle(document.documentElement)

  constructor(private cv: HTMLCanvasElement) {
    this.ctx = cv.getContext('2d')!
    let drag: { x: number; y: number } | null = null
    cv.addEventListener('pointerdown', (e) => { drag = { x: e.clientX, y: e.clientY }; cv.setPointerCapture(e.pointerId); cv.classList.add('drag') })
    cv.addEventListener('pointermove', (e) => {
      if (!drag) return
      this.ox += e.clientX - drag.x; this.oy += e.clientY - drag.y
      drag = { x: e.clientX, y: e.clientY }
      this.draw()
    })
    const end = () => { drag = null; cv.classList.remove('drag') }
    cv.addEventListener('pointerup', end)
    cv.addEventListener('pointercancel', end)
    cv.addEventListener('wheel', (e) => {
      e.preventDefault()
      const r = cv.getBoundingClientRect()
      const mx = e.clientX - r.left, my = e.clientY - r.top
      const k = Math.exp(-e.deltaY * 0.0015)
      this.ox = mx - (mx - this.ox) * k
      this.oy = my - (my - this.oy) * k
      this.scale *= k
      this.draw()
    }, { passive: false })
    cv.addEventListener('dblclick', () => { this.fitted = false; this.draw() })
    new ResizeObserver(() => this.draw()).observe(cv)
  }

  set(det: Detection | null, prog: Program | null, opts: ViewOpts, refit = false) {
    if (det !== this.det || refit) this.fitted = false
    this.det = det; this.prog = prog; this.opts = opts
    this.draw()
  }

  private color(name: string) { return this.css.getPropertyValue(name).trim() || '#888' }

  private fit(w: number, h: number) {
    const parts = this.det?.parts ?? []
    if (!parts.length) { this.scale = 50; this.ox = w / 2; this.oy = h / 2; return }
    const minx = Math.min(...parts.map((p) => p.bbox.minx)), maxx = Math.max(...parts.map((p) => p.bbox.maxx))
    const miny = Math.min(...parts.map((p) => p.bbox.miny)), maxy = Math.max(...parts.map((p) => p.bbox.maxy))
    const pad = 60
    this.scale = Math.min((w - pad * 2) / Math.max(maxx - minx, 1e-3), (h - pad * 2) / Math.max(maxy - miny, 1e-3))
    this.ox = (w - (maxx - minx) * this.scale) / 2 - minx * this.scale
    this.oy = (h + (maxy - miny) * this.scale) / 2 + miny * this.scale
  }

  private sx(x: number) { return this.ox + x * this.scale }
  private sy(y: number) { return this.oy - y * this.scale }

  private tracePath(loop: Loop) {
    const c = this.ctx
    const first = loop[0]
    c.moveTo(this.sx(first.a.x), this.sy(first.a.y))
    for (const s of loop) {
      if (s.kind === 'line') c.lineTo(this.sx(s.b.x), this.sy(s.b.y))
      else this.traceArc(s.a, s.b, s.c, s.ccw)
    }
    c.closePath()
  }

  private traceArc(a: { x: number; y: number }, b: { x: number; y: number }, ctr: { x: number; y: number }, ccw: boolean) {
    const c = this.ctx
    const r = Math.hypot(a.x - ctr.x, a.y - ctr.y) * this.scale
    const a0 = -Math.atan2(a.y - ctr.y, a.x - ctr.x)
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1e-6) {
      c.arc(this.sx(ctr.x), this.sy(ctr.y), r, a0, a0 + Math.PI * 2 * (ccw ? -1 : 1), ccw)
    } else {
      c.arc(this.sx(ctr.x), this.sy(ctr.y), r, a0, -Math.atan2(b.y - ctr.y, b.x - ctr.x), ccw)
    }
  }

  draw() {
    const cv = this.cv
    const dpr = window.devicePixelRatio || 1
    const w = cv.clientWidth, h = cv.clientHeight
    if (!w || !h) return
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr)
    }
    if (!this.fitted) { this.fit(w, h); this.fitted = true }
    const c = this.ctx
    c.setTransform(dpr, 0, 0, dpr, 0, 0)
    c.clearRect(0, 0, w, h)
    this.drawGrid(w, h)
    const det = this.det
    if (!det) return

    const cHole = this.color('--hole'), cProf = this.color('--profile'), cAcc = this.color('--accent')
    const text = this.color('--text'), muted = this.color('--muted')

    // Material: outer profile minus holes/cutouts (even-odd).
    const feats = det.features
    c.save()
    c.beginPath()
    for (const f of feats) if (f.kind === 'profile' || f.kind === 'hole' || f.kind === 'cutout') this.tracePath(f.loop)
    c.fillStyle = text + '18'
    c.fill('evenodd')
    c.restore()

    // Pockets: shaded region minus islands.
    c.save()
    c.beginPath()
    for (const f of feats) if (f.kind === 'pocket') { this.tracePath(f.loop); for (const i of f.islands ?? []) this.tracePath(i) }
    c.fillStyle = cAcc + '30'
    c.fill('evenodd')
    c.restore()

    // Feature outlines.
    for (const f of feats) {
      if (f.kind === 'backside') continue
      const on = this.opts.enabled.has(f.id) && f.supported
      c.beginPath()
      this.tracePath(f.loop)
      if (f.kind === 'pocket') for (const i of f.islands ?? []) this.tracePath(i)
      c.lineWidth = this.opts.hover.has(f.id) ? 3.5 : 1.5
      c.setLineDash(on ? [] : [4, 4])
      c.strokeStyle = !on ? muted : f.kind === 'profile' ? cProf : f.kind === 'pocket' ? cAcc : cHole
      c.stroke()
    }
    c.setLineDash([])

    // Datum marker at X0 Y0.
    c.beginPath()
    c.arc(this.sx(0), this.sy(0), 6, 0, Math.PI * 2)
    c.fillStyle = cAcc
    c.fill()
    c.strokeStyle = this.color('--bg')
    c.lineWidth = 2
    c.stroke()

    if (this.opts.showPath && this.prog) this.drawProgram(this.prog, cHole, cProf, text)
    if (this.opts.playback) this.drawPlayback(this.opts.playback, cAcc, text)
  }

  private drawProgram(prog: Program, cHole: string, cProf: string, text: string) {
    const c = this.ctx
    const d = prog.toolDiameter * this.scale
    const dim = !!this.opts.playback // the whole path steps back while playback shows progress
    c.save()
    if (dim) c.globalAlpha = 0.22
    for (const op of prog.ops) {
      let pos = v(0, 0)
      c.beginPath()
      c.strokeStyle = op.kind === 'profile' ? cProf : op.kind === 'pocket' ? this.color('--accent') : cHole
      c.lineWidth = 1.5
      let started = false
      for (const cmd of op.cmds) {
        if (cmd.t === 'rapidXY') { pos = v(cmd.x, cmd.y); started = false; c.moveTo(this.sx(pos.x), this.sy(pos.y)) }
        else if (cmd.t === 'cut') {
          if (!started) { c.moveTo(this.sx(pos.x), this.sy(pos.y)); started = true }
          pos = v(cmd.x, cmd.y); c.lineTo(this.sx(pos.x), this.sy(pos.y))
        } else if (cmd.t === 'arc') {
          if (!started) { c.moveTo(this.sx(pos.x), this.sy(pos.y)); started = true }
          const ctr = v(pos.x + cmd.i, pos.y + cmd.j)
          const end = v(cmd.x, cmd.y)
          this.traceArc(pos, end, ctr, !cmd.cw)
          pos = end
        }
      }
      c.stroke()
      // Tool footprint at the entry point.
      if (this.opts.showTool) {
        const first = op.cmds[0]
        if (first.t === 'rapidXY') {
          c.beginPath()
          c.arc(this.sx(first.x), this.sy(first.y), d / 2, 0, Math.PI * 2)
          c.fillStyle = text + '22'
          c.fill()
          c.strokeStyle = text + '88'
          c.lineWidth = 1
          c.stroke()
        }
      }
    }
    c.restore()
  }

  /** Ground the tool has cut so far (at the tool's real width), plus the tool itself. */
  private drawPlayback(pb: { tl: Timeline; t: number }, cAcc: string, text: string) {
    const { tl, t } = pb
    const c = this.ctx
    const st = stateAt(tl, t)
    c.save()
    c.beginPath()
    let lx = NaN, ly = NaN
    for (let i = 0; i <= st.idx; i++) {
      const s = tl.segs[i]
      if (s.kind === 'rapid') continue
      const last = i === st.idx
      const ex = last ? st.x : s.x1, ey = last ? st.y : s.y1
      if (s.kind === 'plunge') { c.moveTo(this.sx(s.x0), this.sy(s.y0)); c.lineTo(this.sx(s.x0), this.sy(s.y0)); lx = NaN; continue }
      if (last && Math.hypot(ex - s.x0, ey - s.y0) < 1e-7) continue // nothing cut yet on this segment
      if (!(Math.abs(s.x0 - lx) < 1e-9 && Math.abs(s.y0 - ly) < 1e-9)) c.moveTo(this.sx(s.x0), this.sy(s.y0))
      if (s.arc) this.traceArc(v(s.x0, s.y0), v(ex, ey), v(s.arc.cx, s.arc.cy), s.arc.sweep > 0)
      else c.lineTo(this.sx(ex), this.sy(ey))
      lx = ex; ly = ey
    }
    c.lineCap = 'round'
    c.lineJoin = 'round'
    c.strokeStyle = cAcc
    c.globalAlpha = 0.3
    c.lineWidth = Math.max(1, tl.toolDiameter * this.scale)
    c.stroke()
    c.globalAlpha = 1
    c.lineWidth = 1.5
    c.stroke()

    // Rapids are shown as a dashed line while they happen.
    const cur = tl.segs[st.idx]
    if (cur && cur.kind === 'rapid') {
      c.beginPath()
      c.setLineDash([5, 5])
      c.strokeStyle = text + '99'
      c.lineWidth = 1
      c.moveTo(this.sx(cur.x0), this.sy(cur.y0))
      c.lineTo(this.sx(st.x), this.sy(st.y))
      c.stroke()
      c.setLineDash([])
    }

    // The tool: solid while cutting, hollow while it is raised or travelling.
    const r = (tl.toolDiameter / 2) * this.scale
    const cutting = st.kind !== 'rapid' && st.z < 0
    c.beginPath()
    c.arc(this.sx(st.x), this.sy(st.y), Math.max(r, 3), 0, Math.PI * 2)
    if (cutting) { c.fillStyle = cAcc + '66'; c.fill() }
    c.setLineDash(cutting ? [] : [4, 3])
    c.strokeStyle = text
    c.lineWidth = 1.5
    c.stroke()
    c.setLineDash([])
    c.beginPath()
    const k = Math.max(r, 3) + 4
    c.moveTo(this.sx(st.x) - k, this.sy(st.y)); c.lineTo(this.sx(st.x) + k, this.sy(st.y))
    c.moveTo(this.sx(st.x), this.sy(st.y) - k); c.lineTo(this.sx(st.x), this.sy(st.y) + k)
    c.stroke()
    c.restore()
  }

  private drawGrid(w: number, h: number) {
    const c = this.ctx
    // 1-inch grid, fading out when too dense.
    const step = this.scale >= 12 ? 1 : this.scale >= 3 ? 6 : 12
    const x0 = Math.floor(-this.ox / this.scale / step) * step
    const x1 = Math.ceil((w - this.ox) / this.scale / step) * step
    const y0 = Math.floor((this.oy - h) / this.scale / step) * step
    const y1 = Math.ceil(this.oy / this.scale / step) * step
    c.strokeStyle = this.color('--line')
    c.lineWidth = 1
    c.beginPath()
    for (let x = x0; x <= x1; x += step) { c.moveTo(this.sx(x) + .5, 0); c.lineTo(this.sx(x) + .5, h) }
    for (let y = y0; y <= y1; y += step) { c.moveTo(0, this.sy(y) + .5); c.lineTo(w, this.sy(y) + .5) }
    c.stroke()
    c.strokeStyle = this.color('--muted')
    c.beginPath()
    c.moveTo(this.sx(0), 0); c.lineTo(this.sx(0), h)
    c.moveTo(0, this.sy(0)); c.lineTo(w, this.sy(0))
    c.stroke()
  }
}

export function featureColor(f: Feature): string {
  return f.kind === 'profile' ? 'var(--profile)' : f.kind === 'pocket' ? 'var(--accent)' : f.kind === 'backside' ? 'var(--muted)' : 'var(--hole)'
}
