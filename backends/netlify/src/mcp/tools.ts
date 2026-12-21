// The daily-series core of the MCP tools, ported from mcp-server/health4ai/tools.py: daily
// aggregates per (local day, unit), tiered as the Python tools tier them (raw samples for the last
// 30 days; before that a daily summary where one exists, aggregated from raw otherwise), body mass
// in kg, and the averages the tools report. Function names keep the Python ones (camelCased) and
// return the same keys, shapes and rounding, so a dashboard chart and an AI client asking the
// Python server about the same metric agree. Comments explaining WHY a rule exists live in tools.py.

import type { Queryable } from '../store.ts'
import { Days, addDays, daysBetween } from './days.ts'
import { pyRepr, pyRound, pySum, pyTimestamp, pyTimestampUs } from './py.ts'

export interface ToolContext {
  db: Queryable
  userId: string
  days: Days
}

type Json = Record<string, unknown>

const TABLE = 'healthkit_metrics'
const SUMMARY_TABLE = 'healthkit_daily_summaries'
const RAW_CUTOFF_DAYS = 30
// tools.py RAW_WINDOW_LIMIT: the row ceiling for fetches feeding an aggregate over a raw window.
// Hourly step rows and two sleep trackers outgrow the 500-row default within weeks.
const RAW_WINDOW_LIMIT = 100000

const WEIGHT = 'HKQuantityTypeIdentifierBodyMass'

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

/** A healthkit_metrics row, with timestamps both as Python's str() and in microseconds. */
export interface MetricRow {
  metric_type: string
  value: number | null
  unit: string | null
  source_device: string | null
  started_at: string
  started_us: number
  ended_at: string | null
  ended_us: number | null
  metadata: Json | null
}

/** One (day, unit) aggregate, from raw samples or from a daily summary. */
export interface DailyPoint {
  date: string
  unit: string
  avg_value: number | null
  min_value: number | null
  max_value: number | null
  sum_value: number | null
  sample_count: number
  source: string
}

const METRIC_COLUMNS =
  'metric_type, value, unit, source_device, started_at::text AS started_at, ended_at::text AS ended_at, metadata'

function toMetricRow(r: Record<string, unknown>): MetricRow {
  const started = pyTimestamp(r.started_at as string)
  const ended = r.ended_at ? pyTimestamp(r.ended_at as string) : null
  return {
    metric_type: r.metric_type as string,
    value: r.value as number | null,
    unit: r.unit as string | null,
    source_device: r.source_device as string | null,
    started_at: started,
    started_us: pyTimestampUs(started),
    ended_at: ended,
    ended_us: ended ? pyTimestampUs(ended) : null,
    metadata: r.metadata as Json | null,
  }
}

/** _fetch_metrics: newest first, since an ISO instant, at most `limit` rows. */
async function fetchMetrics(ctx: ToolContext, metricType: string, since: string, limit = 500): Promise<MetricRow[]> {
  if (limit <= 0) return []
  const { rows } = await ctx.db.query(
    `SELECT ${METRIC_COLUMNS} FROM ${TABLE}
      WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3
      ORDER BY started_at DESC LIMIT $4`,
    [ctx.userId, metricType, since, limit],
  )
  return rows.map(toMetricRow)
}

/** _fetch_metrics_range: oldest first, [start, end). */
export async function fetchMetricsRange(ctx: ToolContext, metricType: string, startIso: string, endIso: string): Promise<MetricRow[]> {
  const { rows } = await ctx.db.query(
    `SELECT ${METRIC_COLUMNS} FROM ${TABLE}
      WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3 AND started_at < $4
      ORDER BY started_at ASC`,
    [ctx.userId, metricType, startIso, endIso],
  )
  return rows.map(toMetricRow)
}

const SUMMARY_COLUMNS =
  'summary_date::text AS date, unit, avg_value, min_value, max_value, sum_value, sample_count'

/** _fetch_summaries: daily summaries since a date, newest first. */
async function fetchSummaries(ctx: ToolContext, metricType: string, sinceDate: string, limit = 500): Promise<DailyPoint[]> {
  const { rows } = await ctx.db.query(
    `SELECT ${SUMMARY_COLUMNS} FROM ${SUMMARY_TABLE}
      WHERE user_id = $1 AND metric_type = $2 AND summary_date >= $3
      ORDER BY summary_date DESC LIMIT $4`,
    [ctx.userId, metricType, sinceDate, limit],
  )
  return rows.map(toSummaryPoint)
}

/** _fetch_summaries_range: daily summaries in [start, end], oldest first. */
async function fetchSummariesRange(ctx: ToolContext, metricType: string, startDate: string, endDate: string): Promise<DailyPoint[]> {
  const { rows } = await ctx.db.query(
    `SELECT ${SUMMARY_COLUMNS} FROM ${SUMMARY_TABLE}
      WHERE user_id = $1 AND metric_type = $2 AND summary_date >= $3 AND summary_date <= $4
      ORDER BY summary_date ASC LIMIT 10000`,
    [ctx.userId, metricType, startDate, endDate],
  )
  return rows.map(toSummaryPoint)
}

function toSummaryPoint(r: Record<string, unknown>): DailyPoint {
  return {
    date: r.date as string,
    unit: (r.unit as string | null) || '',
    avg_value: r.avg_value as number | null,
    min_value: r.min_value as number | null,
    max_value: r.max_value as number | null,
    sum_value: r.sum_value as number | null,
    sample_count: r.sample_count as number,
    source: 'summary',
  }
}

/** _fetch_raw_daily_aggregates: per (local day, unit) aggregates computed in SQL. */
async function fetchRawDailyAggregates(ctx: ToolContext, metricType: string, startDate: string, endDate: string): Promise<DailyPoint[]> {
  const [startIso, endIso] = ctx.days.localDayBoundsUtc(startDate, endDate)
  const { rows } = await ctx.db.query<{
    day: string; unit: string; a: number; lo: number; hi: number; s: number; n: number
  }>(
    `SELECT (started_at AT TIME ZONE $1)::date::text AS day, coalesce(unit, '') AS unit,
            avg(value) AS a, min(value) AS lo, max(value) AS hi, sum(value) AS s, count(value)::int AS n
       FROM ${TABLE}
      WHERE user_id = $2 AND metric_type = $3 AND value IS NOT NULL
        AND started_at >= $4 AND started_at < $5
      GROUP BY 1, 2 ORDER BY 1, 2
      LIMIT 10000`,
    [ctx.days.tz, ctx.userId, metricType, startIso, endIso],
  )
  return rows.map((r) => ({
    date: r.day, unit: r.unit, avg_value: pyRound(Number(r.a), 4),
    min_value: Number(r.lo), max_value: Number(r.hi), sum_value: pyRound(Number(r.s), 4),
    sample_count: Number(r.n), source: 'raw',
  }))
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const key = (date: string, unit: string) => `${date}\u0000${unit}`
const byDateUnit = (a: DailyPoint, b: DailyPoint) =>
  a.date < b.date ? -1 : a.date > b.date ? 1 : a.unit < b.unit ? -1 : a.unit > b.unit ? 1 : 0
// Every call site is a builtin sum() in tools.py; its `+=` loops stay plain additions here too.
const sum = pySum
const localDateOf = (ctx: ToolContext, us: number) => ctx.days.localDate(Math.floor(us / 1000))

/** _fill_days_from_raw: older days without a summary are aggregated from raw. */
async function fillDaysFromRaw(ctx: ToolContext, metricType: string, startDate: string, endDate: string,
                               daily: Map<string, DailyPoint>): Promise<void> {
  if (startDate > endDate) return
  const span = daysBetween(startDate, endDate) + 1
  const covered = new Set([...daily.values()].map((p) => p.date).filter((d) => startDate <= d && d <= endDate))
  if (covered.size >= span) return
  for (const d of await fetchRawDailyAggregates(ctx, metricType, startDate, endDate)) {
    if (!covered.has(d.date)) daily.set(key(d.date, d.unit), d)
  }
}

/** _single_unit: keep the unit with the most days (ties: alphabetical), report the rest. */
export function singleUnit(points: DailyPoint[]): [DailyPoint[], Json] {
  const byUnit = new Map<string, DailyPoint[]>()
  for (const p of points) {
    const u = p.unit || ''
    if (!byUnit.has(u)) byUnit.set(u, [])
    byUnit.get(u)!.push(p)
  }
  if (byUnit.size === 0) return [[], { unit: null }]
  let keep = ''
  let best = -1
  for (const u of [...byUnit.keys()].sort()) {
    if (byUnit.get(u)!.length > best) { keep = u; best = byUnit.get(u)!.length }
  }
  const info: Json = { unit: keep }
  if (byUnit.size > 1) {
    info.days_in_other_units = Object.fromEntries([...byUnit].filter(([u]) => u !== keep).map(([u, v]) => [u, v.length]))
    info.note =
      'This metric is stored in more than one unit. Every figure here uses only the ' +
      `unit with the most days (${pyRepr(keep)}); days recorded in other units are counted ` +
      'under days_in_other_units and were never combined with these.'
  }
  return [byUnit.get(keep)!, info]
}

/** _daily_from_raw: (local day, unit) aggregates of raw samples. */
function dailyFromRaw(ctx: ToolContext, rows: MetricRow[]): DailyPoint[] {
  const daily = new Map<string, { date: string; unit: string; vals: number[] }>()
  for (const r of rows) {
    if (r.value === null || r.value === undefined) continue
    const date = localDateOf(ctx, r.started_us)
    const unit = r.unit || ''
    const k = key(date, unit)
    if (!daily.has(k)) daily.set(k, { date, unit, vals: [] })
    daily.get(k)!.vals.push(r.value)
  }
  return [...daily.values()]
    .map(({ date, unit, vals }) => ({
      date, unit,
      avg_value: pyRound(sum(vals) / vals.length, 4),
      min_value: Math.min(...vals),
      max_value: Math.max(...vals),
      sum_value: pyRound(sum(vals), 4),
      sample_count: vals.length,
      source: 'raw',
    }))
    .sort(byDateUnit)
}

/** _get_tiered_daily: a daily series over `days`, raw for the last 30 days, tiered before. */
export async function getTieredDaily(ctx: ToolContext, metricType: string, days: number): Promise<DailyPoint[]> {
  const today = ctx.days.today()
  const cutoff = addDays(today, -RAW_CUTOFF_DAYS)
  const windowStart = addDays(today, -days)

  const rawSince = windowStart > cutoff ? windowStart : cutoff
  const rawRows = await fetchMetrics(ctx, metricType, ctx.days.localDayBoundsUtc(rawSince, rawSince)[0], RAW_WINDOW_LIMIT)
  const daily = new Map<string, DailyPoint>()
  for (const d of dailyFromRaw(ctx, rawRows)) if (d.date >= cutoff) daily.set(key(d.date, d.unit), d)

  if (days > RAW_CUTOFF_DAYS) {
    for (const s of await fetchSummaries(ctx, metricType, windowStart, 10000)) {
      if (s.date < cutoff) daily.set(key(s.date, s.unit), s)
    }
    await fillDaysFromRaw(ctx, metricType, windowStart, addDays(cutoff, -1), daily)
  }
  return inKg(metricType, [...daily.values()].sort(byDateUnit))
}

/** _weighted_mean: sum(sum_value) / sum(sample_count), for rate/level metrics. */
export function weightedMean(points: DailyPoint[]): number | null {
  const totalSum = sum(points.filter((p) => p.sum_value !== null && p.sum_value !== undefined).map((p) => p.sum_value!))
  const totalN = sum(points.filter((p) => p.sample_count).map((p) => p.sample_count))
  return totalN ? pyRound(totalSum / totalN, 2) : null
}

/** _daily_total_avg: mean of daily totals, for cumulative metrics. */
export function dailyTotalAvg(points: DailyPoint[]): number | null {
  const totals = points.filter((p) => p.sum_value !== null && p.sum_value !== undefined).map((p) => p.sum_value!)
  return totals.length ? pyRound(sum(totals) / totals.length, 1) : null
}

/** _daily_series_for_range: a daily series over [startDate, endDate], tiered like getTieredDaily. */
export async function dailySeriesForRange(ctx: ToolContext, metricType: string, startDate: string, endDate: string): Promise<DailyPoint[]> {
  const cutoff = addDays(ctx.days.today(), -RAW_CUTOFF_DAYS)
  const daily = new Map<string, DailyPoint>()

  // String comparisons, as in tools.py.
  const dayBeforeCutoff = addDays(cutoff, -1)
  const olderEnd = endDate < dayBeforeCutoff ? endDate : dayBeforeCutoff
  if (startDate <= olderEnd) {
    for (const s of await fetchSummariesRange(ctx, metricType, startDate, olderEnd)) daily.set(key(s.date, s.unit), s)
    await fillDaysFromRaw(ctx, metricType, startDate, olderEnd, daily)
  }

  const rawStart = startDate > cutoff ? startDate : cutoff
  if (rawStart <= endDate) {
    const [startIso, endIso] = ctx.days.localDayBoundsUtc(rawStart, endDate)
    for (const d of dailyFromRaw(ctx, await fetchMetricsRange(ctx, metricType, startIso, endIso))) daily.set(key(d.date, d.unit), d)
  }
  return inKg(metricType, [...daily.values()].sort(byDateUnit))
}


// HKUnit unit strings the app can write for body mass, to kilograms (1 lb = 0.45359237 kg exactly).
export const KG_PER_UNIT: Record<string, number> = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125, st: 6.35029318 }

/** _kg_factor: from a body-mass unit to kg; no unit means kg, the unit the app writes. */
function kgFactor(unit: string | null): number | null {
  const u = (unit || 'kg').trim()
  return Object.hasOwn(KG_PER_UNIT, u) ? KG_PER_UNIT[u] : null
}

/**
 * _in_kg: body-mass daily points in kg, two units on one date made one day weighted by readings
 * (a point whose total cannot be known stays its own); a unit not listed stays, so singleUnit
 * keeps it apart. Other metrics are unchanged.
 */
function inKg(metricType: string, points: DailyPoint[]): DailyPoint[] {
  if (metricType !== WEIGHT) return points
  const total = (p: DailyPoint) =>
    p.sum_value !== null ? p.sum_value : p.avg_value !== null && p.sample_count ? p.avg_value * p.sample_count : null
  const out: DailyPoint[] = []
  const byDate = new Map<string, DailyPoint>()
  for (const p of points) {
    const factor = kgFactor(p.unit)
    if (factor === null) {
      out.push(p)
      continue
    }
    const conv = (v: number | null) => (v === null || factor === 1 ? v : pyRound(v * factor, 2))
    const kg: DailyPoint = {
      ...p, unit: 'kg',
      avg_value: conv(p.avg_value), min_value: conv(p.min_value), max_value: conv(p.max_value), sum_value: conv(p.sum_value),
    }
    const same = byDate.get(kg.date)
    const a = same ? total(same) : null, b = same ? total(kg) : null
    if (!same || a === null || b === null || !(same.sample_count && kg.sample_count)) {
      if (!same) byDate.set(kg.date, kg)
      out.push(kg)
      continue
    }
    const n = same.sample_count + kg.sample_count
    same.sum_value = pyRound(a + b, 2)
    same.sample_count = n
    same.avg_value = pyRound(same.sum_value / n, 2)
    const lows = [same.min_value, kg.min_value].filter((v): v is number => v !== null)
    const highs = [same.max_value, kg.max_value].filter((v): v is number => v !== null)
    same.min_value = lows.length ? Math.min(...lows) : null
    same.max_value = highs.length ? Math.max(...highs) : null
  }
  return out
}
