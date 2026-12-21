// The dashboard's trend charts: every series for one Person over 7, 30, 90 or 365 days or a custom
// range of dates, in one response. Built from the same daily-series code as the MCP tools (tiering,
// unit handling, kg, rounding), so the dashboard and an AI client asking mcp-server about the same
// metric agree. Stand hours, which no MCP tool reports, are counted here from raw rows. So is
// sleeping wrist temperature, dated by Night (the noon rule), where query_metric dates a reading by
// the local day it starts.

import { json } from './http.ts'
import { addDays, daysBetween, Days, isPaddedIsoDate, MAX_RANGE_DATES } from './mcp/days.ts'
import { pgTimestampMs, pyRound } from './mcp/py.ts'
import {
  dailySeriesForRange, dailyTotalAvg, fetchMetricsRange, getTieredDaily, singleUnit, weightedMean,
  type DailyPoint, type ToolContext,
} from './mcp/tools.ts'
import { personForDeviceKey, type Queryable } from './store.ts'

export const DASHBOARD_DAYS = [7, 30, 90, 365]

/**
 * What the dashboard shows. A preset (`days`) is counted exactly as the MCP tools count their last
 * `days` days, with no end; a custom range covers its local dates `from` to `to` whole, ending at
 * `end`. Every chart counts from midnight on `from`.
 */
export interface Period {
  days: number | null
  from: string
  to: string
  end: string | null
}

/**
 * The period a request asks for: `days` (one of DASHBOARD_DAYS, 30 when absent) or `from` and `to`
 * (YYYY-MM-DD local dates, at most MAX_RANGE_DATES of them, none after today). A string is the
 * reason it is refused.
 */
export function parsePeriod(params: URLSearchParams, local: Days): Period | string {
  const from = params.get('from'), to = params.get('to')
  const today = local.today()
  if (from === null && to === null) {
    const days = Number(params.get('days') ?? 30)
    if (!DASHBOARD_DAYS.includes(days)) return `days must be one of ${DASHBOARD_DAYS.join(', ')}`
    return { days, from: addDays(today, -days), to: today, end: null }
  }
  if (params.has('days')) return 'Ask for days or for from and to, not both'
  if (from === null || to === null || !isPaddedIsoDate(from) || !isPaddedIsoDate(to)) return 'from and to must both be dates: YYYY-MM-DD'
  if (from > to) return 'from must not be after to'
  if (to > today) return 'to must not be after today'
  if (daysBetween(from, to) + 1 > MAX_RANGE_DATES) return `A range may span at most ${MAX_RANGE_DATES} days`
  return { days: null, from, to, end: local.localDayBoundsUtc(from, to)[1] }
}

/**
 * The first date the Person's data shows on, from any Sample or Daily summary, or null when there is
 * none: the page's custom range starts no earlier. A sleep Sample counts by the noon rule, so sleep
 * that began after midnight shows on its Night, the evening before; any other Sample by its local date.
 */
export async function firstDataDate(ctx: ToolContext): Promise<string | null> {
  const { rows } = await ctx.db.query<{ sleep: string | null; other: string | null; summary: string | null }>(
    `SELECT (SELECT min(started_at)::text FROM healthkit_metrics WHERE user_id = $1 AND metric_type = $2) AS sleep,
            (SELECT min(started_at)::text FROM healthkit_metrics WHERE user_id = $1 AND metric_type <> $2) AS other,
            (SELECT min(summary_date)::text FROM healthkit_daily_summaries WHERE user_id = $1) AS summary`,
    [ctx.userId, SLEEP],
  )
  const { sleep, other, summary } = rows[0]
  const dates = [
    sleep === null ? null : ctx.days.sleepNightKey(pgTimestampMs(sleep)),
    other === null ? null : ctx.days.localDate(pgTimestampMs(other)),
    summary,
  ].filter((d) => d !== null)
  return dates.length ? dates.sort()[0] : null
}

/** A daily series over the period, tiered as the MCP tools tier it. */
function periodDaily(ctx: ToolContext, period: Period, metricType: string): Promise<DailyPoint[]> {
  return period.days !== null ? getTieredDaily(ctx, metricType, period.days) : dailySeriesForRange(ctx, metricType, period.from, period.to)
}

type Point = [date: string, value: number]

export interface Series {
  key: string
  title: string
  unit: string
  chart: 'bars' | 'line'
  /** What one point covers: a day, or a week starting on its date. */
  per: 'day' | 'week'
  points: Point[]
  average: number | null
  /** Why there are no points, for the person reading the page. */
  note?: string
}

const STEPS = 'HKQuantityTypeIdentifierStepCount'
const HRV = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
const RESTING_HR = 'HKQuantityTypeIdentifierRestingHeartRate'
const WEIGHT = 'HKQuantityTypeIdentifierBodyMass'
const WORKOUT = 'HKWorkoutTypeIdentifier'
const STAND = 'HKQuantityTypeIdentifierAppleStandTime'
const WRIST_TEMP = 'HKQuantityTypeIdentifierAppleSleepingWristTemperature'
const SLEEP = 'HKCategoryTypeIdentifierSleepAnalysis'

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)

/** Metrics only an Apple Watch (or a similar wearable) records. */
const WATCH_ONLY = new Set([STAND, HRV, RESTING_HR, WRIST_TEMP])
/**
 * Metrics the app sends only with its "All supported Health data" choice, not with "Core activity,
 * sleep & recovery" (HealthKitManager.essentialSampleTypes in the iOS app).
 */
const NOT_ESSENTIAL = new Set([STAND, WEIGHT, WRIST_TEMP])
const ALL_DATA = '“All supported Health data”'
const NO_DATA_YET = 'No Health data has arrived yet. The first import from the iPhone may still be running.'
const ENABLE_IT = 'check that it is turned on for health4ai in Settings → Privacy & Security → Health.'

/**
 * Why a chart has no points, worded for the person reading the page (the MCP tools' absence notes
 * are written for an AI client): nothing at all has arrived yet, this metric never has, or it has
 * but not in this period.
 */
async function noteFor(ctx: ToolContext, metricType: string, title: string, points: Point[]): Promise<string | undefined> {
  if (points.length) return undefined
  const { rows } = await ctx.db.query<{ ever: boolean; has_any: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM healthkit_metrics WHERE user_id = $1 AND metric_type = $2)
              OR EXISTS (SELECT 1 FROM healthkit_daily_summaries WHERE user_id = $1 AND metric_type = $2) AS ever,
            EXISTS (SELECT 1 FROM healthkit_metrics WHERE user_id = $1)
              OR EXISTS (SELECT 1 FROM healthkit_daily_summaries WHERE user_id = $1) AS has_any`,
    [ctx.userId, metricType],
  )
  const { ever, has_any } = rows[0]
  if (ever) return 'Nothing recorded in this period.'
  if (!has_any) return NO_DATA_YET
  const what = title.toLowerCase()
  const watch = WATCH_ONLY.has(metricType) ? ' It comes from an Apple Watch.' : ''
  return NOT_ESSENTIAL.has(metricType)
    ? `Nothing has arrived for ${what} yet.${watch} The app sends it only when its Health data choice is ${ALL_DATA}; if it is, ${ENABLE_IT}`
    : watch
      ? `Nothing has arrived for ${what} yet.${watch} If you wear one, ${ENABLE_IT}`
      : `Nothing has arrived for ${what} yet. Please ${ENABLE_IT}`
}

async function dailySeries(ctx: ToolContext, period: Period, metricType: string, key: string, title: string, unit: string,
                           chart: Series['chart'], value: (p: DailyPoint) => number | null,
                           average: (points: DailyPoint[]) => number | null): Promise<Series> {
  const [daily] = singleUnit(await periodDaily(ctx, period, metricType))
  const points: Point[] = []
  for (const p of daily) {
    const v = value(p)
    if (v !== null) points.push([p.date, v])
  }
  return { key, title, unit, chart, per: 'day', points, average: average(daily), note: await noteFor(ctx, metricType, title, points) }
}

/**
 * Body mass in kg per day: the daily series is in kg whatever unit each day was stored in (no unit
 * means kg, as the coaching brief reads it); days in a unit with no factor are left out.
 */
async function weightSeries(ctx: ToolContext, period: Period): Promise<Series> {
  const byDate = new Map<string, number>()
  for (const p of await periodDaily(ctx, period, WEIGHT)) {
    if (p.unit === 'kg' && p.avg_value !== null && !byDate.has(p.date)) byDate.set(p.date, pyRound(p.avg_value, 2))
  }
  const points = [...byDate]
  const avg = mean(points.map(([, kg]) => kg))
  // A line, not bars: weight is entered now and then, and the line joins the days it was.
  return { key: 'weight', title: 'Weight', unit: 'kg', chart: 'line', per: 'day', points,
    average: avg === null ? null : pyRound(avg, 2), note: await noteFor(ctx, WEIGHT, 'Weight', points) }
}

/**
 * Workouts per week (weeks start on Sunday, local dates), every week in the window, zeros included.
 * Counted from every workout that starts on the period's dates (the first one from midnight, as
 * the other charts count it), with no row cap; the average is over the
 * period's length in weeks (a preset's days, a range's dates), so the partial weeks at either end
 * do not drag it down.
 */
async function workoutSeries(ctx: ToolContext, period: Period): Promise<Series> {
  const sunday = (date: string) => addDays(date, -new Date(`${date}T12:00:00Z`).getUTCDay())
  const { rows } = await ctx.db.query<{ started_at: string }>(
    `SELECT started_at::text AS started_at FROM healthkit_metrics
      WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3 AND ($4::timestamptz IS NULL OR started_at < $4)`,
    [ctx.userId, WORKOUT, ctx.days.localDayBoundsUtc(period.from, period.to)[0], period.end],
  )
  const base = { key: 'workouts', title: 'Workouts', unit: 'per week', chart: 'bars' as const, per: 'week' as const }
  if (!rows.length) return { ...base, points: [], average: null, note: await noteFor(ctx, WORKOUT, base.title, []) }
  const counts = new Map<string, number>()
  for (let week = sunday(period.from); week <= period.to; week = addDays(week, 7)) counts.set(week, 0)
  for (const r of rows) {
    const week = sunday(ctx.days.localDate(pgTimestampMs(r.started_at)))
    if (counts.has(week)) counts.set(week, counts.get(week)! + 1)
  }
  // The workouts were counted over every date from `from` to `to`: a preset of 7 days has 8.
  const dates = daysBetween(period.from, period.to) + 1
  return { ...base, points: [...counts], average: pyRound(rows.length / (dates / 7), 1) }
}

/**
 * Stand hours per day: the local clock hours with at least one minute of stand time, as near to the
 * Stand ring's count as the stored data comes (the phone sends minutes of stand time per hour, not
 * the ring's hours). Read from raw rows only, never Daily summaries: a summary holds the day's
 * minutes, not the hours they fell in (and this backend never writes summaries). Only minutes
 * count (unit "min"); every day with any stand time is a point, 0 when no hour reached a minute, and
 * the average is over those days.
 */
async function standSeries(ctx: ToolContext, period: Period): Promise<Series> {
  const [since] = ctx.days.localDayBoundsUtc(period.from, period.to)
  const { rows } = await ctx.db.query<{ date: string; hours: number }>(
    `SELECT hour::date::text AS date, (count(*) FILTER (WHERE minutes >= 1))::int AS hours
       FROM (SELECT date_trunc('hour', started_at AT TIME ZONE $4) AS hour, sum(value) AS minutes
               FROM healthkit_metrics
              WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3 AND ($5::timestamptz IS NULL OR started_at < $5)
                AND unit = 'min' AND value IS NOT NULL
              GROUP BY 1) per_hour
      GROUP BY 1 ORDER BY 1`,
    [ctx.userId, STAND, since, ctx.days.tz, period.end],
  )
  const points: Point[] = rows.map((r) => [r.date, Number(r.hours)])
  const avg = mean(points.map(([, hours]) => hours))
  return { key: 'stand', title: 'Stand hours', unit: 'hours', chart: 'bars', per: 'day', points,
    average: avg === null ? null : pyRound(avg, 1), note: await noteFor(ctx, STAND, 'Stand hours', points) }
}

/** A temperature in °C from the units it arrives in: the app sends degC, an export.xml import keeps degF. */
const TO_CELSIUS: Record<string, (v: number) => number> = { degC: (v) => v, degF: (v) => ((v - 32) * 5) / 9 }

/**
 * Sleeping wrist temperature per Night, °C, from raw rows: the Watch records one reading per
 * sleep, and a reading is dated by its Night (the noon rule), so sleep that starts after midnight
 * lands on the evening before. Readings in a unit with no conversion are left out; a Night with
 * more than one reading shows their mean.
 */
async function wristTempSeries(ctx: ToolContext, period: Period): Promise<Series> {
  // Through the end of the day after `to`, which covers the last Night (it ends at noon that day);
  // readings outside the period's Nights are dropped below.
  const [since, until] = ctx.days.localDayBoundsUtc(period.from, addDays(period.to, 1))
  const byNight = new Map<string, number[]>()
  for (const r of await fetchMetricsRange(ctx, WRIST_TEMP, since, until)) {
    const toC = TO_CELSIUS[r.unit ?? '']
    if (!toC || r.value === null) continue
    const night = ctx.days.sleepNightKey(Math.floor(r.started_us / 1000))
    if (night < period.from || night > period.to) continue
    if (!byNight.has(night)) byNight.set(night, [])
    byNight.get(night)!.push(toC(r.value))
  }
  // Rows come oldest first and a later reading never has an earlier Night, so the Nights are in order.
  const points: Point[] = [...byNight].map(([night, vals]) => [night, pyRound(mean(vals)!, 2)])
  const avg = mean(points.map(([, c]) => c))
  return { key: 'wrist_temp', title: 'Wrist temperature', unit: '°C', chart: 'line', per: 'day', points,
    average: avg === null ? null : pyRound(avg, 2), note: await noteFor(ctx, WRIST_TEMP, 'Wrist temperature', points) }
}

export async function dashboardSeries(ctx: ToolContext, period: Period): Promise<Series[]> {
  const [steps, stand, hrv, restingHr, wristTemp, weight, workouts] = await Promise.all([
    dailySeries(ctx, period, STEPS, 'steps', 'Steps', 'steps', 'bars', (p) => (p.sum_value === null ? null : pyRound(p.sum_value, 0)),
      (pts) => { const a = dailyTotalAvg(pts); return a === null ? null : pyRound(a, 0) }),
    standSeries(ctx, period),
    dailySeries(ctx, period, HRV, 'hrv', 'Heart rate variability', 'ms', 'line',
      (p) => (p.avg_value === null ? null : pyRound(p.avg_value, 1)), weightedMean),
    dailySeries(ctx, period, RESTING_HR, 'resting_hr', 'Resting heart rate', 'bpm', 'line',
      (p) => (p.avg_value === null ? null : pyRound(p.avg_value, 1)), weightedMean),
    wristTempSeries(ctx, period),
    weightSeries(ctx, period),
    workoutSeries(ctx, period),
  ])
  return [steps, stand, hrv, restingHr, wristTemp, weight, workouts]
}


/**
 * GET /api/dashboard?days=7|30|90|365 (or from=YYYY-MM-DD&to=YYYY-MM-DD) with
 * `Authorization: Bearer <read key>` -> { days, from, to, first_date, time_zone,
 * series: Series[] } for the Person the key belongs to. Only a read Device key opens it: a write
 * key, a revoked key and the setup secret are all refused with 401. `tz` is HEALTH4AI_TZ, the zone
 * that mcp-server dates days in.
 */
export async function handleDashboard(req: Request, getDb: () => Queryable, tz = 'UTC'): Promise<Response> {
  if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405)
  const auth = req.headers.get('Authorization')
  if (!auth?.startsWith('Bearer ')) return json({ error: 'Missing Authorization header' }, 401)
  const db = getDb()
  const userId = await personForDeviceKey(db, auth.slice(7), 'read')
  if (!userId) return json({ error: 'This is not an active read key for this site' }, 401)
  let local: Days
  try {
    local = new Days(tz)
  } catch (err) {
    // A configuration mistake, not a secret: say which variable is wrong instead of a bare 500.
    return json({ error: (err as Error).message }, 500)
  }
  const period = parsePeriod(new URL(req.url).searchParams, local)
  if (typeof period === 'string') return json({ error: period }, 400)
  const ctx = { db, userId, days: local }
  const [series, first] = await Promise.all([dashboardSeries(ctx, period), firstDataDate(ctx)])
  const response = json({ days: period.days, from: period.from, to: period.to, first_date: first, time_zone: tz, series })
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}
