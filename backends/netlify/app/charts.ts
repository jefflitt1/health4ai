// One card per series from /api/dashboard: title, the period average, and a small uPlot chart,
// or the series' note when it has no points; a card opens its series' own view (app/trend.ts).
// Colours come from the page's CSS variables, so the charts follow light and dark mode.

import uPlot from 'uplot'
import 'uplot/dist/uPlot.min.css'
import type { Series } from '../src/dashboard.ts'

export type { Series }

export const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** A date as local noon, so the time axis labels it with its own day in any time zone. */
export const toX = (date: string) => Date.parse(`${date}T12:00:00`) / 1000

/** The axis style every chart shares: muted labels and a faint grid. */
export function axisStyle(): uPlot.Axis {
  const muted = css('--muted')
  return { stroke: muted, grid: { stroke: `color-mix(in srgb, ${muted} 20%, transparent)` }, ticks: { show: false } }
}

/**
 * A series' uPlot chart in `container`: bars from zero for a count, a line for a level. `zoom` lets
 * a drag across it zoom in (double-click zooms out); `dots` marks every point on a line.
 */
export function seriesChart(container: HTMLElement, s: Series, width: number, height: number,
                            { zoom, dots }: { zoom: boolean; dots: boolean }): uPlot {
  const accent = css('--accent')
  const axis = axisStyle()
  const series: uPlot.Series = {
    label: `${s.title} (${s.unit})`,
    stroke: accent,
    ...(s.chart === 'bars'
      ? { paths: uPlot.paths.bars!({ size: [0.7, 40] }), fill: accent, points: { show: false } }
      : { width: 2, points: { show: dots, size: 6, fill: accent } }),
  }
  return new uPlot({
    width,
    height,
    legend: { show: true },
    cursor: { y: false, drag: { x: zoom, y: false } },
    // Bars start at zero, so their heights compare honestly; lines zoom to their range.
    scales: { x: { time: true }, ...(s.chart === 'bars' ? { y: { range: (_u, _min, max) => [0, max * 1.1 || 1] } } : {}) },
    axes: [axis, { ...axis, size: 48 }],
    series: [{ label: s.per === 'week' ? 'Week of' : 'Date', value: (_u, v) => (v == null ? '--' : new Date(v * 1000).toLocaleDateString()) }, series],
  }, [s.points.map(([date]) => toX(date)), s.points.map(([, v]) => v)], container)
}

/**
 * Renders one card; returns a function that frees its chart (call it before re-rendering). A card
 * with points opens its series' own view (#trend/<key>) when clicked.
 */
export function renderSeries(container: HTMLElement, s: Series): () => void {
  const card = document.createElement('section')
  card.className = 'card chart'
  const title = document.createElement('h3')
  if (s.points.length) {
    const link = document.createElement('a')
    link.href = `#trend/${s.key}`
    link.textContent = s.title
    title.append(link)
  } else {
    title.textContent = s.title
  }
  const average = document.createElement('p')
  average.className = 'muted'
  average.textContent = s.average === null ? '' : `Average: ${s.average.toLocaleString()} ${s.unit}`
  card.append(title, average)
  container.append(card)

  if (!s.points.length) {
    const note = document.createElement('p')
    note.className = 'muted'
    note.textContent = s.note ?? 'Nothing recorded in this period.'
    card.append(note)
    return () => {}
  }

  // The whole card opens the series, except its legend (a click there hides the series).
  card.classList.add('opens')
  card.onclick = (e) => {
    if (!(e.target as HTMLElement).closest('.u-legend, a')) location.hash = `#trend/${s.key}`
  }
  const plot = document.createElement('div')
  card.append(plot)
  const width = () => Math.max(card.clientWidth - 32, 200)
  // No drag-to-zoom on a card: a drag would end in a click that opens the series.
  const chart = seriesChart(plot, s, width(), 170, { zoom: false, dots: s.points.length <= 31 })
  const resize = new ResizeObserver(() => chart.setSize({ width: width(), height: 170 }))
  resize.observe(card)
  return () => { resize.disconnect(); chart.destroy() }
}
