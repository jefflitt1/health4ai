// MCP tool implementations, ported from mcp-server/health4ai/tools.py. Function names keep the
// Python ones (camelCased) and return the same keys, shapes and rounding, so the Python server's
// output on the same database is the reference for these. Comments explaining WHY a rule exists
// live in tools.py; they are summarised here and not repeated in full.

import type { Queryable } from '../store.ts'
import { Days, addDays, daysBetween, isIsoDate } from './days.ts'
import { pyIsoformatUtc, pyRepr, pyRound, pySum, pyTimestamp, pyTimestampUs } from './py.ts'

export interface ToolContext {
  db: Queryable
  userId: string
  days: Days
}

type Json = Record<string, unknown>

const TABLE = 'healthkit_metrics'
const SUMMARY_TABLE = 'healthkit_daily_summaries'
const RAW_CUTOFF_DAYS = 30
const MAX_DAYS = 1825
const MAX_MONTHS = 120
const MAX_LIMIT = 1000
// tools.py RAW_WINDOW_LIMIT: the row ceiling for fetches feeding an aggregate over a raw window.
// Hourly step rows and two sleep trackers outgrow the 500-row default within weeks.
const RAW_WINDOW_LIMIT = 100000

const STEPS = 'HKQuantityTypeIdentifierStepCount'
const HEART_RATE = 'HKQuantityTypeIdentifierHeartRate'
const HRV = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
const RESTING_HR = 'HKQuantityTypeIdentifierRestingHeartRate'
const VO2MAX = 'HKQuantityTypeIdentifierVO2Max'
const ACTIVE_ENERGY = 'HKQuantityTypeIdentifierActiveEnergyBurned'
const SLEEP = 'HKCategoryTypeIdentifierSleepAnalysis'
const WEIGHT = 'HKQuantityTypeIdentifierBodyMass'
const WORKOUT = 'HKWorkoutTypeIdentifier'
const DISTANCE_WALKING = 'HKQuantityTypeIdentifierDistanceWalkingRunning'

// See tools.py for why each set holds what it does: iPhone-intrinsic metrics cannot be empty
// all-time for an iPhone user; wearable metrics need a watch or ring to exist at all.
const IPHONE_INTRINSIC_METRICS = new Set([STEPS, DISTANCE_WALKING])
const WEARABLE_METRICS = new Set([HEART_RATE, ACTIVE_ENERGY])
const WEARABLE_EVIDENCE_METRICS = [
  HRV, RESTING_HR,
  'HKQuantityTypeIdentifierWalkingHeartRateAverage',
  'HKQuantityTypeIdentifierOxygenSaturation',
  'HKQuantityTypeIdentifierRespiratoryRate',
]
const ALWAYS_EXPECTED_METRICS = new Set([...IPHONE_INTRINSIC_METRICS, ...WEARABLE_METRICS])
const CUMULATIVE_METRICS = new Set([
  STEPS, ACTIVE_ENERGY, DISTANCE_WALKING,
  'HKQuantityTypeIdentifierDistanceCycling',
  'HKQuantityTypeIdentifierBasalEnergyBurned',
  'HKQuantityTypeIdentifierAppleExerciseTime',
  'HKQuantityTypeIdentifierFlightsClimbed',
])

// HKCategoryValueSleepAnalysis 3/4/5 are the true sleep stages.
const SLEEP_STAGE_NAMES: Record<number, string> = { 3: 'core', 4: 'deep', 5: 'rem' }
const SLEEP_AWAKE = 2 // HKCategoryValueSleepAnalysis.awake
const SLEEP_SOURCE_PRIORITY = ['oura', 'apple watch', 'whoop', 'garmin', 'withings']
const SLEEP_SEGMENT_DAYS = 7 // get_sleep lists stage segments for nights that ended this many days back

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

function clampDays(days: number): number {
  if (!Number.isFinite(days)) return 1
  return Math.max(1, Math.min(Math.trunc(days), MAX_DAYS))
}

function clampLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 1
  return Math.max(1, Math.min(Math.trunc(limit), MAX_LIMIT))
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

/** _fetch_metrics_snapshot: every metric for one local day. */
async function fetchMetricsSnapshot(ctx: ToolContext, dayStart: string, dayEnd: string, limit = 1000): Promise<MetricRow[]> {
  const { rows } = await ctx.db.query(
    `SELECT ${METRIC_COLUMNS} FROM ${TABLE}
      WHERE user_id = $1 AND started_at >= $2 AND started_at < $3
      ORDER BY metric_type ASC, started_at ASC LIMIT $4`,
    [ctx.userId, dayStart, dayEnd, limit],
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

/**
 * _count_sleep_rows: (all sleep rows, rows whose metadata mentions sleep) since an instant, counted
 * in SQL. Counted, not fetched: two sleep trackers write ~140 stage rows a night, so a long window
 * would pass any row cap and the count would stop at it.
 */
async function countSleepRows(ctx: ToolContext, since: string): Promise<[number, number]> {
  const { rows } = await ctx.db.query<{ total: number; stages: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE lower(metadata::text) LIKE '%sleep%')::int AS stages
       FROM ${TABLE} WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3`,
    [ctx.userId, SLEEP, since],
  )
  return [Number(rows[0].total), Number(rows[0].stages)]
}

/**
 * _count_workouts: (workout count, distinct workout types) since an instant, counted in SQL. A
 * workout without a workout_type key counts as "unknown".
 */
async function countWorkouts(ctx: ToolContext, since: string): Promise<[number, string[]]> {
  const { rows } = await ctx.db.query<{ n: number; types: string[] | null }>(
    `SELECT count(*)::int AS n,
            array_agg(DISTINCT CASE WHEN metadata ? 'workout_type' THEN metadata->>'workout_type' ELSE 'unknown' END) AS types
       FROM ${TABLE} WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3`,
    [ctx.userId, WORKOUT, since],
  )
  return [Number(rows[0].n), rows[0].types ?? []]
}

type Highlight = { sum_value: number | null; first_value: number | null; first_unit: string | null }

/**
 * _fetch_snapshot_highlights: the five daily highlights, independent of the capped all-metrics
 * listing. Body mass takes the first reading in a unit KG_PER_UNIT lists, converted to kg.
 */
async function fetchSnapshotHighlights(ctx: ToolContext, dayStart: string, dayEnd: string): Promise<Map<string, Highlight>> {
  const { rows } = await ctx.db.query<{ metric_type: string; sum_value: number | null; first_value: number | null; first_unit: string | null }>(
    `SELECT metric_type, SUM(value) AS sum_value,
            (array_agg(value ORDER BY started_at ASC))[1] AS first_value,
            (array_agg(unit ORDER BY started_at ASC))[1] AS first_unit
       FROM ${TABLE}
      WHERE user_id = $1 AND started_at >= $2 AND started_at < $3
        AND metric_type = ANY($4) AND value IS NOT NULL
        AND (metric_type <> $5 OR BTRIM(COALESCE(NULLIF(unit, ''), 'kg')) = ANY($6))
      GROUP BY metric_type`,
    [ctx.userId, dayStart, dayEnd, [STEPS, ACTIVE_ENERGY, RESTING_HR, HRV, WEIGHT], WEIGHT, Object.keys(KG_PER_UNIT)],
  )
  const out = new Map<string, Highlight>()
  for (const r of rows) {
    const h: Highlight = {
      sum_value: r.sum_value === null ? null : Number(r.sum_value),
      first_value: r.first_value === null ? null : Number(r.first_value),
      first_unit: r.first_unit,
    }
    if (r.metric_type === WEIGHT && h.first_value !== null) {
      const factor = kgFactor(h.first_unit)!
      h.first_value = factor === 1 ? h.first_value : pyRound(h.first_value * factor, 2)
    }
    out.set(r.metric_type, h)
  }
  return out
}

/** _newest_started_at_since: the newest sample of a metric since an instant, whatever its value. */
async function newestStartedAtSince(ctx: ToolContext, metricType: string, since: string): Promise<string | null> {
  const { rows } = await ctx.db.query<{ newest: string | null }>(
    `SELECT max(started_at)::text AS newest FROM ${TABLE} WHERE user_id = $1 AND metric_type = $2 AND started_at >= $3`,
    [ctx.userId, metricType, since],
  )
  return rows[0].newest ? pyTimestamp(rows[0].newest) : null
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

/** _tier_status */
function tierStatus(points: DailyPoint[]): Json {
  const served: Record<string, number> = { summary: 0, raw: 0 }
  for (const p of points) served[p.source ?? 'raw'] = (served[p.source ?? 'raw'] ?? 0) + 1
  return {
    days_served_by: served,
    note: `Days older than ${RAW_CUTOFF_DAYS} days come from healthkit_daily_summaries ` +
      'where a summary exists and are aggregated from raw samples otherwise; no ' +
      'day is counted from both tiers.',
  }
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

/** _percentile: linear interpolation over pre-sorted values. */
function percentile(sortedVals: number[], p: number): number {
  const n = sortedVals.length
  if (n === 0) return 0
  const idx = (p / 100) * (n - 1)
  const lo = Math.trunc(idx)
  const hi = Math.min(lo + 1, n - 1)
  return pyRound(sortedVals[lo] + (idx - lo) * (sortedVals[hi] - sortedVals[lo]), 2)
}

/** dict.get(key, default): the default only when the key is absent, as in Python. */
function metaGet(meta: Json | null, k: string, dflt: unknown = null): unknown {
  return meta && Object.prototype.hasOwnProperty.call(meta, k) ? meta[k] : dflt
}

// ---------------------------------------------------------------------------
// Absence notes
// ---------------------------------------------------------------------------

/** _absence_facts: three EXISTS checks in one statement. */
async function absenceFacts(ctx: ToolContext, metricType: string) {
  const { rows } = await ctx.db.query<{ a: boolean; b: boolean; c: boolean }>(
    `SELECT
       EXISTS (SELECT 1 FROM ${TABLE} WHERE user_id = $1 AND metric_type = $2)
       OR EXISTS (SELECT 1 FROM ${SUMMARY_TABLE} WHERE user_id = $1 AND metric_type = $2) AS a,
       EXISTS (SELECT 1 FROM ${TABLE} WHERE user_id = $1) AS b,
       EXISTS (SELECT 1 FROM ${TABLE} WHERE user_id = $1 AND metric_type = ANY($3::text[])) AS c`,
    [ctx.userId, metricType, WEARABLE_EVIDENCE_METRICS],
  )
  return { has_this_metric: Boolean(rows[0].a), has_any_data: Boolean(rows[0].b), has_wearable: Boolean(rows[0].c) }
}

/** _absence_note: explain a zero result without ever asserting a denied permission unproven. */
export async function absenceNote(ctx: ToolContext, metricType: string, count: number): Promise<Json | null> {
  if (count) return null

  if (!ALWAYS_EXPECTED_METRICS.has(metricType)) {
    return {
      status: 'empty_window',
      guidance:
        'No samples in this window. That may be genuine (this metric is not ' +
        'recorded continuously). Do not assert the underlying activity was zero ' +
        'without corroboration.',
    }
  }

  let facts
  try {
    facts = await absenceFacts(ctx, metricType)
  } catch (err) {
    // Fail toward the mild note, as tools.py does, but leave a trace of why.
    console.error('absence facts failed', { name: (err as Error)?.name, code: (err as { code?: string })?.code })
    return {
      status: 'empty_window',
      guidance:
        'No samples in this window, and the follow-up check could not run. ' +
        'Report only that this window is empty; do not infer a cause.',
    }
  }

  if (facts.has_this_metric) {
    return {
      status: 'empty_window',
      guidance:
        'No samples in this window, but this metric has data at other times, so ' +
        'the pipeline works. Treat it as a gap in this window, not as a zero.',
    }
  }
  if (!facts.has_any_data) {
    return {
      status: 'no_data_yet',
      guidance:
        'This account has no health data of any kind yet, so the first import ' +
        'has probably not finished. Say that setup looks incomplete. Do NOT ' +
        'suggest a permission problem, and do not report any value as zero.',
    }
  }
  if (WEARABLE_METRICS.has(metricType) && !facts.has_wearable) {
    return {
      status: 'no_recording_device',
      guidance:
        `${metricType} needs a wearable -- the iPhone has no heart-rate sensor ` +
        'and does not record active energy on its own. Nothing in this account ' +
        'looks like it came from a watch or ring, so the likeliest explanation ' +
        'is simply that no paired device records this. Ask before asserting ' +
        'either that, or a permission problem. Do not report a zero.',
    }
  }
  return {
    status: 'never_recorded',
    likely_cause: 'permission_not_granted',
    guidance:
      `${metricType} has never produced a sample for this user, although other ` +
      'data has synced and a device that records it appears to be present. The ' +
      'likeliest explanation is that this type is switched off for health4ai in ' +
      'the Apple Health app (Sharing -> Apps). HealthKit reports a denied read as ' +
      'an empty result, so neither the app nor this server can confirm it any ' +
      'other way. Do NOT tell the user this value is zero or that they were ' +
      'inactive. Suggest checking that the metric is shared, then re-running the ' +
      'import.',
  }
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

export async function getHealthSummary(ctx: ToolContext, daysArg = 7): Promise<Json> {
  const days = clampDays(daysArg)
  const since = ctx.days.since(days)

  const [[sleepTotal, sleepStageCount], [workoutCount, workoutTypes]] = await Promise.all([
    countSleepRows(ctx, since),
    countWorkouts(ctx, since),
  ])

  const avg = (rows: MetricRow[]) => {
    const vals = rows.filter((r) => r.value !== null).map((r) => r.value!)
    return vals.length ? pyRound(sum(vals) / vals.length, 1) : null
  }

  let tier: Json | null
  let stepsPoints: DailyPoint[]
  let stepsUnit: Json
  let hrvAvg: number | null, hrvLatest: number | null, hrvReadings: number
  let rhrAvg: number | null, rhrLatest: number | null
  if (days > RAW_CUTOFF_DAYS) {
    const [steps, hrv, rhr] = await Promise.all([
      getTieredDaily(ctx, STEPS, days), getTieredDaily(ctx, HRV, days), getTieredDaily(ctx, RESTING_HR, days),
    ])
    ;[stepsPoints, stepsUnit] = singleUnit(steps)
    const [hrvPoints] = singleUnit(hrv)
    const [rhrPoints] = singleUnit(rhr)
    hrvAvg = weightedMean(hrvPoints)
    hrvLatest = hrvPoints.length ? hrvPoints[hrvPoints.length - 1].avg_value : null
    hrvReadings = sum(hrvPoints.map((p) => p.sample_count))
    rhrAvg = weightedMean(rhrPoints)
    rhrLatest = rhrPoints.length ? rhrPoints[rhrPoints.length - 1].avg_value : null
    tier = tierStatus([...stepsPoints, ...hrvPoints, ...rhrPoints])
    tier.note += ' Counts are day-points across steps, HRV and resting HR.'
  } else {
    tier = null
    const [stepRows, hrvRows, restingHrRows] = await Promise.all([
      fetchMetrics(ctx, STEPS, since, RAW_WINDOW_LIMIT),
      fetchMetrics(ctx, HRV, since, RAW_WINDOW_LIMIT),
      fetchMetrics(ctx, RESTING_HR, since, RAW_WINDOW_LIMIT),
    ])
    ;[stepsPoints, stepsUnit] = singleUnit(dailyFromRaw(ctx, stepRows))
    hrvAvg = avg(hrvRows)
    hrvLatest = hrvRows.length ? hrvRows[0].value : null
    hrvReadings = hrvRows.length
    rhrAvg = avg(restingHrRows)
    rhrLatest = restingHrRows.length ? restingHrRows[0].value : null
  }

  const stepsTotal = stepsPoints.length ? pyRound(sum(stepsPoints.map((p) => p.sum_value!)), 0) : null
  const stepsDailyAvg = dailyTotalAvg(stepsPoints)
  const stepsDaysWithData = stepsPoints.length

  const stepsNote = await absenceNote(ctx, STEPS, stepsDaysWithData)

  return {
    period_days: days,
    steps: {
      total: stepsTotal,
      daily_avg: stepsDailyAvg,
      days_with_data: stepsDaysWithData,
      unit: stepsUnit,
      ...(stepsNote ? { data_status: stepsNote } : {}),
    },
    hrv_sdnn_ms: { avg: hrvAvg, latest: hrvLatest, readings: hrvReadings },
    resting_heart_rate_bpm: { avg: rhrAvg, latest: rhrLatest },
    sleep: { total_records: sleepTotal, stage_records: sleepStageCount },
    workouts: { count: workoutCount, types: workoutTypes },
    ...(tier ? { tier } : {}),
    data_as_of: new Date(ctx.days.nowMs()).toISOString(),
  }
}

function sleepSourceRank(device: string): number {
  // Apple Watch device names carry a no-break space (U+00A0).
  const d = (device || '').replaceAll('\u00a0', ' ').toLowerCase()
  const i = SLEEP_SOURCE_PRIORITY.findIndex((name) => d.includes(name))
  return i === -1 ? SLEEP_SOURCE_PRIORITY.length : i
}

/** _sleep_stage_rows_by_night: one trusted source per night, never mixed. */
export function sleepStageRowsByNight(ctx: ToolContext, rows: MetricRow[]): Map<string, [string, MetricRow[]]> {
  return new Map([...sleepRowsByNight(ctx, rows)].map(([night, n]) => [night, [n.source, n.stages]]))
}

/**
 * Each Night's chosen source with its stages and its awake rows, overlaps counted once
 * (withoutOverlaps over both). A Night where no source has stage time left is no Night of sleep.
 */
export function sleepRowsByNight(ctx: ToolContext, rows: MetricRow[]): Map<string, { source: string; stages: MetricRow[]; awake: MetricRow[] }> {
  const byNight = new Map<string, Map<string, MetricRow[]>>()
  // Awake rows (value 2) are not stages, but where one overlaps a stage it is the finer record.
  const awakeBy = new Map<string, MetricRow[]>() // `${night}|${device}`
  for (const row of rows) {
    if (row.value === null || !row.started_at || !row.ended_at) continue
    const device = row.source_device || 'unknown'
    const night = ctx.days.sleepNightKey(Math.floor(row.started_us / 1000))
    if (row.value === SLEEP_AWAKE) {
      const key = `${night}|${device}`
      if (!awakeBy.has(key)) awakeBy.set(key, [])
      awakeBy.get(key)!.push(row)
      continue
    }
    if (!(row.value in SLEEP_STAGE_NAMES)) continue
    if (!byNight.has(night)) byNight.set(night, new Map())
    const devices = byNight.get(night)!
    if (!devices.has(device)) devices.set(device, [])
    devices.get(device)!.push(row)
  }
  const chosen = new Map<string, { source: string; stages: MetricRow[]; awake: MetricRow[] }>()
  for (const [night, byDevice] of byNight) {
    const ranked = [...byDevice.keys()].sort((a, b) => {
      const ra = sleepSourceRank(a), rb = sleepSourceRank(b)
      if (ra !== rb) return ra - rb
      const na = byDevice.get(a)!.length, nb = byDevice.get(b)!.length
      if (na !== nb) return nb - na
      return a < b ? -1 : a > b ? 1 : 0
    })
    // The best-ranked source with stage time left once its awake rows are counted; one whose stages
    // are all covered by awake rows gives way to the next.
    for (const device of ranked) {
      const resolved = withoutOverlaps([...byDevice.get(device)!, ...(awakeBy.get(`${night}|${device}`) ?? [])])
      const stages = resolved.filter((r) => r.value! in SLEEP_STAGE_NAMES)
      if (!stages.length) continue
      chosen.set(night, { source: device, stages, awake: resolved.filter((r) => r.value === SLEEP_AWAKE) })
      break
    }
  }
  return chosen
}

/**
 * One source's sleep rows for a Night with every overlap counted once. A Watch can store a coarse
 * stage and later a finer record of the same span (a Core with an Awake inside it); where rows
 * overlap, the shorter one wins and the longer keeps only the time nobody else covers, split into
 * pieces if it must be. A piece's new edges are the winning row's own timestamps, text included,
 * so every edge is one the source wrote. Rows come back in the order given; if none overlap they
 * come back unchanged.
 */
export function withoutOverlaps(rows: MetricRow[]): MetricRow[] {
  // A row that takes no time, or ends before it starts, covers nothing and must not split a stage.
  const timed = rows.filter((r) => r.ended_us! > r.started_us)
  const byStart = [...timed].sort((a, b) => a.started_us - b.started_us)
  if (byStart.every((r, i) => i === 0 || byStart[i - 1].ended_us! <= r.started_us)) return rows

  type Edge = { us: number; text: string }
  const covered: { from: Edge; to: Edge }[] = []
  const piecesOf = new Map<MetricRow, MetricRow[]>()
  const byLength = [...timed].sort((a, b) => (a.ended_us! - a.started_us) - (b.ended_us! - b.started_us) || a.started_us - b.started_us)
  for (const r of byLength) {
    let pieces = [{ from: { us: r.started_us, text: r.started_at }, to: { us: r.ended_us!, text: r.ended_at! } }]
    for (const c of covered) {
      pieces = pieces.flatMap((p) => {
        if (c.to.us <= p.from.us || c.from.us >= p.to.us) return [p]
        return [
          ...(c.from.us > p.from.us ? [{ from: p.from, to: c.from }] : []),
          ...(c.to.us < p.to.us ? [{ from: c.to, to: p.to }] : []),
        ]
      })
    }
    covered.push(...pieces)
    piecesOf.set(r, pieces.sort((x, y) => x.from.us - y.from.us).map((p) => (p.from.us === r.started_us && p.to.us === r.ended_us ? r
      : { ...r, started_at: p.from.text, started_us: p.from.us, ended_at: p.to.text, ended_us: p.to.us })))
  }
  // In the order the rows came, each in its pieces.
  return timed.flatMap((r) => piecesOf.get(r)!)
}

export async function getSleep(ctx: ToolContext, daysArg = 7): Promise<Json> {
  const days = clampDays(daysArg)
  const sinceUs = Date.parse(ctx.days.since(days)) * 1000
  const segmentsSinceUs = days <= SLEEP_SEGMENT_DAYS ? sinceUs : Date.parse(ctx.days.since(SLEEP_SEGMENT_DAYS)) * 1000
  // Two days further back, so a night that began before the window edge is fetched whole, and a
  // night is kept only if it ends inside the window (tools.py explains why).
  const rows = await fetchMetrics(ctx, SLEEP, ctx.days.since(days + 2), RAW_WINDOW_LIMIT)
  const byNight = sleepStageRowsByNight(ctx, rows)
  const capped = rows.length >= RAW_WINDOW_LIMIT
  if (capped && byNight.size) {
    // At the row cap the oldest fetched night may be missing its earlier stages.
    byNight.delete([...byNight.keys()].sort()[0])
  }

  // A Night dated today has not happened yet: after noon it holds only naps, with tonight's sleep
  // still to come, so it is not a night to list or average.
  const tonight = ctx.days.today()
  const nights: Json[] = []
  const older: Json[] = [] // nights that ended before segmentsSinceUs
  for (const [nightKey, [device, resolvedRows]] of byNight) {
    // Newest first, as the rows are fetched: a stage split by a finer row keeps that order too.
    const stageRows = [...resolvedRows].sort((a, b) => b.started_us - a.started_us)
    const nightEndUs = Math.max(...stageRows.map((r) => r.ended_us!))
    if (nightKey >= tonight || nightEndUs <= sinceUs) continue
    const stages: Record<string, number> = {}
    let totalMinutes = 0
    const segments: Json[] = []
    for (const row of stageRows) {
      const durationMin = pyRound((row.ended_us! - row.started_us) / 1e6 / 60, 1)
      const stage = SLEEP_STAGE_NAMES[row.value!]
      stages[stage] = (stages[stage] ?? 0) + durationMin
      totalMinutes += durationMin
      segments.push({ stage, started_at: row.started_at, ended_at: row.ended_at, duration_minutes: durationMin })
    }
    const night: Json = { date: nightKey, source: device, stages, total_minutes: totalMinutes, segments }
    nights.push(night)
    if (nightEndUs <= segmentsSinceUs) older.push(night)
  }
  // Python's sort is stable; so is Array.prototype.sort.
  nights.sort((a, b) => (a.date as string) < (b.date as string) ? 1 : (a.date as string) > (b.date as string) ? -1 : 0)

  const totalHours = nights.filter((n) => (n.total_minutes as number) > 0).map((n) => (n.total_minutes as number) / 60)
  const avgHours = totalHours.length ? pyRound(sum(totalHours) / totalHours.length, 1) : null

  // Older nights keep their stage totals but not their segments, which would flood an AI client.
  for (const night of older) delete night.segments

  return {
    period_days: days,
    avg_sleep_hours: avgHours,
    nights,
    ...(older.length
      ? { segments_note: 'Stage segments are listed only for nights that ended in the last ' +
          `${SLEEP_SEGMENT_DAYS} days; older nights carry stage totals.` }
      : {}),
    ...(capped
      ? {
          covered_since: nights.length ? nights[nights.length - 1].date : null,
          coverage_note: `The fetch reached the ${RAW_WINDOW_LIMIT}-row limit, so nights before ` +
            'covered_since are missing and avg_sleep_hours covers only the nights ' +
            'listed. Ask for fewer days to cover the whole period.',
        }
      : {}),
  }
}

export async function getHrvTrend(ctx: ToolContext, daysArg = 30): Promise<Json> {
  const days = clampDays(daysArg)
  const [points, unit] = singleUnit(await getTieredDaily(ctx, HRV, days))

  const dailyAvgs = points
    .filter((p) => p.avg_value !== null && p.avg_value !== undefined)
    .map((p) => ({ date: p.date, avg_hrv_ms: pyRound(p.avg_value!, 1), source: p.source }))

  let trend: Json | null = null
  if (dailyAvgs.length >= 14) {
    const recent = dailyAvgs.slice(-7).map((d) => d.avg_hrv_ms)
    const prior = dailyAvgs.slice(-14, -7).map((d) => d.avg_hrv_ms)
    const delta = pyRound(sum(recent) / recent.length - sum(prior) / prior.length, 1)
    trend = { delta_ms: delta, direction: delta > 0 ? 'improving' : delta < 0 ? 'declining' : 'stable' }
  }

  return {
    period_days: days,
    days_with_data: dailyAvgs.length,
    avg_hrv_ms: weightedMean(points),
    latest_hrv_ms: dailyAvgs.length ? dailyAvgs[dailyAvgs.length - 1].avg_hrv_ms : null,
    trend_vs_prior_week: trend,
    unit,
    tier: tierStatus(points),
    daily_averages: dailyAvgs,
  }
}

export async function queryMetric(ctx: ToolContext, metricType: string, daysArg = 7, limitArg = 200): Promise<Json> {
  const days = clampDays(daysArg)
  const limit = clampLimit(limitArg)

  if (days > RAW_CUTOFF_DAYS) {
    const [points, unit] = singleUnit(await getTieredDaily(ctx, metricType, days))
    const avgFn = CUMULATIVE_METRICS.has(metricType) ? dailyTotalAvg : weightedMean
    const note = await absenceNote(ctx, metricType, points.length)
    const mins = points.filter((p) => p.min_value !== null && p.min_value !== undefined).map((p) => p.min_value!)
    const maxs = points.filter((p) => p.max_value !== null && p.max_value !== undefined).map((p) => p.max_value!)
    return {
      metric_type: metricType,
      period_days: days,
      granularity: 'daily',
      count: points.length,
      ...(note ? { data_status: note } : {}),
      unit,
      tier: tierStatus(points),
      avg: avgFn(points),
      min: mins.length ? Math.min(...mins) : null,
      max: maxs.length ? Math.max(...maxs) : null,
      daily: points.map((p) => ({
        date: p.date, avg: p.avg_value, min: p.min_value, max: p.max_value,
        sum: p.sum_value, count: p.sample_count, source: p.source,
      })),
    }
  }

  const rows = rowsInKg(metricType, await fetchMetrics(ctx, metricType, ctx.days.since(days), limit))
  // Body mass in a unit with no factor is listed as stored but never averaged with kg.
  const values = rows.filter((r) => r.value !== null && (metricType !== WEIGHT || r.unit === 'kg')).map((r) => r.value!)
  const note = await absenceNote(ctx, metricType, rows.length)
  return {
    metric_type: metricType,
    period_days: days,
    granularity: 'raw',
    count: rows.length,
    ...(note ? { data_status: note } : {}),
    avg: values.length ? pyRound(sum(values) / values.length, 2) : null,
    min: values.length ? Math.min(...values) : null,
    max: values.length ? Math.max(...values) : null,
    samples: rows.map((r) => ({
      value: r.value,
      unit: r.unit,
      started_at: r.started_at,
      ended_at: r.ended_at ? r.ended_at : null,
      source: r.source_device,
      metadata: r.metadata,
    })),
  }
}

export async function getWorkouts(ctx: ToolContext, daysArg = 30, limitArg = 20): Promise<Json> {
  const days = clampDays(daysArg)
  const limit = clampLimit(limitArg)
  const rows = await fetchMetrics(ctx, WORKOUT, ctx.days.since(days), limit)

  const workouts = rows.map((r) => {
    const meta = r.metadata ?? {}
    const distance = metaGet(meta, 'total_distance_meters') as number | null
    return {
      date: r.started_at.slice(0, 10),
      started_at: r.started_at,
      workout_type: metaGet(meta, 'workout_type', 'unknown'),
      duration_minutes: pyRound((metaGet(meta, 'duration_seconds', 0) as number) / 60, 1),
      distance_km: distance ? pyRound(distance / 1000, 2) : null,
      calories_burned: metaGet(meta, 'total_energy_burned_cal'),
      workout_uuid: metaGet(meta, 'workout_uuid'),
      events: metaGet(meta, 'workout_events'),
      events_total: metaGet(meta, 'workout_events_total'),
      events_truncated: metaGet(meta, 'workout_events_truncated'),
      source: r.source_device,
    }
  })

  const totalDuration = sum(workouts.map((w) => w.duration_minutes))
  const types: Record<string, number> = Object.create(null)
  for (const w of workouts) types[String(w.workout_type)] = (types[String(w.workout_type)] ?? 0) + 1

  return {
    period_days: days,
    total_workouts: workouts.length,
    total_duration_hours: pyRound(totalDuration / 60, 1),
    by_type: types,
    workouts,
  }
}

export async function getDailySnapshot(ctx: ToolContext, dateArg = ''): Promise<Json> {
  let date = dateArg || ctx.days.today()
  if (!isIsoDate(date)) {
    return { error: `Invalid date format '${date}' — expected YYYY-MM-DD` }
  }
  // Zero-padded, because the tier check below compares dates as strings (2026-9-1 → 2026-09-01).
  date = addDays(date, 0)

  const [dayStart, dayEnd] = ctx.days.localDayBoundsUtc(date, date)
  const rows = (await fetchMetricsSnapshot(ctx, dayStart, dayEnd, 1000)).map((r) => (r.metric_type === WEIGHT ? rowsInKg(WEIGHT, [r])[0] : r))
  const keyMetrics = await fetchSnapshotHighlights(ctx, dayStart, dayEnd)

  const byType = new Map<string, MetricRow[]>()
  for (const r of rows) {
    if (!byType.has(r.metric_type)) byType.set(r.metric_type, [])
    byType.get(r.metric_type)!.push(r)
  }

  // tools.py compares against the UTC date here, not the local one.
  const cutoffDate = addDays(new Date(ctx.days.nowMs()).toISOString().slice(0, 10), -RAW_CUTOFF_DAYS)
  const isHistorical = date < cutoffDate
  let highlightsFallbackUsed = false

  const highlight = async (metric: string, cumulative: boolean) => {
    const aggregate = keyMetrics.get(metric)
    const rawValue = (cumulative ? aggregate?.sum_value : aggregate?.first_value) ?? null
    const val = cumulative && rawValue !== null ? pyRound(rawValue, 0) : rawValue
    if (val !== null || !isHistorical) return val
    let srows = inKg(metric, await fetchSummariesRange(ctx, metric, date, date))
    if (metric === WEIGHT) srows = srows.filter((r) => r.unit === 'kg')
    if (!srows.length) return null
    highlightsFallbackUsed = true
    const summaryVal = cumulative ? srows[0].sum_value : srows[0].avg_value
    return summaryVal !== null ? pyRound(summaryVal, 1) : null
  }

  const highlights = {
    steps: await highlight(STEPS, true),
    active_energy_cal: await highlight(ACTIVE_ENERGY, true),
    resting_hr_bpm: await highlight(RESTING_HR, false),
    hrv_sdnn_ms: await highlight(HRV, false),
    weight_kg: await highlight(WEIGHT, false),
  }

  return {
    date,
    total_records: rows.length,
    truncated: rows.length >= 1000,
    truncation_note: rows.length >= 1000
      ? 'Use query_metric with a specific metric_type to retrieve complete data for a single metric.'
      : null,
    metrics_present: [...new Set([...byType.keys(), ...keyMetrics.keys()])].sort(),
    highlights,
    highlights_source: highlightsFallbackUsed ? 'daily_summaries (compacted)' : 'raw',
    workouts: (byType.get(WORKOUT) ?? []).map((r) => ({
      type: metaGet(r.metadata, 'workout_type'),
      duration_minutes: pyRound((metaGet(r.metadata, 'duration_seconds', 0) as number) / 60, 1),
      calories: metaGet(r.metadata, 'total_energy_burned_cal'),
    })),
    sleep_records: (byType.get(SLEEP) ?? []).length,
    all_metrics: Object.fromEntries(
      [...byType].map(([mt, records]) => [mt, records.map((r) => ({ value: r.value, unit: r.unit, at: r.started_at }))]),
    ),
  }
}

export async function getLongTermTrend(ctx: ToolContext, metricType: string, monthsArg = 24): Promise<Json> {
  const months = Number.isFinite(monthsArg) ? Math.max(1, Math.min(Math.trunc(monthsArg), MAX_MONTHS)) : 1
  // months*30 can reach 3600; the day window is capped at MAX_DAYS so both caps agree.
  const [points, unit] = singleUnit(await getTieredDaily(ctx, metricType, clampDays(months * 30)))
  if (!points.length) {
    return { metric_type: metricType, months, data: [], note: 'No data found for this metric/window' }
  }

  const monthly = new Map<string, DailyPoint[]>()
  for (const p of points) {
    const m = p.date.slice(0, 7)
    if (!monthly.has(m)) monthly.set(m, [])
    monthly.get(m)!.push(p)
  }
  const avgFn = CUMULATIVE_METRICS.has(metricType) ? dailyTotalAvg : weightedMean
  const mins = points.filter((p) => p.min_value !== null && p.min_value !== undefined).map((p) => p.min_value!)
  const maxs = points.filter((p) => p.max_value !== null && p.max_value !== undefined).map((p) => p.max_value!)

  return {
    metric_type: metricType,
    months_requested: months,
    days_with_data: points.length,
    overall_avg: avgFn(points),
    overall_min: mins.length ? Math.min(...mins) : null,
    overall_max: maxs.length ? Math.max(...maxs) : null,
    unit,
    tier: tierStatus(points),
    monthly_trend: [...monthly].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([month, pts]) => ({
      month, avg: avgFn(pts), days_with_data: pts.length, sources: [...new Set(pts.map((p) => p.source))].sort(),
    })),
    daily_data: points.map((p) => ({
      date: p.date, avg: p.avg_value, min: p.min_value, max: p.max_value, count: p.sample_count, source: p.source,
    })),
  }
}

const FRESH_HOURS = 48 // older than this and a coaching brief must not cite a number as current

// HKUnit unit strings the app can write for body mass, to kilograms (1 lb = 0.45359237 kg exactly).
export const KG_PER_UNIT: Record<string, number> = { kg: 1, g: 0.001, lb: 0.45359237, oz: 0.028349523125, st: 6.35029318 }

/** _kg_factor: from a body-mass unit to kg; no unit means kg, the unit the app writes. */
function kgFactor(unit: string | null): number | null {
  const u = (unit || 'kg').trim()
  return Object.hasOwn(KG_PER_UNIT, u) ? KG_PER_UNIT[u] : null
}

/** _weights_kg: body-mass values in kg, in row order; units not listed are skipped. */
function weightsKg(rows: MetricRow[]): number[] {
  const out: number[] = []
  for (const r of rows) {
    const factor = kgFactor(r.unit)
    if (factor !== null && r.value !== null) out.push(pyRound(r.value * factor, 2))
  }
  return out
}

/** _rows_in_kg: body-mass rows with their values in kg; other metrics, and units not listed, unchanged. */
function rowsInKg(metricType: string, rows: MetricRow[]): MetricRow[] {
  if (metricType !== WEIGHT) return rows
  return rows.map((r) => {
    const factor = kgFactor(r.unit)
    if (factor === null || r.value === null) return r
    return { ...r, value: factor === 1 ? r.value : pyRound(r.value * factor, 2), unit: 'kg' }
  })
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

const WEIGHT_NEAR_DAYS = 7 // how far from 30 days ago a day's weight may be and still stand for it

/**
 * _weight_markers: the newest reading of the last 30 days, and the day's weight nearest 30 days ago
 * from the tiered daily series, at least 23 days before that newest reading; both in kg.
 */
async function weightMarkers(ctx: ToolContext, rows: MetricRow[]): Promise<[number | null, number | null]> {
  const latest = rowsInKg(WEIGHT, rows).find((r) => r.unit === 'kg' && r.value !== null) ?? null
  // No reading in the last 30 days: no change to give, so neither.
  if (latest === null) return [null, null]
  const target = addDays(ctx.days.today(), -30)
  let days = (await getTieredDaily(ctx, WEIGHT, 30 + WEIGHT_NEAR_DAYS))
    .filter((p) => p.unit === 'kg' && p.avg_value !== null && Math.abs(daysBetween(target, p.date)) <= WEIGHT_NEAR_DAYS)
  const lastOk = addDays(localDateOf(ctx, latest.started_us), -(30 - WEIGHT_NEAR_DAYS))
  days = days.filter((p) => p.date <= lastOk)
  let ago: DailyPoint | null = null
  for (const p of days) {
    const off = Math.abs(daysBetween(target, p.date))
    const best = ago === null ? Infinity : Math.abs(daysBetween(target, ago.date))
    if (off < best || (off === best && p.date < ago!.date)) ago = p
  }
  return [pyRound(latest.value!, 2), ago ? pyRound(ago.avg_value!, 2) : null]
}

/** _data_status: machine-checkable freshness for the coaching brief (tools.py explains why). */
type Stamped = Pick<MetricRow, 'started_at' | 'started_us'>

function dataStatus(ctx: ToolContext, hrv: Stamped[], rhr: Stamped[], sleep: Stamped[],
                    workouts: Stamped[], steps: Stamped[]): Json {
  let newest: Stamped | null = null
  for (const rows of [hrv, rhr, sleep, workouts, steps]) {
    for (const r of rows) if (newest === null || r.started_us > newest.started_us) newest = r
  }
  const hours = newest ? pyRound((ctx.days.nowMs() * 1000 - newest.started_us) / 1e6 / 3600, 1) : null
  const status = newest === null ? 'none' : hours! <= FRESH_HOURS ? 'fresh' : 'stale'
  const guidance = {
    fresh: 'Data is current; numbers in this brief may be cited.',
    stale: `Newest sample is older than ${FRESH_HOURS}h; do not cite any number here as ` +
      'current. A gap is device-not-worn unless a pipeline failure is shown.',
    none: 'No samples in the query windows; nothing in this brief describes the current state.',
  }[status]
  return {
    status,
    // datetime.isoformat(): str(datetime) with a T.
    newest_sample_at: newest ? newest.started_at.replace(' ', 'T') : null,
    hours_since_newest_sample: hours,
    fresh_threshold_hours: FRESH_HOURS,
    hrv_samples_14d: hrv.length,
    sleep_rows_14d: sleep.length,
    workouts_30d: workouts.length,
    guidance,
  }
}

export async function getCoachingBrief(ctx: ToolContext): Promise<Json> {
  const since14d = ctx.days.since(14)
  const since30d = ctx.days.since(30)
  const since7d = ctx.days.since(7)

  // Whole windows (RAW_WINDOW_LIMIT) wherever rows are counted, summed or read from the oldest end.
  // Steps and energy: daily totals over the last 7 complete local days, summed in SQL (a partial
  // first day and a partial today would drag the average down; the rows are never needed).
  const today = ctx.days.today()
  const [weekFirst, weekLast] = [addDays(today, -7), addDays(today, -1)]
  const [hrv14d, rhr14d, sleep14d, workouts30d, stepsDays, stepsNewest, vo2Points, weightRows, energyDays] =
    await Promise.all([
      fetchMetrics(ctx, HRV, since14d, RAW_WINDOW_LIMIT),
      fetchMetrics(ctx, RESTING_HR, since14d, RAW_WINDOW_LIMIT),
      fetchMetrics(ctx, SLEEP, since14d, RAW_WINDOW_LIMIT),
      fetchMetrics(ctx, WORKOUT, since30d, RAW_WINDOW_LIMIT),
      fetchRawDailyAggregates(ctx, STEPS, weekFirst, weekLast),
      newestStartedAtSince(ctx, STEPS, since7d),
      // Tiered: VO2Max readings are infrequent, so the latest is often older than the raw window.
      getTieredDaily(ctx, VO2MAX, 365),
      fetchMetrics(ctx, WEIGHT, since30d, RAW_WINDOW_LIMIT),
      fetchRawDailyAggregates(ctx, ACTIVE_ENERGY, weekFirst, weekLast),
    ])
  const status = dataStatus(ctx, hrv14d, rhr14d, sleep14d, workouts30d,
    stepsNewest ? [{ started_at: stepsNewest, started_us: pyTimestampUs(stepsNewest) }] : [])

  const avg = (rows: MetricRow[]) => {
    const vals = rows.filter((r) => r.value !== null).map((r) => r.value!)
    return vals.length ? pyRound(sum(vals) / vals.length, 1) : null
  }
  const latest = (rows: MetricRow[]) => rows.find((r) => r.value !== null)?.value ?? null

  // "7d" means the last 7 days, not the 7 most recent samples; "latest" comes from the same days.
  const weekStartUs = Date.parse(since7d) * 1000
  const hrv7d = hrv14d.filter((r) => r.started_us >= weekStartUs)
  const hrvPriorWeek = hrv14d.filter((r) => r.started_us < weekStartUs)
  const rhr7d = rhr14d.filter((r) => r.started_us >= weekStartUs)

  // Last 7d vs prior 7d; a 0 is skipped, as tools.py does.
  const hrvRecent = hrv7d.filter((r) => r.value).map((r) => r.value!)
  const hrvPrior = hrvPriorWeek.filter((r) => r.value).map((r) => r.value!)
  let hrvDelta: number | null = null
  let hrvStatus = 'unknown'
  if (hrvRecent.length && hrvPrior.length) {
    hrvDelta = pyRound(sum(hrvRecent) / hrvRecent.length - sum(hrvPrior) / hrvPrior.length, 1)
    hrvStatus = hrvDelta > 2 ? 'improving' : hrvDelta < -2 ? 'declining' : 'stable'
  }

  // Core+Deep+REM, one source per night, as get_sleep selects them.
  // Count only nights that have happened and ended within the rolling seven-day window.
  const tonight = ctx.days.today()
  const nights = new Map<string, number>()
  for (const [nightKey, [, stageRows]] of sleepStageRowsByNight(ctx, sleep14d)) {
    if (nightKey >= tonight || Math.max(...stageRows.map((r) => r.ended_us!)) <= weekStartUs) continue
    nights.set(nightKey, sum(stageRows.map((r) => (r.ended_us! - r.started_us) / 1e6 / 3600)))
  }
  const recentNights = [...nights].sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0)).slice(0, 7)
  const avgSleepH = recentNights.length ? pyRound(sum(recentNights.map(([, h]) => h)) / recentNights.length, 1) : null

  // No prototype, so a workout type named "constructor" counts like any other.
  const workoutTypes: Record<string, number> = Object.create(null)
  let totalWorkoutMin = 0
  for (const w of workouts30d) {
    const meta = w.metadata ?? {}
    const wtype = String(metaGet(meta, 'workout_type', 'unknown'))
    workoutTypes[wtype] = (workoutTypes[wtype] ?? 0) + 1
    totalWorkoutMin += (metaGet(meta, 'duration_seconds', 0) as number) / 60
  }

  const vo2Latest = vo2Points.length ? vo2Points[vo2Points.length - 1] : null
  const [weightLatest, weight30dAgo] = await weightMarkers(ctx, weightRows)
  return {
    generated_at: pyIsoformatUtc(ctx.days.nowMs()),
    data_status: status,
    recovery: {
      hrv_latest_ms: latest(hrv7d),
      hrv_7d_avg_ms: avg(hrv7d),
      hrv_trend: hrvStatus,
      hrv_delta_vs_prior_week_ms: hrvDelta,
      resting_hr_latest_bpm: latest(rhr7d),
      resting_hr_7d_avg_bpm: avg(rhr7d),
      coaching_note: !hrvRecent.length
        ? 'No HRV samples in the last 7 days; recovery cannot be assessed from this brief. Do not cite recovery.'
        : hrvStatus === 'improving' ? 'Good recovery — normal or increased training load appropriate'
        : hrvStatus === 'declining' ? 'Recovery declining — prioritize sleep, reduce intensity if trend continues'
        : 'Recovery stable',
    },
    sleep: {
      avg_hours_last_7_nights: avgSleepH,
      nights_tracked: recentNights.length,
      quality_flag: avgSleepH && avgSleepH >= 7.5 ? 'good'
        : avgSleepH && avgSleepH >= 6.5 ? 'borderline'
        : avgSleepH ? 'poor'
        : 'no data',
    },
    training_load_30d: {
      total_workouts: workouts30d.length,
      total_hours: pyRound(totalWorkoutMin / 60, 1),
      weekly_avg_workouts: pyRound(workouts30d.length / 4.3, 1),
      by_type: workoutTypes,
    },
    activity_7d: {
      avg_daily_steps: dailyTotalAvg(singleUnit(stepsDays)[0]),
      avg_active_energy_cal: dailyTotalAvg(singleUnit(energyDays)[0]),
    },
    fitness_markers: {
      vo2max_latest: vo2Latest ? vo2Latest.avg_value : null,
      vo2max_source_tier: vo2Latest ? vo2Latest.source : null,
      weight_kg_latest: weightLatest,
      weight_kg_30d_ago: weight30dAgo,
    },
  }
}

export async function searchRecords(ctx: ToolContext, metricType: string, daysArg = 90,
                                    minValue: number | null = null, maxValue: number | null = null,
                                    limitArg = 100): Promise<Json> {
  const days = clampDays(daysArg)
  const limit = clampLimit(limitArg)
  const today = ctx.days.today()
  const [points, unit] = singleUnit(await dailySeriesForRange(ctx, metricType, addDays(today, -days), today))
  const isCumulative = CUMULATIVE_METRICS.has(metricType)
  const valueKey = isCumulative ? 'sum_value' : 'avg_value'

  const matching: { date: string; value: number; source: string }[] = []
  for (const p of points) {
    const v = p[valueKey]
    if (v === null || v === undefined) continue
    if (minValue !== null && v < minValue) continue
    if (maxValue !== null && v > maxValue) continue
    matching.push({ date: p.date, value: pyRound(v, 2), source: p.source })
  }
  // Stable, like Python's sort(reverse=True): equal values keep their date order.
  matching.sort((a, b) => b.value - a.value)

  return {
    metric_type: metricType,
    period_days: days,
    days_searched: points.length,
    days_matched: matching.length,
    filters: { min_value: minValue, max_value: maxValue },
    value_type: isCumulative ? 'daily_total' : 'daily_avg',
    unit,
    tier: tierStatus(points),
    results: matching.slice(0, limit),
  }
}

export async function getMetricStats(ctx: ToolContext, metricType: string, daysArg = 90): Promise<Json> {
  const days = clampDays(daysArg)
  const today = ctx.days.today()
  const [points, unit] = singleUnit(await dailySeriesForRange(ctx, metricType, addDays(today, -days), today))
  const isCumulative = CUMULATIVE_METRICS.has(metricType)
  const valueKey = isCumulative ? 'sum_value' : 'avg_value'

  const values = points.filter((p) => p[valueKey] !== null && p[valueKey] !== undefined).map((p) => p[valueKey]!)
    .sort((a, b) => a - b)
  const n = values.length
  if (n === 0) {
    // For a metric that cannot legitimately be empty, an empty result is about permissions.
    return {
      metric_type: metricType,
      period_days: days,
      data_points: 0,
      note: 'No data found for this metric in the requested window',
      data_status: await absenceNote(ctx, metricType, 0),
    }
  }

  const mean = sum(values) / n
  const variance = sum(values.map((v) => (v - mean) ** 2)) / n
  return {
    metric_type: metricType,
    period_days: days,
    data_points: n,
    value_type: isCumulative ? 'daily_total' : 'daily_avg',
    unit,
    tier: tierStatus(points),
    min: pyRound(values[0], 2),
    max: pyRound(values[n - 1], 2),
    mean: pyRound(mean, 2),
    std_dev: pyRound(variance ** 0.5, 2),
    percentiles: {
      p10: percentile(values, 10),
      p25: percentile(values, 25),
      p50: percentile(values, 50),
      p75: percentile(values, 75),
      p90: percentile(values, 90),
    },
    thresholds: {
      good_day_above: percentile(values, 75),
      poor_day_below: percentile(values, 25),
    },
  }
}

export async function comparePeriods(ctx: ToolContext, metricType: string, periodAStart: string, periodAEnd: string,
                                     periodBStart: string, periodBEnd: string,
                                     labelAArg = 'Period A', labelBArg = 'Period B'): Promise<Json> {
  // str(label)[:32] counts code points, not UTF-16 units.
  const labelA = [...String(labelAArg)].slice(0, 32).join('')
  const labelB = [...String(labelBArg)].slice(0, 32).join('')
  const isCumulative = CUMULATIVE_METRICS.has(metricType)
  const valueKey = isCumulative ? 'sum_value' : 'avg_value'
  const avgFn = isCumulative ? dailyTotalAvg : weightedMean

  // isIsoDate accepts what strptime("%Y-%m-%d") does, unpadded dates such as 2026-1-5 included.
  const invalid = (start: string, end: string) => {
    if (!isIsoDate(start) || !isIsoDate(end)) return `Dates must be YYYY-MM-DD (got '${start}', '${end}')`
    const span = daysBetween(start, end)
    if (span < 0) return `Start (${start}) is after end (${end})`
    if (span > MAX_DAYS) return `Range exceeds ${MAX_DAYS} days; narrow the window`
    return null
  }
  for (const [s, e] of [[periodAStart, periodAEnd], [periodBStart, periodBEnd]]) {
    const err = invalid(s, e)
    if (err) return { metric_type: metricType, error: err }
  }
  // Zero-padded from here on, as tools.py does: the tiering compares dates as strings.
  ;[periodAStart, periodAEnd, periodBStart, periodBEnd] = [periodAStart, periodAEnd, periodBStart, periodBEnd]
    .map((d) => addDays(d, 0))

  const periodStats = async (start: string, end: string) => {
    const [pts, unit] = singleUnit(await dailySeriesForRange(ctx, metricType, start, end))
    const values = pts.filter((p) => p[valueKey] !== null && p[valueKey] !== undefined).map((p) => p[valueKey]!)
      .sort((a, b) => a - b)
    return {
      start,
      end,
      data_points: values.length,
      avg: pts.length ? avgFn(pts) : null,
      min: values.length ? pyRound(values[0], 2) : null,
      max: values.length ? pyRound(values[values.length - 1], 2) : null,
      unit,
      tier: tierStatus(pts),
    }
  }
  const [a, b] = await Promise.all([periodStats(periodAStart, periodAEnd), periodStats(periodBStart, periodBEnd)])

  let delta: number | null = null
  let pctChange: number | null = null
  let verdict = 'insufficient data'
  if (a.avg !== null && b.avg !== null) {
    delta = pyRound(b.avg - a.avg, 2)
    pctChange = a.avg ? pyRound((delta / a.avg) * 100, 1) : null
    const direction = delta > 0 ? 'higher' : delta < 0 ? 'lower' : 'the same'
    verdict = `${labelB} is ${direction} than ${labelA}`
  }

  // A period with no data is not a period of zero: say so rather than state a dramatic verdict.
  const emptyNote = a.avg === null || b.avg === null ? await absenceNote(ctx, metricType, 0) : null

  // Key order as tools.py's dict literal, so a label that collides with another key overwrites
  // it the same way.
  return {
    metric_type: metricType,
    value_type: isCumulative ? 'daily_total' : 'daily_avg',
    [labelA]: a,
    [labelB]: b,
    comparison: { delta, pct_change: pctChange, verdict },
    ...(emptyNote ? { data_status: emptyNote } : {}),
  }
}
