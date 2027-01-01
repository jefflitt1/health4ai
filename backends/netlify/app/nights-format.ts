// Formatting and layout for the sleep section and the Night view, kept free of the DOM so the rules
// can be tested: AHI bands, durations, the Night route and its stepper, the calendar, and what the
// timeline shows at one instant. Dates, periods and trends are format.ts's.

import { daysBetween } from '../src/mcp/days.ts'
import type { NightResponse } from '../src/nights.ts'
import { addDays, dateLabel } from './format.ts'

type Band = 'normal' | 'mild' | 'moderate' | 'severe'

/** The AASM's adult severity categories for AHI: a reference range, not a diagnosis. */
export function ahiBand(ahi: number | null | undefined): Band | null {
  if (ahi === null || ahi === undefined) return null
  if (ahi < 5) return 'normal'
  if (ahi < 15) return 'mild'
  if (ahi < 30) return 'moderate'
  return 'severe'
}

export const BAND_LABEL: Record<Band, string> = { normal: 'Normal', mild: 'Mild', moderate: 'Moderate', severe: 'Severe' }

/** Hours (CPAP usage) as hm() shows minutes. */
export const hoursHm = (hours: number | null | undefined) => hm(hours === null || hours === undefined ? null : hours * 60)

/** Minutes as "7 h 05 m"; under an hour as "45 m"; missing as "—". */
export function hm(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '—'
  const total = Math.round(minutes)
  const h = Math.floor(total / 60)
  const m = total % 60
  return h ? `${h} h ${String(m).padStart(2, '0')} m` : `${m} m`
}

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

/** A Night's date as "Friday, Oct 23"; dateLabel() gives the short "Fri Oct 23". */
export function nightLabel(date: string): string {
  return `${WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()]}, ${dateLabel(date).slice(4)}`
}

/** The Night a location hash names ("#night/2026-10-23"), or null for the dashboard. */
export function nightFromHash(hash: string): string | null {
  const m = hash.match(/^#night\/(\d{4}-\d{2}-\d{2})$/)
  return m ? m[1] : null
}

/** One side of the Night view's stepper: the Night it opens, and the empty dates it jumps over. */
export interface NightStep { date: string; label: string; name: string; skipped: string | null }

/** The stepper's two sides; null where there is no Night that way. */
export interface NightNav { prev: NightStep | null; next: NightStep | null }

/**
 * The Nights either side of `date` for the stepper. The server gives the nearest Night with data on
 * each side, so every date between has nothing recorded; `skipped` says which.
 */
export function nightNav(date: string, prev: string | null, next: string | null): NightNav {
  const step = (target: string, name: string, first: string, last: string): NightStep => ({
    date: target,
    label: dateLabel(target),
    name: `${name}, ${dateLabel(target)}`,
    skipped: daysBetween(first, last) < 0 ? null
      : first === last ? `Nothing recorded for ${dateLabel(first)}.`
        : `Nothing recorded from ${dateLabel(first)} to ${dateLabel(last)}.`,
  })
  return {
    prev: prev ? step(prev, 'Previous Night', addDays(prev, 1), addDays(date, -1)) : null,
    next: next ? step(next, 'Next Night', addDays(date, 1), addDays(next, -1)) : null,
  }
}

/** The title for a Person's Latest Night: "Last night" only when it is dated yesterday. */
export function latestNightTitle(date: string, today: string): string {
  return date === addDays(today, -1) ? 'Last night' : 'Latest Night'
}

/** What the Night view says for a Night with nothing to show: none recorded, tonight's, or one still to come. */
export function missingNight(date: string, today: string): string {
  if (date < today) return `Nothing was recorded for the Night of ${nightLabel(date)}.`
  if (date === today) return "Tonight's Night is not over yet. It appears here tomorrow."
  return 'That Night has not happened yet.'
}

interface CalendarMonth {
  /** "October 2026" */
  label: string
  /** Rows of 7 dates, Sunday first; null pads the days before the 1st and after the month's last day. */
  weeks: (string | null)[][]
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/** The calendar's column headings, in the grid's order (Sunday first). */
export const CALENDAR_HEADINGS = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa']

/** Every month that `first` to `last` touches, each a whole month's grid (Sunday first). */
export function monthCalendars(first: string, last: string): CalendarMonth[] {
  const monthIndex = (date: string) => +date.slice(0, 4) * 12 + +date.slice(5, 7) - 1
  const months: CalendarMonth[] = []
  for (let k = monthIndex(first); k <= monthIndex(last); k++) {
    const y = Math.floor(k / 12), m = k % 12
    const length = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
    const lead = new Date(Date.UTC(y, m, 1)).getUTCDay() // days before the 1st, from Sunday
    const cells = Array.from({ length: Math.ceil((lead + length) / 7) * 7 }, (_, i) => {
      const day = i - lead + 1
      return day < 1 || day > length ? null : `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    })
    months.push({ label: `${MONTH_NAMES[m]} ${y}`, weeks: Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7)) })
  }
  return months
}

const clockFormats = new Map<string, Intl.DateTimeFormat>()
const clockFormat = (timeZone: string) => {
  let f = clockFormats.get(timeZone)
  if (!f) clockFormats.set(timeZone, f = new Intl.DateTimeFormat('en-CA', { timeZone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }))
  return f
}

/** A clock time in the site's time zone, "03:07", for an ISO instant. */
export function clock(iso: string, timeZone: string): string {
  return clockFormat(timeZone).format(new Date(iso)).slice(0, 5)
}

/** Milliseconds since local midnight, in the site's time zone, at an instant. */
function msIntoLocalDay(ms: number, timeZone: string): number {
  const [h, m, s] = clockFormat(timeZone).format(new Date(ms)).split(':').map(Number)
  return ((h * 60 + m) * 60 + s) * 1000 + (ms % 1000 + 1000) % 1000
}

/** Timeline ticks every `step` ms from t0 to t1, on local multiples of the step (on the hour for 60 min). */
export function localTicks(t0: number, t1: number, step: number, timeZone: string): number[] {
  const first = t0 + (step - msIntoLocalDay(t0, timeZone) % step) % step
  const ticks: number[] = []
  for (let t = first; t <= t1; t += step) ticks.push(t)
  return ticks
}

type TimelineNight = Pick<NightResponse, 'watch' | 'cpap' | 'heart_rate' | 'spo2' | 'leak'>
type CpapEvent = NonNullable<NightResponse['cpap']>['events'][number]

interface Moment {
  stage: 'awake' | 'rem' | 'core' | 'deep' | null
  events: CpapEvent[]
  heartRate: { t: string; bpm: number } | null
  spo2: { t: string; pct: number } | null
  /** The leak in the clock minute holding `t`, when the card recorded one. */
  leak: { t: string; lpm: number } | null
}

/** How far from the cursor a heart rate or blood oxygen reading may be and still be shown. */
const READING_NEAR_MS = 15 * 60_000

/**
 * What the timeline shows at instant `t`: the sleep stage, every event within `near` ms (an event
 * spans its start to its end), the closest heart rate and blood oxygen readings within
 * READING_NEAR_MS, and the leak in t's minute. Not whether the mask was on: the card gives only the Night's first mask-on and
 * last mask-off, so a break between them cannot be told apart from therapy.
 */
export function momentAt(night: TimelineNight, t: number, near: number): Moment {
  const segment = night.watch?.segments.find((s) => Date.parse(s.start) <= t && t < Date.parse(s.end))
  const closest = <R extends { t: string }>(readings: R[]) => {
    let best: R | null = null
    for (const r of readings) {
      const d = Math.abs(Date.parse(r.t) - t)
      if (d <= READING_NEAR_MS && (best === null || d < Math.abs(Date.parse(best.t) - t))) best = r
    }
    return best
  }
  return {
    stage: segment?.stage ?? null,
    events: (night.cpap?.events ?? []).filter((e) => Date.parse(e.start) - near <= t && t <= Date.parse(e.end ?? e.start) + near),
    heartRate: closest(night.heart_rate),
    spo2: closest(night.spo2),
    leak: night.leak.find((p) => Date.parse(p.t) <= t && t < Date.parse(p.t) + 60_000) ?? null,
  }
}
