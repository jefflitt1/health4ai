// One Night in full (#night/<date>): a header that steps to the Nights either side, its numbers, and a
// timeline of sleep stages, the CPAP mask-on span, events and leak, heart rate and blood oxygen on
// one time axis (a line follows the pointer and says what was happening then; drag across to zoom in,
// double-click or Reset zoom to zoom out), then AHI by event type and the stage breakdown. Times are
// in the site's time zone, as the Night's date is.

import type { NightResponse } from '../src/nights.ts'
import { AHI_CATEGORIES, COMPLIANT_HOURS, LARGE_LEAK_LPM } from '../src/night-rules.ts'
import { EVENT_COLOR, EVENT_LABEL, LARGE_LEAK_COLOR, LEAK_COLOR, STAGE_COLOR, STAGE_LABEL, el, svg, swatch, tile, viewHead } from './dom.ts'
import { clock, hm, hoursHm, localTicks, momentAt, nightLabel, type NightNav, type NightStep } from './nights-format.ts'
import { bandPill, stageBar } from './sleep.ts'

/** Events not counted in AHI: the theme's muted grey, as a CSS value, so it follows light and dark. */
const OTHER_EVENT = 'var(--muted)'
const LEAK_MAX = 60 // the Leak row's scale runs 0-60 L/min; more is drawn at the top

// Timeline geometry, in CSS pixels at the chart's own width: a label gutter, then the plot, whose
// rows run top to bottom as listed. Heart rate (40-120 bpm) and SpO2 (80-100%) share the last row.
const LEFT = 78
const ROWS = {
  awake: { label: 'Awake', y: 10, h: 26 },
  rem: { label: 'REM', y: 40, h: 26 },
  core: { label: 'Core', y: 70, h: 26 },
  deep: { label: 'Deep', y: 100, h: 26 },
  mask: { label: 'Mask on', y: 142, h: 16 },
  events: { label: 'Events', y: 172, h: 28 },
  leak: { label: 'Leak', y: 214, h: 50 },
  vitals: { label: 'Heart rate|SpO₂', y: 278, h: 86 },
} as const
const PLOT_BOTTOM = ROWS.vitals.y + ROWS.vitals.h
const HEIGHT = PLOT_BOTTOM + 30
/** How close (in CSS pixels) the pointer must be to an event for the readout to name it. */
const NEAR_PX = 4

/**
 * The Night view's header: the Night's date, a line beneath, and the stepper to the Nights either
 * side. Both sides always take their place, so the stepper keeps its shape on every Night: a side with
 * no Night is a dimmed arrow that does nothing. While the Night loads both sides wait, dimmed; when
 * it could not be loaded the Nights either side are unknown, so there is no stepper.
 */
export function renderNightHead(container: HTMLElement, date: string,
                                state: { loading: true } | { failed: true } | { nav: NightNav; subtitle: string }) {
  const title = `Night of ${nightLabel(date)}`
  if ('failed' in state) return container.replaceChildren(viewHead({ title, subtitle: '' }))
  const nav = 'nav' in state ? state.nav : { prev: null, next: null }
  const side = (dir: 'prev' | 'next', step: NightStep | null) => {
    const arrow = el('span', { 'aria-hidden': 'true' }, dir === 'prev' ? '‹' : '›')
    if (!step) {
      return el('button', { class: 'step', type: 'button', 'data-step': dir, disabled: '',
        'aria-label': 'loading' in state ? 'Loading' : dir === 'prev' ? 'No earlier Night' : 'No later Night' }, arrow)
    }
    return el('a', { class: 'step', 'data-step': dir, href: `#night/${step.date}`, 'aria-label': step.name },
      ...(dir === 'prev' ? [arrow, ` ${step.label}`] : [`${step.label} `, arrow]))
  }
  const stepper = el('nav', { class: 'stepper', 'aria-label': 'Nights', ...('loading' in state ? { 'aria-busy': 'true' } : {}) },
    side('prev', nav.prev), side('next', nav.next))
  const skipped = [nav.prev?.skipped, nav.next?.skipped].filter(Boolean).join(' ')
  container.replaceChildren(viewHead({ title, subtitle: 'nav' in state ? state.subtitle : 'Loading…', note: skipped || undefined, trailing: stepper }))
}

/** The line under a loaded Night's title: the window its timeline covers. */
export const nightSubtitle = (night: NightResponse) =>
  `${clock(night.window.start, night.time_zone)} to ${clock(night.window.end, night.time_zone)}, ${night.time_zone}`

/** Renders one Night below its header; returns a function that stops its chart following the window's width. */
export function renderNight(container: HTMLElement, night: NightResponse): () => void {
  const tz = night.time_zone
  const at = (iso: string) => clock(iso, tz)
  const w = night.watch
  const c = night.cpap

  const tiles = el('div', { class: 'tiles' })
  const total = c ? AHI_CATEGORIES.reduce((n, k) => n + c.counts[k].count, 0) : 0
  if (c) {
    tiles.append(
      tile('AHI', c.ahi === null ? '—' : c.ahi.toFixed(1), `${total} events in ${hoursHm(c.usage_hours)}`, bandPill(c.ahi)),
      tile('Mask on', hoursHm(c.usage_hours),
        c.usage_hours === null ? '' : c.usage_hours >= COMPLIANT_HOURS ? `${COMPLIANT_HOURS} h or more` : `under ${COMPLIANT_HOURS} h`),
      tile('Leak and pressure', c.leak_p95 === null ? '—' : c.leak_p95.toFixed(1),
        `L/min (95th); median pressure ${c.pressure_median === null ? '—' : c.pressure_median.toFixed(1)} cmH2O` +
        (night.leak.length ? `; large leak ${hm(night.leak.filter((p) => p.lpm > LARGE_LEAK_LPM).length)}` : '')))
  }
  if (w) tiles.append(tile('Asleep', hm(w.asleep_min), `Deep ${hm(w.deep_min)}, REM ${hm(w.rem_min)}, awake ${hm(w.awake_min)}`))
  tiles.append(
    tile('Lowest blood oxygen', night.spo2_min ? `${night.spo2_min.pct.toFixed(0)}%` : '—', night.spo2_min ? `at ${at(night.spo2_min.at)}` : 'no readings'),
    tile('HRV and overnight heart rate', night.hrv_avg_ms === null ? '—' : `${night.hrv_avg_ms.toFixed(0)} ms`,
      night.sleeping_hr_avg === null ? 'no heart rate readings' : `${night.sleeping_hr_avg.toFixed(0)} bpm average ${w ? 'asleep' : 'with the mask on'}`))

  const reset = el('button', { type: 'button', class: 'secondary', hidden: '' }, 'Reset zoom')
  const wrap = el('div', { class: 'timeline-wrap' })
  const timeline = el('section', { class: 'card stack' },
    el('div', { class: 'section-head' }, el('h3', {}, 'Timeline'),
      el('div', { class: 'row' }, el('span', { class: 'muted small' }, 'Drag across the chart to zoom in; double-click to zoom out.'), reset)),
    wrap,
    el('div', { class: 'legend' },
      ...AHI_CATEGORIES.map((k) => el('span', {}, swatch(EVENT_COLOR[k]), ` ${EVENT_LABEL[k]}`)),
      el('span', {}, swatch(OTHER_EVENT), ' Other (not in AHI)'),
      night.leak.length ? el('span', {}, swatch(LEAK_COLOR), ` Leak (0-${LEAK_MAX} L/min)`) : null,
      night.leak.length ? el('span', {}, swatch(LARGE_LEAK_COLOR), ` Large leak (over ${LARGE_LEAK_LPM} L/min)`) : null,
      el('span', {}, swatch('var(--accent)'), ' Heart rate (40-120 bpm)'),
      el('span', {}, swatch('var(--fg)'), ' Blood oxygen (80-100%)')),
    !w ? el('p', { class: 'muted small' }, 'No sleep tracker data for this Night.') : null,
    !c ? el('p', { class: 'muted small' }, 'No CPAP data for this Night.') : null,
    c ? el('p', { class: 'muted small' }, "The card records the Night's first mask-on and last mask-off, so a break in the middle of the Night does not show.") : null)

  const lower = el('div', { class: 'two-col' })
  if (c) {
    lower.append(el('section', { class: 'card stack' },
      el('h3', {}, 'AHI by event type'),
      el('table', {},
        el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Type'), el('th', { scope: 'col' }, 'Events'), el('th', { scope: 'col' }, 'Per hour'))),
        el('tbody', {},
          ...AHI_CATEGORIES.map((k) => el('tr', {}, el('td', {}, swatch(EVENT_COLOR[k]), ` ${EVENT_LABEL[k]}`), el('td', {}, c.counts[k].count),
            el('td', {}, c.counts[k].per_hour === null ? '—' : c.counts[k].per_hour.toFixed(1)))),
          el('tr', {}, el('td', {}, el('strong', {}, 'AHI')), el('td', {}, el('strong', {}, total)), el('td', {}, el('strong', {}, c.ahi === null ? '—' : c.ahi.toFixed(1)))),
          ...Object.entries(c.counts.other).map(([type, n]) => el('tr', { class: 'muted' },
            el('td', {}, swatch(OTHER_EVENT), ` ${type.replace(/_/g, ' ')} (not in AHI)`), el('td', {}, n), el('td', {}, '')))))))
  }
  if (w) {
    lower.append(el('section', { class: 'card stack' },
      el('h3', {}, `Sleep stages (${w.source})`),
      ...stageBar(w),
      el('span', { class: 'muted small' }, `Fell asleep ${at(w.start)}, woke ${at(w.end)}, ${w.awakenings} awakening${w.awakenings === 1 ? '' : 's'}`)))
  }

  container.replaceChildren(tiles, timeline, lower)
  return drawTimeline(night, reset, wrap)
}

function drawTimeline(night: NightResponse, reset: HTMLButtonElement, wrap: HTMLElement): () => void {
  const full: [number, number] = [Date.parse(night.window.start), Date.parse(night.window.end)]
  let domain: [number, number] = full
  // The instant under the pointer (or the last tap), kept across zooms and resizes.
  let hover: number | null = null
  const tz = night.time_zone
  const root = svg('svg', { class: 'timeline', role: 'img',
    'aria-label': 'Sleep stages, CPAP mask-on time, events and leak, heart rate and blood oxygen across the Night' })
  // Hidden from screen readers: it repeats on every pointer move what the chart's titles already say.
  const readout = el('div', { class: 'readout', hidden: '', 'aria-hidden': 'true' })
  wrap.append(root, readout)

  const render = () => {
    // Drawn 1:1 at the chart's width, so labels stay legible on a phone; fewer ticks when narrow.
    const W = Math.max(wrap.clientWidth, 320)
    const RIGHT = W - 10
    root.setAttribute('viewBox', `0 0 ${W} ${HEIGHT}`)
    const [t0, t1] = domain
    const x = (t: number) => LEFT + (t - t0) / (t1 - t0) * (RIGHT - LEFT)
    const clip = (t: number) => Math.min(Math.max(x(t), LEFT), RIGHT)
    const shown = (a: number, b: number) => b > t0 && a < t1
    // A background for dragging on empty space; the drag handlers sit on the whole chart, so a drag
    // can start on a stage or an event too while their titles still show on hover.
    const children: SVGElement[] = [svg('rect', { x: LEFT, y: 0, width: RIGHT - LEFT, height: PLOT_BOTTOM, class: 'zoom-area' })]

    // Time grid: 15, 30 or 60 minutes, by how much is shown.
    const span = t1 - t0
    const perTick = span / ((RIGHT - LEFT) / 70) // at least ~70 px between labels
    const step = [15, 30, 60, 120, 180].map((m) => m * 60_000).find((s) => s >= perTick) ?? 240 * 60_000
    for (const t of localTicks(t0, t1, step, tz)) {
      children.push(svg('line', { x1: x(t), x2: x(t), y1: 6, y2: PLOT_BOTTOM, class: 'grid' }))
      children.push(svg('text', { x: x(t), y: PLOT_BOTTOM + 22, 'text-anchor': 'middle', class: 'axis' }, clock(new Date(t).toISOString(), tz)))
    }

    // Row labels, centred on their rows; a two-line label straddles the centre.
    for (const row of Object.values(ROWS)) {
      const lines = row.label.split('|')
      lines.forEach((text, i) => children.push(svg('text', {
        x: LEFT - 8, y: row.y + row.h / 2 + 5 + (i - (lines.length - 1) / 2) * 16, 'text-anchor': 'end', class: 'axis',
      }, text)))
    }

    for (const s of night.watch?.segments ?? []) {
      const a = Date.parse(s.start), b = Date.parse(s.end)
      if (!shown(a, b)) continue
      const row = ROWS[s.stage]
      children.push(svg('rect', { x: clip(a), y: row.y, width: Math.max(clip(b) - clip(a), 0.5), height: row.h, fill: STAGE_COLOR[s.stage] },
        svg('title', {}, `${STAGE_LABEL[s.stage]} ${clock(s.start, tz)}-${clock(s.end, tz)}`)))
    }

    if (night.cpap?.mask_on && night.cpap.mask_off) {
      const a = Date.parse(night.cpap.mask_on), b = Date.parse(night.cpap.mask_off)
      if (shown(a, b)) {
        children.push(svg('rect', { x: clip(a), y: ROWS.mask.y, width: clip(b) - clip(a), height: ROWS.mask.h, rx: 3, class: 'mask' },
          svg('title', {}, `Mask on ${clock(night.cpap.mask_on, tz)}-${clock(night.cpap.mask_off, tz)}`)))
      }
    }

    for (const e of night.cpap?.events ?? []) {
      const t = Date.parse(e.start)
      if (t < t0 || t > t1) continue
      children.push(svg('line', { x1: x(t), x2: x(t), y1: ROWS.events.y, y2: ROWS.events.y + ROWS.events.h, style: `stroke:${eventColor(e)}`, 'stroke-width': e.category ? 3 : 2, 'stroke-linecap': 'round' },
        svg('title', {}, `${eventName(e)} at ${clock(e.start, tz)}${e.duration_s === null ? '' : `, ${Math.round(e.duration_s)} s`}`)))
    }

    // Leak per minute: a line, with the large-leak level dashed and the minutes above it shaded.
    const leakBottom = ROWS.leak.y + ROWS.leak.h
    const yLeak = (lpm: number) => leakBottom - Math.min(Math.max(lpm, 0), LEAK_MAX) / LEAK_MAX * ROWS.leak.h
    if (night.leak.length) {
      // One shaded block per run of consecutive large-leak minutes.
      const runs: [number, number][] = []
      for (const p of night.leak) {
        if (p.lpm <= LARGE_LEAK_LPM) continue
        const t = Date.parse(p.t)
        const run = runs.at(-1)
        if (run && run[1] === t) run[1] = t + 60_000
        else runs.push([t, t + 60_000])
      }
      for (const [a, b] of runs) {
        if (!shown(a, b)) continue
        children.push(svg('rect', { x: clip(a), y: ROWS.leak.y, width: Math.max(clip(b) - clip(a), 0.5), height: ROWS.leak.h,
          fill: LARGE_LEAK_COLOR, 'fill-opacity': 0.35 }))
      }
      // Each minute is drawn at its middle; a missing minute is a gap in the line.
      // 'h0' after each move paints a dot, by the line's round caps, for a minute between two gaps.
      let leakPath = ''
      let last = -Infinity
      for (const p of night.leak) {
        const t = Date.parse(p.t)
        const mid = t + 30_000
        if (mid < t0 || mid > t1) continue
        const point = `${x(mid).toFixed(1)} ${yLeak(p.lpm).toFixed(1)}`
        leakPath += t - last > 60_000 ? `M${point}h0` : `L${point}`
        last = t
      }
      children.push(svg('line', { x1: LEFT, x2: RIGHT, y1: yLeak(LARGE_LEAK_LPM), y2: yLeak(LARGE_LEAK_LPM), stroke: LARGE_LEAK_COLOR, class: 'leak-limit' }))
      if (leakPath) children.push(svg('path', { d: leakPath, stroke: LEAK_COLOR, class: 'leak' }))
    } else if (night.cpap) {
      // Cards imported before leak traces were read have none; so does a session whose trend file could not be read.
      children.push(svg('text', { x: LEFT + 6, y: ROWS.leak.y + ROWS.leak.h / 2 + 4, class: 'row-note' },
        'No leak trace stored for this Night'))
    }

    const [vTop, vBottom] = [ROWS.vitals.y, PLOT_BOTTOM]
    const yHr = (bpm: number) => vBottom - (Math.min(Math.max(bpm, 40), 120) - 40) / 80 * (vBottom - vTop)
    const ySpo2 = (pct: number) => vBottom - (Math.min(Math.max(pct, 80), 100) - 80) / 20 * (vBottom - vTop)
    let path = ''
    let previous = -Infinity
    for (const h of night.heart_rate) {
      const t = Date.parse(h.t)
      if (t < t0 || t > t1) continue
      // A gap of more than 30 minutes is a gap in the line, not a straight bridge across it; a
      // reading alone between two gaps is a dot.
      const point = `${x(t).toFixed(1)} ${yHr(h.bpm).toFixed(1)}`
      path += t - previous > 30 * 60_000 ? `M${point}h0` : `L${point}`
      previous = t
    }
    if (path) children.push(svg('path', { d: path, class: 'hr' }))
    for (const s of night.spo2) {
      const t = Date.parse(s.t)
      if (t < t0 || t > t1) continue
      children.push(svg('circle', { cx: x(t), cy: ySpo2(s.pct), r: 3.5, class: 'spo2' }, svg('title', {}, `Blood oxygen ${s.pct.toFixed(0)}% at ${clock(s.t, tz)}`)))
    }

    const cursor = svg('line', { x1: 0, x2: 0, y1: 0, y2: PLOT_BOTTOM, class: 'cursor', visibility: 'hidden' })
    const selection = svg('rect', { x: 0, y: 0, width: 0, height: PLOT_BOTTOM, class: 'zoom-selection', visibility: 'hidden' })
    children.push(cursor, selection)
    root.replaceChildren(...children)
    reset.hidden = domain === full

    // The line at the hovered instant, and what was happening then beside it.
    const follow = () => {
      if (hover === null || hover < t0 || hover > t1) {
        cursor.setAttribute('visibility', 'hidden')
        readout.hidden = true
        return
      }
      const vx = x(hover)
      cursor.setAttribute('x1', String(vx))
      cursor.setAttribute('x2', String(vx))
      cursor.setAttribute('visibility', 'visible')
      fillReadout(readout, night, hover, NEAR_PX / (RIGHT - LEFT) * (t1 - t0))
      readout.hidden = false
      // Beside the line, on the side with more room; on a narrow chart its lines wrap to fit there.
      const shownWidth = root.getBoundingClientRect().width
      const px = vx / W * shownWidth
      const onLeft = px > shownWidth / 2
      readout.style.maxWidth = `${Math.max((onLeft ? px : shownWidth - px) - 16, 150)}px`
      const left = onLeft ? px - 12 - readout.offsetWidth : px + 12
      readout.style.left = `${Math.max(0, Math.min(left, shownWidth - readout.offsetWidth))}px`
    }
    follow()

    // Pointer positions are turned into viewBox units, then into instants.
    const toView = (clientX: number) => {
      const box = root.getBoundingClientRect()
      return Math.min(Math.max((clientX - box.left) / box.width * W, LEFT), RIGHT)
    }
    const toTime = (vx: number) => t0 + (vx - LEFT) / (RIGHT - LEFT) * (t1 - t0)
    // Drag to zoom.
    let from: number | null = null
    const cancel = () => { from = null; selection.setAttribute('visibility', 'hidden') }
    root.onpointerdown = (e) => { from = toView(e.clientX); root.setPointerCapture(e.pointerId) }
    // A drag the browser takes over (a scroll on a phone) or loses (switching windows) is no zoom.
    root.onpointercancel = cancel
    root.onlostpointercapture = () => { if (from !== null) cancel() }
    root.onpointermove = (e) => {
      // A mouse or pen moves the line as it hovers; a finger moves it only by tapping.
      if (e.pointerType !== 'touch') { hover = toTime(toView(e.clientX)); follow() }
      if (from === null) return
      if (!e.buttons) return cancel()
      const to = toView(e.clientX)
      selection.setAttribute('x', String(Math.min(from, to)))
      selection.setAttribute('width', String(Math.abs(to - from)))
      selection.setAttribute('visibility', 'visible')
    }
    root.onpointerleave = (e) => { if (e.pointerType !== 'touch') { hover = null; follow() } }
    root.onpointerup = (e) => {
      if (from === null) return
      const to = toView(e.clientX)
      const [a, b] = [Math.min(from, to), Math.max(from, to)]
      from = null
      if (b - a < 8) {
        // A click or tap, not a drag: the line goes there, or a tap on the line puts it away.
        selection.setAttribute('visibility', 'hidden')
        hover = e.pointerType === 'touch' && hover !== null && Math.abs(x(hover) - to) < 12 ? null : toTime(to)
        follow()
        return
      }
      domain = [toTime(a), toTime(b)]
      render()
    }
    root.ondblclick = () => { domain = full; render() }
  }
  reset.onclick = () => { domain = full; render() }
  render()
  const observer = new ResizeObserver(() => render())
  observer.observe(wrap)
  // A finger has no hover to leave: a tap anywhere off the chart puts the line away.
  const tapAway = (e: PointerEvent) => {
    if (e.pointerType === 'touch' && hover !== null && !root.contains(e.target as Node)) { hover = null; render() }
  }
  addEventListener('pointerdown', tapAway)
  return () => { observer.disconnect(); removeEventListener('pointerdown', tapAway) }
}

const eventColor = (e: { category: keyof typeof EVENT_COLOR | null }) => (e.category ? EVENT_COLOR[e.category] : OTHER_EVENT)
const eventName = (e: { category: keyof typeof EVENT_LABEL | null; type: string }) =>
  e.category ? EVENT_LABEL[e.category] : `${e.type.replace(/_/g, ' ')} (not in AHI)`

/** The readout beside the line: the clock time, then each thing the timeline shows at that instant. */
function fillReadout(readout: HTMLElement, night: NightResponse, t: number, near: number) {
  const tz = night.time_zone
  const m = momentAt(night, t, near)
  const line = (color: string | null, text: string) => el('div', {}, color ? swatch(color) : null, color ? ` ${text}` : text)
  const lines = [
    el('strong', {}, clock(new Date(t).toISOString(), tz)),
    m.stage ? line(STAGE_COLOR[m.stage], `${STAGE_LABEL[m.stage]}${m.stage === 'awake' ? '' : ' sleep'}`) : null,
    ...m.events.map((e) => line(eventColor(e), `${eventName(e)} ${clock(e.start, tz)}${e.duration_s === null ? '' : `, ${Math.round(e.duration_s)} s`}`)),
    m.leak ? line(m.leak.lpm > LARGE_LEAK_LPM ? LARGE_LEAK_COLOR : LEAK_COLOR, `Leak ${m.leak.lpm.toFixed(1)} L/min${m.leak.lpm > LARGE_LEAK_LPM ? ', large' : ''}`) : null,
    m.heartRate ? line(null, `Heart rate ${m.heartRate.bpm.toFixed(0)} bpm at ${clock(m.heartRate.t, tz)}`) : null,
    m.spo2 ? line(null, `SpO₂ ${m.spo2.pct.toFixed(0)}% at ${clock(m.spo2.t, tz)}`) : null,
  ]
  readout.replaceChildren(...lines.filter((n) => n !== null))
}
