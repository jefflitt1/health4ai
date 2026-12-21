// Formatting and routing for the dashboard, kept free of the DOM so the rules can be tested: date
// labels, the trend route, the period shown and how it is remembered, and a trend's extremes.

import { addDays, daysBetween, isPaddedIsoDate, MAX_RANGE_DATES } from '../src/mcp/days.ts'

export { addDays }

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** A date as "Fri Oct 23". Dates are calendar dates, not instants. */
export function dateLabel(date: string): string {
  const d = new Date(`${date}T12:00:00Z`)
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`
}

/** The trend a location hash names ("#trend/steps"), or null. */
export function trendFromHash(hash: string): string | null {
  const m = hash.match(/^#trend\/([a-z_]+)$/)
  return m ? m[1] : null
}

/** The period the dashboard shows: a number of days back to today, or a custom range of local dates. */
export type Period = { days: number } | { from: string; to: string }

/** A period as the API's query, which is also how a chosen period is remembered. */
export function periodQuery(p: Period): string {
  return 'days' in p ? `days=${p.days}` : `from=${p.from}&to=${p.to}`
}

/**
 * A remembered period (periodQuery's text): 7 days when there is none, or it is neither one of
 * `presets` nor a range the API would show on `today`.
 */
export function periodFromQuery(query: string | null, presets: number[], today: string): Period {
  const q = new URLSearchParams(query ?? '')
  const from = q.get('from') ?? '', to = q.get('to') ?? ''
  if (isPaddedIsoDate(from) && isPaddedIsoDate(to) && rangeProblem(from, to, today) === null) return { from, to }
  const days = Number(q.get('days'))
  return presets.includes(days) ? { days } : { days: 7 }
}

/** "Last 7 days", or a custom range's dates with the year: "Feb 1 – Feb 28, 2022". */
export function periodLabel(p: Period): string {
  if ('days' in p) return `Last ${p.days} days`
  const day = (date: string) => `${MONTHS[Number(date.slice(5, 7)) - 1]} ${Number(date.slice(8, 10))}`
  const [y1, y2] = [p.from.slice(0, 4), p.to.slice(0, 4)]
  if (p.from === p.to) return `${day(p.from)}, ${y1}`
  return y1 === y2 ? `${day(p.from)} – ${day(p.to)}, ${y2}` : `${day(p.from)}, ${y1} – ${day(p.to)}, ${y2}`
}

/**
 * Why a custom range cannot be shown, or null: the API's rules, checked before asking it, and no
 * start before `first`, the date the data starts (when known).
 */
export function rangeProblem(from: string, to: string, today: string, first: string | null = null): string | null {
  if (!from || !to) return 'Choose both dates.'
  if (first !== null && from < first) return `There is no data before ${periodLabel({ from: first, to: first })}.`
  if (from > to) return 'The first date must not be after the last.'
  if (to > today) return 'The last date must not be after today.'
  if (daysBetween(from, to) + 1 > MAX_RANGE_DATES) return `Choose at most ${MAX_RANGE_DATES} days.`
  return null
}

type TrendPoint = [date: string, value: number]

/**
 * A trend's lowest, highest and latest points (the earliest of equal values), or null when it has
 * none. Points are in date order, as the dashboard API sends them.
 */
export function extremes(points: TrendPoint[]): { lowest: TrendPoint; highest: TrendPoint; latest: TrendPoint } | null {
  if (!points.length) return null
  let lowest = points[0], highest = points[0]
  for (const p of points) {
    if (p[1] < lowest[1]) lowest = p
    if (p[1] > highest[1]) highest = p
  }
  return { lowest, highest, latest: points[points.length - 1] }
}

/** Today's date in the site's time zone. */
export function todayIn(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
}
