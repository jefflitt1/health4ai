// The dashboard's sleep section: the Latest Night (sleep tracker and CPAP side by side); the chosen
// period (summary tiles, the event mix, month calendars with each Night's AHI); and Night by Night
// (asleep hours with AHI, leak and pressure, and the Nights table). Every Night links to its own
// view (#night/<date>). Without any CPAP import, only the sleep half shows.

import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { NightRow, NightsResponse } from '../src/nights.ts'
import { AHI_CATEGORIES, COMPLIANT_HOURS } from '../src/night-rules.ts'
import { axisStyle, css, toX } from './charts.ts'
import { EVENT_COLOR, EVENT_LABEL, LEAK_COLOR, STAGE_COLOR, STAGE_LABEL, el, swatch, tile } from './dom.ts'
import { addDays, dateLabel, todayIn } from './format.ts'
import { ahiBand, BAND_LABEL, CALENDAR_HEADINGS, hm, hoursHm, latestNightTitle, monthCalendars, nightLabel } from './nights-format.ts'


/** Axis steps of whole days, in seconds: a Night is one date, so its axis never labels hours. */
const DAY_STEPS = [1, 2, 3, 4, 5, 7, 10, 15, 30, 60, 90, 120, 180, 365].map((days) => days * 86_400)

const nightLink = (date: string) => `#night/${date}`
const fixed = (v: number | null | undefined, digits = 1) => (v === null || v === undefined ? '—' : v.toFixed(digits))

export function bandPill(ahi: number | null | undefined): HTMLElement | null {
  const band = ahiBand(ahi)
  return band ? el('span', { class: `pill b-${band}` }, BAND_LABEL[band]) : null
}

/** The share of each stage across a Night as one bar, with its legend. */
export function stageBar(w: { deep_min: number; core_min: number; rem_min: number; awake_min: number }): HTMLElement[] {
  const total = w.deep_min + w.core_min + w.rem_min + w.awake_min || 1
  const stages = ['deep', 'core', 'rem', 'awake'] as const
  const minutesOf = { deep: w.deep_min, core: w.core_min, rem: w.rem_min, awake: w.awake_min }
  return [
    el('div', { class: 'share-bar', role: 'img', 'aria-label': stages.map((s) => `${STAGE_LABEL[s]} ${hm(minutesOf[s])}`).join(', ') },
      ...stages.map((s) => el('div', { style: `background:${STAGE_COLOR[s]};width:${(minutesOf[s] / total * 100).toFixed(2)}%` }))),
    el('div', { class: 'legend' }, ...stages.map((s) => el('span', {}, swatch(STAGE_COLOR[s]), ` ${STAGE_LABEL[s]} ${hm(minutesOf[s])}`))),
  ]
}

/** The most recent Night in the period: what the sleep tracker and the CPAP machine recorded. */
export function renderLatestNight(container: HTMLElement, data: NightsResponse) {
  const night = data.nights[0]
  container.replaceChildren()
  if (!night) return
  const watch = night.watch
    ? el('div', { class: 'panel' },
      el('h3', {}, 'Sleep'),
      el('div', { class: 'big' }, el('strong', {}, hm(night.watch.asleep_min)), el('span', { class: 'muted' }, ' asleep')),
      ...stageBar(night.watch),
      el('span', { class: 'muted small' }, night.spo2_min === null ? 'No blood oxygen readings' : `Lowest blood oxygen ${fixed(night.spo2_min, 0)}%`))
    : el('div', { class: 'panel' }, el('h3', {}, 'Sleep'), el('p', { class: 'muted' }, 'No sleep tracker data for this Night.'))
  const cpap = night.cpap
    ? el('div', { class: 'panel' },
      el('h3', {}, 'CPAP'),
      el('div', { class: 'big' }, el('strong', {}, fixed(night.cpap.ahi)), el('span', { class: 'muted' }, ' AHI (events/h) '), bandPill(night.cpap.ahi)),
      el('div', { class: 'numbers' },
        el('div', {}, el('span', { class: 'muted' }, 'Mask on'), el('strong', {}, hoursHm(night.cpap.usage_hours))),
        el('div', {}, el('span', { class: 'muted' }, 'Leak (95th)'), el('strong', {}, `${fixed(night.cpap.leak_p95)} L/min`)),
        el('div', {}, el('span', { class: 'muted' }, 'Pressure'), el('strong', {}, `${fixed(night.cpap.pressure_median)} cmH2O`))))
    : data.latest_cpap_night
      ? el('div', { class: 'panel' }, el('h3', {}, 'CPAP'), el('p', { class: 'muted' }, 'No CPAP data for this Night.'),
        el('a', { href: '/cpap.html' }, 'Import from the SD card'))
      : null
  container.append(
    el('div', { class: 'section-head' },
      el('div', { class: 'stack tight' },
        el('h2', { 'data-night': night.date, 'data-zone': data.time_zone }, latestNightTitle(night.date, todayIn(data.time_zone))),
        el('span', { class: 'muted small' }, `Night of ${nightLabel(night.date)}`)),
      el('a', { href: nightLink(night.date) }, 'Open this Night')),
    el('div', { class: 'panels' }, watch, cpap))
}

/** Titles the Latest Night again for today's date: the dashboard is kept, not drawn again, across a midnight. */
export function retitleLatestNight(container: HTMLElement) {
  const h2 = container.querySelector<HTMLElement>('h2[data-night]')
  if (h2) h2.textContent = latestNightTitle(h2.dataset.night!, todayIn(h2.dataset.zone!))
}

/**
 * Renders the period's summary into `container` (tiles, event mix, calendar) and its Night by Night
 * charts and table into `perNight`; returns a function that frees the charts.
 */
export function renderSleep(container: HTMLElement, perNight: HTMLElement, data: NightsResponse): () => void {
  container.replaceChildren()
  perNight.replaceChildren()
  const frees: (() => void)[] = []
  const s = data.summary
  const hasCpap = data.latest_cpap_night !== null
  if (!data.nights.length) {
    container.append(el('p', { class: 'muted' }, 'No sleep tracker or CPAP Nights in this period.'))
    return () => {}
  }

  const tiles = el('div', { class: 'tiles' })
  if (hasCpap) {
    tiles.append(
      tile('CPAP compliance', s.compliance_pct === null ? '—' : `${s.compliance_pct}%`,
        s.cpap_span_nights ? `${s.compliant_nights} of ${s.cpap_span_nights} Nights with ${COMPLIANT_HOURS} h or more; average ${hoursHm(s.avg_usage_hours)}` : 'No CPAP Nights in this period'),
      tile('Median AHI', fixed(s.median_ahi), 'events per hour', bandPill(s.median_ahi)),
      tile('Median leak and pressure', fixed(s.median_leak_p95), `L/min (95th); median pressure ${fixed(s.median_pressure)} cmH2O`))
  }
  tiles.append(
    tile('Average asleep', hm(s.avg_asleep_min), s.watch_nights ? `Deep ${s.deep_pct}%, REM ${s.rem_pct}%` : 'No sleep tracker data in this period'),
    tile('Lowest blood oxygen', s.median_spo2_min === null ? '—' : `${fixed(s.median_spo2_min, 0)}%`, "median of each Night's lowest"))
  container.append(tiles)

  const counted = AHI_CATEGORIES.reduce((n, c) => n + s.events[c].count, 0)
  if (hasCpap && counted) {
    container.append(el('div', { class: 'mix' },
      el('span', { class: 'muted small' }, `Event mix (${counted} events)`),
      el('div', { class: 'share-bar', role: 'img', 'aria-label': 'CPAP events by type' },
        ...AHI_CATEGORIES.map((c) => el('div', { style: `background:${EVENT_COLOR[c]};width:${(s.events[c].count / counted * 100).toFixed(2)}%` }))),
      el('div', { class: 'legend' }, ...AHI_CATEGORIES.map((c) => el('span', {}, swatch(EVENT_COLOR[c]),
        ` ${EVENT_LABEL[c]} ${Math.round(s.events[c].count / counted * 100)}%, ${fixed(s.events[c].per_hour, 1)}/h`))),
      Object.keys(s.events.other).length
        ? el('span', { class: 'muted small' }, `Not counted in AHI: ${Object.entries(s.events.other).map(([t, n]) => `${t.replace(/_/g, ' ')} ${n}`).join(', ')}`)
        : null))
  }

  const main = el('div', {})
  const leak = el('div', {}, el('span', { class: 'muted small' }, 'Leak, 95th percentile (L/min)'))
  const pressure = el('div', {}, el('span', { class: 'muted small' }, 'Median pressure (cmH2O)'))
  container.append(calendar(data, hasCpap))
  perNight.append(
    el('div', { class: 'two-col' },
      el('div', { class: 'stack' }, el('h3', {}, hasCpap ? 'Asleep and AHI per Night' : 'Asleep per Night'), main),
      hasCpap ? el('div', { class: 'stack' }, leak, pressure) : null),
    table(data.nights, hasCpap))
  // Charts are made once their boxes are in the page, so they start at the width they will have.
  frees.push(nightsChart(main, data.nights, hasCpap))
  if (hasCpap) {
    frees.push(lineChart(leak, data.nights, (n) => n.cpap?.leak_p95 ?? null, LEAK_COLOR, 'Leak'))
    // The same purple as Central events, on a chart that shows no events.
    frees.push(lineChart(pressure, data.nights, (n) => n.cpap?.pressure_median ?? null, EVENT_COLOR.central, 'Pressure'))
  }
  return () => { for (const free of frees) free() }
}

function calendar(data: NightsResponse, hasCpap: boolean): HTMLElement {
  const byDate = new Map(data.nights.map((n) => [n.date, n]))
  // The whole period, as the API counts it: its first date to its last, or to last night when it
  // runs to today. Days outside it (today's Night is not over yet) are shown for orientation only.
  const yesterday = addDays(todayIn(data.time_zone), -1)
  const first = data.from, last = data.to < yesterday ? data.to : yesterday
  const cell = (date: string | null) => {
    if (!date) return el('span', { class: 'cal-cell cal-blank', 'aria-hidden': 'true' })
    const day = el('span', { class: 'cal-day' }, String(Number(date.slice(8, 10))))
    if (date < first || date > last) return el('span', { class: 'cal-cell cal-out', 'aria-hidden': 'true' }, day)
    const n = byDate.get(date)
    if (!n) return el('span', { class: 'cal-cell cal-empty', title: `${dateLabel(date)}: nothing recorded` }, day)
    // A CPAP Night without an AHI (usage only) is still a CPAP Night, not a sleep-tracker-only one. In a
    // calendar without CPAP, each Night shows its hours asleep instead.
    const ahi = n.cpap?.ahi
    const label = `${dateLabel(date)}: ${ahi != null ? `AHI ${ahi.toFixed(1)}`
      : n.cpap ? `CPAP ${hoursHm(n.cpap.usage_hours)}, no AHI` : hasCpap ? `no CPAP, ${hm(n.watch?.asleep_min)} asleep` : `${hm(n.watch?.asleep_min)} asleep`}`
    const value = ahi != null ? ahi.toFixed(1) : n.cpap ? '—' : hasCpap || !n.watch ? '' : `${(n.watch.asleep_min / 60).toFixed(1)}h`
    const cls = ahi != null ? `b-${ahiBand(ahi)}` : n.cpap ? 'cal-cpap' : 'cal-watch'
    return el('a', { class: `cal-cell ${cls}`, href: nightLink(date), title: label, 'aria-label': label },
      day, el('span', { class: 'cal-value' }, value))
  }
  const months = monthCalendars(first, last).map((month) => el('div', { class: 'cal-month' },
    el('span', { class: 'cal-title' }, month.label),
    el('div', { class: 'cal-grid' },
      ...CALENDAR_HEADINGS.map((d) => el('span', { class: 'cal-head', 'aria-hidden': 'true' }, d)),
      ...month.weeks.flat().map(cell))))
  const legend = hasCpap
    ? el('div', { class: 'legend' },
      ...(['normal', 'mild', 'moderate', 'severe'] as const).map((b) => el('span', {}, el('span', { class: `swatch b-${b}` }), ` ${BAND_LABEL[b]} ${{ normal: 'under 5', mild: '5-15', moderate: '15-30', severe: '30+' }[b]}`)),
      el('span', {}, el('span', { class: 'swatch cal-watch' }), ' No CPAP'),
      data.nights.some((n) => n.cpap && n.cpap.ahi === null) ? el('span', {}, el('span', { class: 'swatch cal-cpap' }), ' CPAP, no AHI') : null)
    : el('div', { class: 'legend' }, el('span', {}, el('span', { class: 'swatch cal-watch' }), ' Hours asleep'))
  return el('div', { class: 'stack' },
    el('h3', {}, hasCpap ? 'AHI by Night' : 'Hours asleep by Night'),
    el('div', { class: 'cal-months' }, ...months),
    legend)
}

function table(nights: NightRow[], hasCpap: boolean): HTMLElement {
  const head = ['Night', 'Asleep', 'Deep', 'REM', ...(hasCpap ? ['Mask on', 'AHI', 'Leak'] : []), 'Lowest SpO₂']
  const tbody = el('tbody', {})
  const rows = nights.map((n) => el('tr', {},
    el('td', {}, el('a', { href: nightLink(n.date) }, dateLabel(n.date))),
    el('td', {}, hm(n.watch?.asleep_min)),
    el('td', {}, hm(n.watch?.deep_min)),
    el('td', {}, hm(n.watch?.rem_min)),
    ...(hasCpap ? [
      el('td', { class: n.cpap?.usage_hours != null && n.cpap.usage_hours < COMPLIANT_HOURS ? 'under' : '' }, hoursHm(n.cpap?.usage_hours)),
      el('td', {}, n.cpap?.ahi == null ? '—' : el('span', { class: `pill b-${ahiBand(n.cpap.ahi)}` }, n.cpap.ahi.toFixed(1))),
      el('td', {}, fixed(n.cpap?.leak_p95)),
    ] : []),
    el('td', {}, n.spo2_min === null ? '—' : `${fixed(n.spo2_min, 0)}%`)))
  const SHOWN = 10
  tbody.append(...rows.slice(0, SHOWN))
  const more = rows.length > SHOWN
    ? el('button', { type: 'button', class: 'secondary' }, `Show all ${rows.length} Nights`)
    : null
  if (more) more.onclick = () => { tbody.append(...rows.slice(SHOWN)); more.remove() }
  return el('div', { class: 'stack' },
    el('h3', {}, 'Nights'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'nights' },
      el('thead', {}, el('tr', {}, ...head.map((h) => el('th', { scope: 'col' }, h)))), tbody)),
    more,
    hasCpap ? el('p', { class: 'muted small' }, `AHI colours are the AASM adult reference ranges, not a diagnosis. Mask-on time under ${COMPLIANT_HOURS} hours is marked.`) : null)
}

/** Fits a chart to its container's width now and on every resize; returns the cleanup. */
function sized(container: HTMLElement, chart: uPlot, height: number): () => void {
  const width = () => Math.max(container.clientWidth, 200)
  chart.setSize({ width: width(), height })
  const observer = new ResizeObserver(() => chart.setSize({ width: width(), height }))
  observer.observe(container)
  return () => { observer.disconnect(); chart.destroy() }
}

function nightsChart(container: HTMLElement, nights: NightRow[], hasCpap: boolean): () => void {
  const ordered = [...nights].reverse()
  const xs = ordered.map((n) => toX(n.date))
  const asleep = ordered.map((n) => (n.watch ? Math.round(n.watch.asleep_min / 6) / 10 : null))
  const ahi = ordered.map((n) => n.cpap?.ahi ?? null)
  const axis = axisStyle()
  const series: uPlot.Series[] = [
    { label: 'Night', value: (_u, v) => (v == null ? '--' : new Date(v * 1000).toLocaleDateString()) },
    { label: 'Asleep (h)', scale: 'h', stroke: STAGE_COLOR.core, fill: STAGE_COLOR.core, paths: uPlot.paths.bars!({ size: [0.7, 40] }), points: { show: false } },
  ]
  const values: (number | null)[][] = [asleep]
  if (hasCpap) {
    series.push({ label: 'AHI', scale: 'ahi', stroke: css('--accent'), width: 2, spanGaps: true, points: { show: nights.length <= 60, size: 6 } })
    series.push({ label: 'AHI 5', scale: 'ahi', stroke: css('--warn'), width: 1.5, dash: [6, 6], points: { show: false } })
    values.push(ahi, xs.map(() => 5))
  }
  const chart = new uPlot({
    width: Math.max(container.clientWidth, 200), height: 220,
    cursor: { y: false },
    scales: {
      x: { time: true },
      h: { range: (_u, _min, max) => [0, Math.max(10, (max ?? 0) * 1.1)] },
      ahi: { range: (_u, _min, max) => [0, Math.max(10, (max ?? 0) * 1.1)] },
    },
    axes: [{ ...axis, incrs: DAY_STEPS }, { ...axis, scale: 'h', size: 44, values: (_u, ticks) => ticks.map((t) => `${t} h`) },
      ...(hasCpap ? [{ ...axis, scale: 'ahi', side: 1, size: 40, grid: { show: false } }] : [])],
    series,
  }, [xs, ...values] as uPlot.AlignedData, container)
  return sized(container, chart, 220)
}

function lineChart(container: HTMLElement, nights: NightRow[], value: (n: NightRow) => number | null, color: string, label: string): () => void {
  const ordered = [...nights].reverse().filter((n) => value(n) !== null)
  if (!ordered.length) {
    container.append(el('p', { class: 'muted small' }, 'No readings in this period.'))
    return () => {}
  }
  const plot = el('div', {})
  container.append(plot)
  const axis = axisStyle()
  const chart = new uPlot({
    width: Math.max(plot.clientWidth, 200), height: 130,
    legend: { show: false },
    cursor: { y: false },
    scales: { x: { time: true } },
    axes: [{ ...axis, incrs: DAY_STEPS }, { ...axis, size: 40 }],
    series: [{}, { label, stroke: color, width: 2, points: { show: ordered.length <= 31 } }],
  }, [ordered.map((n) => toX(n.date)), ordered.map(value)] as uPlot.AlignedData, plot)
  return sized(plot, chart, 130)
}
