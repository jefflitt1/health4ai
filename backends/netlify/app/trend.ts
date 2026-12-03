// One trend in full (#trend/<key>), from the series the dashboard already loaded: its period's
// average, lowest, highest and latest values, a large chart (drag across it to zoom in,
// double-click to zoom out), and every value in a table, newest first.

import type { Series } from './charts.ts'
import { seriesChart } from './charts.ts'
import { el, tile, viewHead } from './dom.ts'
import { dateLabel, extremes } from './format.ts'

const HEIGHT = 360
const SHOWN = 10

/** Renders one trend over the period `shown` names ("Last 7 days"); returns a function that frees its chart. */
export function renderTrend(container: HTMLElement, s: Series, shown: string): () => void {
  const value = (v: number) => `${v.toLocaleString()} ${s.unit}`
  const when = (date: string) => (s.per === 'week' ? `Week of ${dateLabel(date)}` : dateLabel(date))
  const header = viewHead({ title: s.title,
    subtitle: `${shown}, ${s.per === 'week' ? `${s.points.length} weeks, Sunday to Saturday` : `${s.points.length} days with data`}` })

  const x = extremes(s.points)
  if (!x) {
    container.replaceChildren(header, el('section', { class: 'card' }, el('p', { class: 'muted' }, s.note ?? 'Nothing recorded in this period.')))
    return () => {}
  }
  const tiles = el('div', { class: 'tiles' },
    tile('Average', s.average === null ? '—' : value(s.average), shown),
    tile('Lowest', value(x.lowest[1]), when(x.lowest[0])),
    tile('Highest', value(x.highest[1]), when(x.highest[0])),
    tile('Latest', value(x.latest[1]), when(x.latest[0])))

  const plot = el('div', {})
  const chartCard = el('section', { class: 'card stack' },
    el('div', { class: 'section-head' }, el('h3', {}, 'Chart'),
      el('span', { class: 'muted small' }, 'Drag across the chart to zoom in; double-click to zoom out.')),
    plot)

  const tbody = el('tbody', {})
  const rows = [...s.points].reverse().map(([date, v]) => el('tr', {}, el('td', {}, when(date)), el('td', {}, value(v))))
  tbody.append(...rows.slice(0, SHOWN))
  const more = rows.length > SHOWN ? el('button', { type: 'button', class: 'secondary' }, `Show all ${rows.length}`) : null
  if (more) more.onclick = () => { tbody.append(...rows.slice(SHOWN)); more.remove() }
  const table = el('section', { class: 'card stack' },
    el('h3', {}, 'Values'),
    el('table', { class: 'values' },
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, s.per === 'week' ? 'Week' : 'Day'),
        el('th', { scope: 'col' }, s.title))),
      tbody),
    more)

  container.replaceChildren(header, tiles, chartCard, table)
  // Made once its box is in the page, so it starts at the width it will have.
  const width = () => Math.max(plot.clientWidth, 280)
  const chart = seriesChart(plot, s, width(), HEIGHT, { zoom: true, dots: s.points.length <= 120 })
  const observer = new ResizeObserver(() => chart.setSize({ width: width(), height: HEIGHT }))
  observer.observe(plot)
  return () => { observer.disconnect(); chart.destroy() }
}
