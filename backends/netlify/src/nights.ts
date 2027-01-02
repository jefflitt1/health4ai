// Nights (GLOSSARY.md): each noon-to-noon sleep period with what the sleep tracker (called the Watch
// here, whichever it is) and the CPAP machine recorded for it, for the dashboard's sleep section and
// its Night view, at /api/nights. Watch sleep is
// grouped into Nights and its source chosen exactly as get_sleep does (sleepRowsByNight), so
// the dashboard and an AI client agree on every Night's totals. CPAP Nights come dated by the
// importer (metadata.night), which uses the same noon rule.

import { parsePeriod } from './dashboard.ts'
import { json } from './http.ts'
import { addDays, daysBetween, isPaddedIsoDate } from './mcp/days.ts'
import { pgTimestampMs, pyRound } from './mcp/py.ts'
import { fetchMetricsRange, sleepRowsByNight, type MetricRow, type ToolContext } from './mcp/tools.ts'
import { AHI_CATEGORIES, COMPLIANT_HOURS, type EventCategory } from './night-rules.ts'
import { openForReading, privateJson } from './reader.ts'
import type { Queryable } from './store.ts'

const SLEEP = 'HKCategoryTypeIdentifierSleepAnalysis'
const HEART_RATE = 'HKQuantityTypeIdentifierHeartRate'
const HRV = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'
const SPO2 = 'HKQuantityTypeIdentifierOxygenSaturation'
const CPAP_NIGHTLY = ['cpap.ahi', 'cpap.usage_hours', 'cpap.leak_p95', 'cpap.pressure_median']
const NIGHT_DATE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'

type Stage = 'awake' | 'core' | 'deep' | 'rem'
// HKCategoryValueSleepAnalysis: 2 awake, 3 core, 4 deep, 5 REM. Asleep minutes count 3-5 only,
// as get_sleep does; awake is shown beside them.
const STAGE: Record<number, Stage> = { 2: 'awake', 3: 'core', 4: 'deep', 5: 'rem' }

/**
 * The CPAP event types AHI counts, by the importer's snake-cased ResMed labels ("Apnea" is ResMed's
 * unclassified apnea). Other types (arousals, Cheyne-Stokes respiration) are listed, not counted.
 */
const CATEGORY_OF: Record<string, EventCategory> = {
  obstructive_apnea: 'obstructive', central_apnea: 'central', hypopnea: 'hypopnea', apnea: 'unclassified',
}

interface WatchNight {
  source: string
  asleep_min: number
  deep_min: number
  core_min: number
  rem_min: number
  awake_min: number
  /** The main sleep's first and last moment asleep; a nap the same Night is counted, not spanned. */
  start: string
  end: string
}

interface CpapNight {
  usage_hours: number | null
  ahi: number | null
  leak_p95: number | null
  pressure_median: number | null
  /** First mask-on and last mask-off. */
  mask_on: string
  mask_off: string | null
  /** AHI event counts by category, and every other event type by its own name. */
  events: Record<EventCategory, number> & { other: Record<string, number> }
}

export interface NightRow {
  date: string
  watch: WatchNight | null
  cpap: CpapNight | null
  /** Lowest blood oxygen, %, between falling asleep (or mask-on) and waking (or mask-off). */
  spo2_min: number | null
}

const iso = (ms: number) => new Date(ms).toISOString()
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null)
const round = (x: number | null, digits: number) => (x === null ? null : pyRound(x, digits))

function median(xs: number[]): number | null {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** HealthKit stores oxygen saturation as a fraction (0.96); a value already in percent stays. */
const percent = (v: number) => (v <= 1 ? v * 100 : v)

/** Minutes of sleep, each row rounded to 0.1 first, as get_sleep adds them up. */
const minutes = (rows: MetricRow[]) => pyRound(rows.reduce((n, r) => n + pyRound((r.ended_us! - r.started_us) / 60e6, 1), 0), 1)

/** Sleep rows (awake and the three stages) starting from local midnight of `from` until local midnight of `until`. */
async function sleepRows(ctx: ToolContext, from: string, until: string): Promise<MetricRow[]> {
  const [start, end] = ctx.days.localDayBoundsUtc(from, addDays(until, -1))
  return (await fetchMetricsRange(ctx, SLEEP, start, end)).filter((r) => r.value !== null && r.value in STAGE && r.ended_at)
}

/**
 * The main sleep of a Night: the run of stages with the most sleep, so an afternoon nap the same
 * Night does not stretch the span its overnight readings are taken from. A gap of more than an hour
 * that the tracker recorded nothing for ends a run; a recorded awakening, however long, does not.
 */
function mainSleep(stageRows: MetricRow[], awake: MetricRow[]): [number, number] {
  type Run = { start: number; end: number; recordedTo: number; asleep: number } // all in µs
  let best: Run | null = null
  let run: Run | null = null
  for (const r of [...stageRows, ...awake].sort((a, b) => a.started_us - b.started_us)) {
    if (run && r.started_us - run.recordedTo > 3_600e6) run = null
    if (STAGE[r.value!] !== 'awake') {
      run ??= { start: r.started_us, end: 0, recordedTo: 0, asleep: 0 }
      run.end = Math.max(run.end, r.ended_us!)
      run.asleep += r.ended_us! - r.started_us
      if (!best || run.asleep > best.asleep) best = run
    }
    if (run) run.recordedTo = Math.max(run.recordedTo, r.ended_us!)
  }
  return [best!.start / 1000, best!.end / 1000]
}

/** Each Night's Watch sleep from its chosen source, with that source's awake time beside it. */
function watchNights(ctx: ToolContext, rows: MetricRow[]): Map<string, { night: WatchNight; rows: MetricRow[] }> {
  const out = new Map<string, { night: WatchNight; rows: MetricRow[] }>()
  for (const [date, { source, stages: stageRows, awake }] of sleepRowsByNight(ctx, rows)) {
    const of = (stage: Stage) => minutes(stageRows.filter((r) => STAGE[r.value!] === stage))
    const [start, end] = mainSleep(stageRows, awake)
    out.set(date, {
      night: {
        source,
        asleep_min: minutes(stageRows),
        deep_min: of('deep'), core_min: of('core'), rem_min: of('rem'),
        awake_min: minutes(awake),
        start: iso(start),
        end: iso(end),
      },
      rows: [...stageRows, ...awake].sort((a, b) => a.started_us - b.started_us),
    })
  }
  return out
}

/**
 * Instants that contain every CPAP Sample of the Nights dated from..to, whatever the machine's
 * offset from UTC, so that a query by metadata.night reads those days and not the whole history.
 */
const aroundNights = (from: string, to: string) => [`${addDays(from, -1)}T00:00:00Z`, `${addDays(to, 3)}T00:00:00Z`]

/** CPAP Nights dated from..to (inclusive) by metadata.night: nightly numbers and event counts. */
async function cpapNights(ctx: ToolContext, from: string, to: string): Promise<Map<string, CpapNight>> {
  const [nightly, events] = await Promise.all([
    ctx.db.query<{ night: string; metric_type: string; v: number | null; mask_on: string; mask_off: string | null }>(
      `SELECT metadata->>'night' AS night, metric_type, avg(value) AS v,
              min(started_at)::text AS mask_on, max(ended_at)::text AS mask_off
         FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type = ANY($2) AND metadata->>'night' ~ $3
          AND metadata->>'night' >= $4 AND metadata->>'night' <= $5
        GROUP BY 1, 2`,
      [ctx.userId, CPAP_NIGHTLY, NIGHT_DATE, from, to]),
    ctx.db.query<{ night: string; type: string; n: number }>(
      `SELECT metadata->>'night' AS night, substr(metric_type, 12) AS type, count(*)::int AS n
         FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type LIKE 'cpap.event.%' AND metadata->>'night' ~ $2
          AND metadata->>'night' >= $3 AND metadata->>'night' <= $4
          AND started_at >= $5 AND started_at < $6
        GROUP BY 1, 2`,
      [ctx.userId, NIGHT_DATE, from, to, ...aroundNights(from, to)]),
  ])
  const out = new Map<string, CpapNight>()
  for (const r of nightly.rows) {
    let n = out.get(r.night)
    if (!n) {
      n = { usage_hours: null, ahi: null, leak_p95: null, pressure_median: null, mask_on: iso(pgTimestampMs(r.mask_on)),
        mask_off: r.mask_off ? iso(pgTimestampMs(r.mask_off)) : null, events: emptyEvents() }
      out.set(r.night, n)
    }
    const v = r.v === null ? null : Number(r.v)
    if (r.metric_type === 'cpap.ahi') n.ahi = round(v, 2)
    if (r.metric_type === 'cpap.usage_hours') n.usage_hours = round(v, 2)
    if (r.metric_type === 'cpap.leak_p95') n.leak_p95 = round(v, 2)
    if (r.metric_type === 'cpap.pressure_median') n.pressure_median = round(v, 2)
    const on = pgTimestampMs(r.mask_on)
    if (on < Date.parse(n.mask_on)) n.mask_on = iso(on)
    if (r.mask_off && (n.mask_off === null || pgTimestampMs(r.mask_off) > Date.parse(n.mask_off))) n.mask_off = iso(pgTimestampMs(r.mask_off))
  }
  for (const r of events.rows) {
    const n = out.get(r.night)
    if (!n) continue // events without the Night's numbers: nothing to set them against
    const category = CATEGORY_OF[r.type]
    if (category) n.events[category] += r.n
    else n.events.other[r.type] = (n.events.other[r.type] ?? 0) + r.n
  }
  return out
}

function emptyEvents(): CpapNight['events'] {
  return { obstructive: 0, central: 0, hypopnea: 0, unclassified: 0, other: {} }
}

/** The span a Night's timeline covers: asleep or mask on, whichever is wider. */
function coreWindow(watch: WatchNight | null, cpap: CpapNight | null): [number, number] | null {
  const starts = [watch?.start, cpap?.mask_on].filter((x): x is string => !!x).map(Date.parse)
  const ends = [watch?.end, cpap?.mask_off].filter((x): x is string => !!x).map(Date.parse)
  return starts.length && ends.length ? [Math.min(...starts), Math.max(...ends)] : null
}

/**
 * The span a Night's overnight readings are taken from: the main sleep, or mask on when no tracker
 * recorded any. Not the wider of the two: the card gives only the first mask-on and the last
 * mask-off, so a CPAP nap would bring in the waking hours after it.
 */
function readingsWindow(watch: WatchNight | null, cpap: CpapNight | null): [number, number] | null {
  return coreWindow(watch, watch ? null : cpap)
}

/** The lowest blood oxygen (%) inside each window, one query for all of them. */
async function lowestSpo2(ctx: ToolContext, windows: [number, number][]): Promise<(number | null)[]> {
  const out: (number | null)[] = windows.map(() => null)
  if (!windows.length) return out
  const { rows } = await ctx.db.query<{ i: string; v: number }>(
    `SELECT w.i, min(CASE WHEN m.value <= 1 THEN m.value * 100 ELSE m.value END) AS v
       FROM unnest($2::timestamptz[], $3::timestamptz[]) WITH ORDINALITY AS w(s, e, i)
       JOIN healthkit_metrics m ON m.user_id = $1 AND m.metric_type = $4 AND m.value IS NOT NULL
                               AND m.started_at >= w.s AND m.started_at <= w.e
      GROUP BY w.i`,
    [ctx.userId, windows.map((w) => iso(w[0])), windows.map((w) => iso(w[1])), SPO2],
  )
  for (const r of rows) out[Number(r.i) - 1] = pyRound(Number(r.v), 1)
  return out
}

async function samples(ctx: ToolContext, metricType: string, fromMs: number, toMs: number): Promise<{ t: number; v: number }[]> {
  const { rows } = await ctx.db.query<{ started_at: string; value: number }>(
    `SELECT started_at::text AS started_at, value FROM healthkit_metrics
      WHERE user_id = $1 AND metric_type = $2 AND value IS NOT NULL AND started_at >= $3 AND started_at <= $4
      ORDER BY started_at`,
    [ctx.userId, metricType, iso(fromMs), iso(toMs)],
  )
  return rows.map((r) => ({ t: pgTimestampMs(r.started_at), v: Number(r.value) }))
}

/** The first and newest CPAP Nights imported, never tonight's; null when none ever was. */
async function cpapSpan(ctx: ToolContext): Promise<{ first: string; latest: string } | null> {
  const { rows } = await ctx.db.query<{ first: string | null; latest: string | null }>(
    `SELECT min(metadata->>'night') AS first, max(metadata->>'night') AS latest FROM healthkit_metrics
      WHERE user_id = $1 AND metric_type IN ('cpap.ahi', 'cpap.usage_hours') AND metadata->>'night' ~ $2
        AND metadata->>'night' < $3`,
    [ctx.userId, NIGHT_DATE, ctx.days.today()],
  )
  const { first, latest } = rows[0]
  return first && latest ? { first, latest } : null
}

/**
 * The Nights dated `from` to `to`, newest first, each with whatever the Watch and the CPAP machine
 * recorded; tonight's Night (dated today) has not happened yet and is left out, as in get_sleep.
 * With the period's summary: CPAP compliance and medians, Watch averages, the event mix.
 */
async function nightsSummary(ctx: ToolContext, from: string, to: string) {
  const yesterday = addDays(ctx.days.today(), -1)
  const first = from
  const last = to < yesterday ? to : yesterday
  const [sleep, cpap, span] = await Promise.all([
    // A Night runs from noon to noon, so the last one's sleep ends the day after it.
    sleepRows(ctx, first, addDays(last, 2)),
    cpapNights(ctx, first, last),
    cpapSpan(ctx),
  ])
  const watch = watchNights(ctx, sleep)
  const dates = [...new Set([...watch.keys(), ...cpap.keys()])].filter((d) => d >= first && d <= last).sort().reverse()

  const nights: NightRow[] = dates.map((date) => ({ date, watch: watch.get(date)?.night ?? null, cpap: cpap.get(date) ?? null, spo2_min: null }))
  const windows = nights.map((n) => readingsWindow(n.watch, n.cpap))
  const known = windows.flatMap((w, i) => (w ? [[i, w] as const] : []))
  const lowest = await lowestSpo2(ctx, known.map(([, w]) => w))
  known.forEach(([i], k) => { nights[i].spo2_min = lowest[k] })

  const withUsage = nights.filter((n) => n.cpap?.usage_hours != null).map((n) => n.cpap!)
  const usageHours = withUsage.reduce((h, c) => h + c.usage_hours!, 0)
  const compliant = withUsage.filter((c) => c.usage_hours! >= COMPLIANT_HOURS).length
  // Compliance counts every Night of the period from the first CPAP Night ever imported to the
  // newest: one without CPAP numbers was not used, while an import says nothing of Nights outside them.
  const spanNights = span
    ? Math.max(0, daysBetween(first > span.first ? first : span.first, last < span.latest ? last : span.latest) + 1) : 0
  const watched = nights.filter((n) => n.watch).map((n) => n.watch!)
  const asleep = watched.reduce((m, w) => m + w.asleep_min, 0)
  // Rates per hour of mask-on time, over the same Nights the hours come from.
  const events = Object.fromEntries(AHI_CATEGORIES.map((c) => {
    const count = withUsage.reduce((n, cpap) => n + cpap.events[c], 0)
    return [c, { count, per_hour: usageHours ? pyRound(count / usageHours, 2) : null }]
  })) as Record<EventCategory, { count: number; per_hour: number | null }>
  const other: Record<string, number> = {}
  for (const n of nights) for (const [type, count] of Object.entries(n.cpap?.events.other ?? {})) other[type] = (other[type] ?? 0) + count

  return {
    latest_cpap_night: span?.latest ?? null,
    nights,
    summary: {
      cpap_nights: nights.filter((n) => n.cpap).length,
      cpap_span_nights: spanNights,
      compliant_nights: compliant,
      compliance_pct: spanNights ? pyRound(compliant / spanNights * 100, 0) : null,
      avg_usage_hours: round(mean(withUsage.map((c) => c.usage_hours!)), 2),
      median_ahi: round(median(nights.flatMap((n) => (n.cpap?.ahi == null ? [] : [n.cpap.ahi]))), 2),
      median_leak_p95: round(median(nights.flatMap((n) => (n.cpap?.leak_p95 == null ? [] : [n.cpap.leak_p95]))), 2),
      median_pressure: round(median(nights.flatMap((n) => (n.cpap?.pressure_median == null ? [] : [n.cpap.pressure_median]))), 2),
      watch_nights: watched.length,
      avg_asleep_min: round(mean(watched.map((w) => w.asleep_min)), 1),
      deep_pct: asleep ? pyRound(watched.reduce((m, w) => m + w.deep_min, 0) / asleep * 100, 0) : null,
      rem_pct: asleep ? pyRound(watched.reduce((m, w) => m + w.rem_min, 0) / asleep * 100, 0) : null,
      median_spo2_min: round(median(nights.flatMap((n) => (n.spo2_min === null ? [] : [n.spo2_min]))), 1),
      events: { ...events, other },
    },
  }
}

/** The nearest Night before (or after) `date` with Watch sleep or CPAP numbers; never tonight's. */
async function neighbour(ctx: ToolContext, date: string, dir: 'prev' | 'next'): Promise<string | null> {
  const before = dir === 'prev'
  const [cpap, watch] = await Promise.all([
    ctx.db.query<{ night: string | null }>(
      `SELECT ${before ? 'max' : 'min'}(metadata->>'night') AS night FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type = ANY($2) AND metadata->>'night' ~ $3
          AND metadata->>'night' ${before ? '<' : '>'} $4 AND metadata->>'night' < $5`,
      [ctx.userId, CPAP_NIGHTLY, NIGHT_DATE, date, ctx.days.today()]),
    watchNeighbour(ctx, date, before),
  ])
  const found = [cpap.rows[0]?.night, watch].filter((d): d is string => !!d)
  if (!found.length) return null
  return found.sort()[before ? found.length - 1 : 0]
}

/** The nearest Night before (or after) `date` that has Watch sleep once its awake rows are counted. */
async function watchNeighbour(ctx: ToolContext, date: string, before: boolean): Promise<string | null> {
  for (let from = date; ;) {
    // A stage's Night is its local start minus 12 wall-clock hours, as Days.sleepNightKey computes.
    const { rows } = await ctx.db.query<{ night: string }>(
      `SELECT (((started_at AT TIME ZONE $3) - interval '12 hours')::date)::text AS night FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type = $2 AND value IN (3, 4, 5) AND ended_at IS NOT NULL
          AND started_at ${before ? '<' : '>='} $4
          AND ((started_at AT TIME ZONE $3) - interval '12 hours')::date ${before ? '<' : '>'} $5::date
          AND ((started_at AT TIME ZONE $3) - interval '12 hours')::date < $6::date
        ORDER BY started_at ${before ? 'DESC' : 'ASC'} LIMIT 1`,
      [ctx.userId, SLEEP, ctx.days.tz,
        iso(ctx.days.localMidnightMs(before ? addDays(from, 1) : from)), from, ctx.days.today()])
    if (!rows.length) return null
    from = rows[0].night
    if (sleepRowsByNight(ctx, await sleepRows(ctx, from, addDays(from, 2))).has(from)) return from
  }
}

/**
 * One Night in full for its timeline: Watch stage segments (awake included), the CPAP numbers and
 * every event, heart rate and blood oxygen across the Night, and the Nights either side. Null when
 * neither the Watch nor the CPAP machine recorded anything for it.
 */
async function nightDetail(ctx: ToolContext, date: string) {
  if (date >= ctx.days.today()) return null
  const [sleep, cpapByDate, prev, next, eventRows, leakRows] = await Promise.all([
    sleepRows(ctx, date, addDays(date, 2)),
    cpapNights(ctx, date, date),
    neighbour(ctx, date, 'prev'),
    neighbour(ctx, date, 'next'),
    ctx.db.query<{ type: string; started_at: string; ended_at: string | null; value: number | null }>(
      `SELECT substr(metric_type, 12) AS type, started_at::text AS started_at, ended_at::text AS ended_at, value
         FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type LIKE 'cpap.event.%' AND metadata->>'night' = $2
          AND started_at >= $3 AND started_at < $4
        ORDER BY started_at`,
      [ctx.userId, date, ...aroundNights(date, date)]),
    ctx.db.query<{ metadata: { minute0?: unknown; lpm?: unknown } | null }>(
      `SELECT metadata FROM healthkit_metrics
        WHERE user_id = $1 AND metric_type = 'cpap.leak_trace' AND metadata->>'night' = $2
        ORDER BY started_at`,
      [ctx.userId, date]),
  ])
  const watchEntry = watchNights(ctx, sleep).get(date) ?? null
  const watch = watchEntry?.night ?? null
  const cpap = cpapByDate.get(date) ?? null
  const core = coreWindow(watch, cpap)
  const overnight = readingsWindow(watch, cpap)
  if (!core || !overnight) return null

  const pad = 30 * 60_000
  const [from, to] = [core[0] - pad, core[1] + pad]
  const [heart, spo2, hrv] = await Promise.all([
    samples(ctx, HEART_RATE, from, to),
    samples(ctx, SPO2, from, to),
    samples(ctx, HRV, overnight[0], overnight[1]),
  ])

  const isOvernight = (s: { t: number }) => s.t >= overnight[0] && s.t <= overnight[1]
  const lowest = spo2.filter(isOvernight).reduce<{ t: number; v: number } | null>(
    (lo, s) => (lo === null || percent(s.v) < percent(lo.v) ? s : lo), null)
  const sleepingHr = mean(heart.filter(isOvernight).map((s) => s.v))

  const segments = (watchEntry?.rows ?? []).map((r) => ({
    stage: STAGE[r.value!], start: iso(r.started_us / 1000), end: iso(r.ended_us! / 1000),
  }))
  const asleepFrom = watch ? Date.parse(watch.start) : null
  const asleepTo = watch ? Date.parse(watch.end) : null
  const awakenings = asleepFrom === null ? 0
    : segments.filter((s) => s.stage === 'awake' && Date.parse(s.start) > asleepFrom && Date.parse(s.end) < asleepTo!).length

  const events = eventRows.rows.map((r) => ({
    type: r.type,
    category: CATEGORY_OF[r.type] ?? null,
    start: iso(pgTimestampMs(r.started_at)),
    end: r.ended_at ? iso(pgTimestampMs(r.ended_at)) : null,
    duration_s: r.value === null ? null : Number(r.value),
  }))
  let cpapOut = null
  if (cpap) {
    const { events: tally, ...numbers } = cpap
    const usage = cpap.usage_hours
    const counts = Object.fromEntries(AHI_CATEGORIES.map((c) =>
      [c, { count: tally[c], per_hour: usage ? pyRound(tally[c] / usage, 2) : null }])) as Record<EventCategory, { count: number; per_hour: number | null }>
    cpapOut = { ...numbers, counts: { ...counts, other: tally.other }, events }
  }

  return {
    date,
    window: { start: iso(from), end: iso(to) },
    watch: watch ? { ...watch, segments, awakenings } : null,
    cpap: cpapOut,
    heart_rate: heart.map((s) => ({ t: iso(s.t), bpm: pyRound(s.v, 1) })),
    leak: leakByMinute(leakRows.rows),
    spo2: spo2.map((s) => ({ t: iso(s.t), pct: pyRound(percent(s.v), 1) })),
    spo2_min: lowest ? { pct: pyRound(percent(lowest.v), 1), at: iso(lowest.t) } : null,
    hrv_avg_ms: round(mean(hrv.map((s) => s.v)), 1),
    sleeping_hr_avg: round(sleepingHr, 1),
    prev,
    next,
  }
}

/**
 * The Night's leak per clock minute (L/min), from its cpap.leak_trace Samples, oldest first. A
 * minute two sessions share (a mask-off and back on within it) is the mean of their values.
 */
function leakByMinute(rows: { metadata: { minute0?: unknown; lpm?: unknown } | null }[]): { t: string; lpm: number }[] {
  const byMinute = new Map<number, number[]>()
  for (const { metadata } of rows) {
    const start = Date.parse(String(metadata?.minute0))
    if (!Number.isFinite(start) || !Array.isArray(metadata?.lpm)) continue
    metadata.lpm.forEach((v: unknown, i: number) => {
      if (typeof v !== 'number' || !Number.isFinite(v)) return
      const t = start + i * 60_000
      byMinute.set(t, [...(byMinute.get(t) ?? []), v])
    })
  }
  return [...byMinute].sort(([a], [b]) => a - b).map(([t, values]) => ({ t: iso(t), lpm: pyRound(mean(values)!, 1) }))
}

/**
 * GET /api/nights?days=7|30|90|365 (or from=YYYY-MM-DD&to=YYYY-MM-DD) -> { days, from, to, time_zone,
 * latest_cpap_night, nights (newest first), summary }.
 * GET /api/nights/YYYY-MM-DD -> { time_zone, ...one Night in full }, or 404 when nothing was recorded
 * for it. Both open with `Authorization: Bearer <read key>`, as /api/dashboard does. `tz` is
 * HEALTH4AI_TZ.
 */
export async function handleNights(req: Request, getDb: () => Queryable, tz = 'UTC'): Promise<Response> {
  const ctx = await openForReading(req, getDb, tz)
  if (ctx instanceof Response) return ctx
  const url = new URL(req.url)
  const date = url.pathname.match(/^\/api\/nights\/([^/]+)\/?$/)?.[1]
  if (date !== undefined) {
    if (!isPaddedIsoDate(date)) return json({ error: 'The Night must be a date: YYYY-MM-DD' }, 400)
    const night = await nightDetail(ctx, date)
    return night ? privateJson({ time_zone: tz, ...night }) : json({ error: 'Nothing was recorded for this Night' }, 404)
  }
  const period = parsePeriod(url.searchParams, ctx.days)
  if (typeof period === 'string') return json({ error: period }, 400)
  return privateJson({ days: period.days, from: period.from, to: period.to, time_zone: tz, ...await nightsSummary(ctx, period.from, period.to) })
}

/** GET /api/nights, as the dashboard reads it. */
export type NightsResponse = Awaited<ReturnType<typeof nightsSummary>> & { days: number | null; from: string; to: string; time_zone: string }
/** GET /api/nights/:date, as the Night view reads it. */
export type NightResponse = NonNullable<Awaited<ReturnType<typeof nightDetail>>> & { time_zone: string }
