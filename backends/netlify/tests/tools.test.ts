// Row caps and argument bounds in the MCP tools, against a local Netlify Database. Expected values
// come from the seeded data itself (720 rows of 10 steps; 70 five-minute stages a night), the same
// cases mcp-server/tests/test_row_caps.py checks against the Python tools.

import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { NetlifyDB } from '@netlify/database-dev'
import pg from 'pg'
import { ensureOwner, upsertDeviceRows } from '../src/store.ts'
import { Days } from '../src/mcp/days.ts'
import { getCoachingBrief, getDailySnapshot, getHealthSummary, getSleep, getWorkouts, type ToolContext } from '../src/mcp/tools.ts'

let db: NetlifyDB
let pool: pg.Pool
let ctx: ToolContext
const H = 3_600_000
const D = 86_400_000
// Six in the morning UTC, at most a day ago (the tools' clock is this, through ctx.days): a fixture
// night (bedtime 8 h before NOW, 5 h 50 min long) then runs 22:00-03:50 UTC and never straddles the
// noon boundary between Nights, whatever time of day the suite runs.
const NOW = Math.floor((Date.now() - 6 * H) / D) * D + 6 * H

beforeAll(async () => {
  db = new NetlifyDB({ logger: () => {} })
  const connectionString = await db.start()
  await db.applyMigrations('./netlify/database/migrations')
  pool = new pg.Pool({ connectionString, max: 1 })
  ctx = { db: pool, userId: await ensureOwner(pool), days: new Days('UTC', () => NOW) }
})

afterAll(async () => {
  await pool?.end()
  await db?.stop()
})

beforeEach(async () => {
  await pool.query('TRUNCATE healthkit_metrics')
})

async function insert(rows: (readonly [string, number, string, string, number, number | null])[]) {
  await upsertDeviceRows(pool, rows.map(([metric_type, value, unit, source_device, start, end]) => ({
    user_id: ctx.userId, metric_type, value, unit, source_device, metadata: null,
    started_at: new Date(start).toISOString(), ended_at: end === null ? null : new Date(end).toISOString(),
  })))
}

test('a 30-day summary counts every hourly step row', async () => {
  await insert(Array.from({ length: 720 }, (_, h) =>
    ['HKQuantityTypeIdentifierStepCount', 10, 'count', 'HealthKit (all sources)', NOW - h * H - 30 * 60_000, null] as const))
  const out: any = await getHealthSummary(ctx, 30)
  expect(out.steps.total).toBe(7200)
  expect(out.steps.days_with_data).toBeGreaterThanOrEqual(30)
})

test('two trackers for a week keep every night complete', async () => {
  const rows: [string, number, string, string, number, number][] = []
  for (let n = 1; n <= 10; n++) {
    const bedtime = NOW - n * D - 8 * H
    for (const device of ['Oura Ring', 'Apple Watch']) {
      for (let i = 0; i < 70; i++) {
        const start = bedtime + i * 5 * 60_000
        rows.push(['HKCategoryTypeIdentifierSleepAnalysis', 3, '', device, start, start + 5 * 60_000])
      }
    }
  }
  await insert(rows)
  const out: any = await getSleep(ctx, 7)
  // Nights 1-6 end inside the 7-day window; night 7 ended 2h10m before its edge.
  expect(out.nights.length).toBe(6)
  expect(new Set(out.nights.map((n: any) => n.source))).toEqual(new Set(['Oura Ring']))
  expect(out.nights.map((n: any) => n.total_minutes)).toEqual(out.nights.map(() => 350))
})

// America/Toronto (EDT, UTC-4): asleep 01:12-08:35 on 2026-10-24, which the noon rule dates to the
// 23rd: 108 + 60 + 144 + 131 = 443 minutes (core 239, deep 60, REM 144).
const stage = (value: number, start: string, end: string) =>
  ['HKCategoryTypeIdentifierSleepAnalysis', value, '', 'Apple Watch', Date.parse(start), Date.parse(end)] as const
const LAST_NIGHT = [
  stage(3, '2026-10-24T05:12:00Z', '2026-10-24T07:00:00Z'), // core 01:12-03:00
  stage(4, '2026-10-24T07:00:00Z', '2026-10-24T08:00:00Z'), // deep
  stage(5, '2026-10-24T08:00:00Z', '2026-10-24T10:24:00Z'), // REM to 06:24
  stage(3, '2026-10-24T10:24:00Z', '2026-10-24T12:35:00Z'), // core 06:24-08:35
]
const torontoAt = (iso: string): ToolContext => ({ ...ctx, days: new Days('America/Toronto', () => Date.parse(iso)) })

test('a Night runs noon to noon: sleep until 08:35 is one Night, an afternoon nap starts the next', async () => {
  // The next day at noon: a 15:00 nap on the 24th belongs to the (now finished) Night of the 24th.
  await insert([...LAST_NIGHT, stage(3, '2026-10-24T19:00:00Z', '2026-10-24T19:30:00Z')])
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect(out.nights.map((n: any) => [n.date, n.total_minutes, n.stages])).toEqual([
    ['2026-10-24', 30, { core: 30 }],
    ['2026-10-23', 443, { core: 239, deep: 60, rem: 144 }],
  ])
})

test("today's Night is left out until it has happened", async () => {
  // 16:00 on the 24th, after a 13:00-13:30 nap: the nap is in the Night of the 24th, still to come.
  await insert([...LAST_NIGHT, stage(3, '2026-10-24T17:00:00Z', '2026-10-24T17:30:00Z')])
  const afternoon: any = await getSleep(torontoAt('2026-10-24T20:00:00Z'), 7)
  expect(afternoon.nights.map((n: any) => [n.date, n.total_minutes])).toEqual([['2026-10-23', 443]])
  expect(afternoon.avg_sleep_hours).toBe(7.4) // 443 / 60 = 7.38
  const brief: any = await getCoachingBrief(torontoAt('2026-10-24T20:00:00Z'))
  expect(brief.sleep).toMatchObject({ nights_tracked: 1, avg_hours_last_7_nights: 7.4 })
  // 09:00 on the 24th: last night, dated the 23rd, is listed.
  const morning: any = await getSleep(torontoAt('2026-10-24T13:00:00Z'), 7)
  expect(morning.nights.map((n: any) => [n.date, n.total_minutes])).toEqual([['2026-10-23', 443]])
})

// A Watch can store a coarse stage and, later, a finer version of the same span (a Core with an
// Awake inside it). Counting both doubles that span. Where stages overlap, the shorter one wins:
// core 01:12-02:00, then a coarse core 02:00-03:00 beside the finer core 02:00:30-02:30, awake
// 02:30-02:40 and core 02:40-03:00 (all EDT; two rows from one source cannot start at the same
// instant). The coarse core keeps only 02:00-02:00:30, so asleep is 48 + 0.5 + 29.5 + 20 = 98
// minutes, not 158.
const OVERLAPPING = [
  stage(3, '2026-10-24T05:12:00Z', '2026-10-24T06:00:00Z'),
  stage(3, '2026-10-24T06:00:00Z', '2026-10-24T07:00:00Z'), // coarse
  stage(3, '2026-10-24T06:00:30Z', '2026-10-24T06:30:00Z'),
  stage(2, '2026-10-24T06:30:00Z', '2026-10-24T06:40:00Z'),
  stage(3, '2026-10-24T06:40:00Z', '2026-10-24T07:00:00Z'),
]

test('overlapping stages from one source are counted once, the finer stage winning', async () => {
  await insert(OVERLAPPING)
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect(out.nights.map((n: any) => [n.date, n.total_minutes, n.stages])).toEqual([['2026-10-23', 98, { core: 98 }]])
  // Newest first, as get_sleep lists segments.
  expect(out.nights[0].segments.map((s: any) => [s.started_at, s.ended_at, s.duration_minutes])).toEqual([
    ['2026-10-24 06:40:00+00:00', '2026-10-24 07:00:00+00:00', 20],
    ['2026-10-24 06:00:30+00:00', '2026-10-24 06:30:00+00:00', 29.5],
    ['2026-10-24 06:00:00+00:00', '2026-10-24 06:00:30+00:00', 0.5],
    ['2026-10-24 05:12:00+00:00', '2026-10-24 06:00:00+00:00', 48],
  ])
  const brief: any = await getCoachingBrief(torontoAt('2026-10-25T16:00:00Z'))
  expect(brief.sleep.avg_hours_last_7_nights).toBe(1.6) // 98 / 60 = 1.63
})

test('a stage split in two by a finer row keeps get_sleep\'s newest-first order', async () => {
  // Core 01:12-02:12 EDT with awake 01:32-01:42 inside it: the core becomes 01:12-01:32 and 01:42-02:12.
  await insert([stage(3, '2026-10-24T05:12:00Z', '2026-10-24T06:12:00Z'), stage(2, '2026-10-24T05:32:00Z', '2026-10-24T05:42:00Z')])
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect(out.nights[0].total_minutes).toBe(50)
  expect(out.nights[0].segments.map((s: any) => [s.started_at, s.ended_at])).toEqual([
    ['2026-10-24 05:42:00+00:00', '2026-10-24 06:12:00+00:00'],
    ['2026-10-24 05:12:00+00:00', '2026-10-24 05:32:00+00:00'],
  ])
})

test('a row that takes no time or ends before it starts does not split the stage around it', async () => {
  // Core 01:00-03:00 EDT, two hours, with an awake at 02:00-02:00 and one written as 02:30-02:00.
  // A separate rem 02:50-03:10 overlaps it, so the night is 01:00-03:10: 130 minutes.
  await insert([stage(3, '2026-10-24T05:00:00Z', '2026-10-24T07:00:00Z'), stage(2, '2026-10-24T06:00:00Z', '2026-10-24T06:00:00Z'),
    stage(2, '2026-10-24T06:30:00Z', '2026-10-24T06:00:00Z'), stage(5, '2026-10-24T06:50:00Z', '2026-10-24T07:10:00Z')])
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect([out.nights[0].total_minutes, out.nights[0].stages]).toEqual([130, { core: 110, rem: 20 }])
  expect(out.nights[0].segments).toHaveLength(2)
})

test('a Night whose only stage shorter awake rows cover entirely is no Night of sleep', async () => {
  // Core 02:00-02:10 EDT, awake 01:59-02:05 and 02:05-02:11: both awake rows are shorter and win.
  await insert([stage(3, '2026-10-24T06:00:00Z', '2026-10-24T06:10:00Z'), stage(2, '2026-10-24T05:59:00Z', '2026-10-24T06:05:00Z'),
    stage(2, '2026-10-24T06:05:00Z', '2026-10-24T06:11:00Z')])
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect(out.nights).toEqual([])
})

test('a source whose stages awake rows cover entirely gives way to the next-ranked source', async () => {
  // The Watch (ranked above Garmin) has core 02:00-02:10 EDT covered by its awake 01:59-02:05 and
  // 02:05-02:11, so it has no stage time. Garmin's core 02:00-02:40 EDT, 40 minutes, is the Night.
  const garmin = (value: number, start: string, end: string) =>
    ['HKCategoryTypeIdentifierSleepAnalysis', value, '', 'Garmin', Date.parse(start), Date.parse(end)] as const
  await insert([stage(3, '2026-10-24T06:00:00Z', '2026-10-24T06:10:00Z'), stage(2, '2026-10-24T05:59:00Z', '2026-10-24T06:05:00Z'),
    stage(2, '2026-10-24T06:05:00Z', '2026-10-24T06:11:00Z'), garmin(3, '2026-10-24T06:00:00Z', '2026-10-24T06:40:00Z')])
  const out: any = await getSleep(torontoAt('2026-10-25T16:00:00Z'), 7)
  expect(out.nights.map((n: any) => [n.date, n.total_minutes, n.source])).toEqual([['2026-10-23', 40, 'Garmin']])
})

test('workouts and sleep clamp their arguments instead of failing', async () => {
  await expect(getWorkouts(ctx, 1e12, 1e9)).resolves.toMatchObject({ total_workouts: 0 })
  await expect(getSleep(ctx, 1e12)).resolves.toMatchObject({ nights: [] })
})

test('long windows list segments only for nights that ended in the last seven days', async () => {
  const rows: [string, number, string, string, number, number][] = []
  for (let n = 1; n <= 10; n++) {
    for (let i = 0; i < 70; i++) {
      const start = NOW - n * D - 8 * H + i * 5 * 60_000
      rows.push(['HKCategoryTypeIdentifierSleepAnalysis', 3, '', 'Oura Ring', start, start + 5 * 60_000])
    }
  }
  await insert(rows)
  const out: any = await getSleep(ctx, 14)
  expect(out.nights).toHaveLength(10)
  // Night n ends 2 h 10 min before NOW minus n days, so nights 1-6 ended in the last 7 days.
  expect(out.nights.slice(0, 6).every((n: any) => n.segments?.length === 70)).toBe(true)
  expect(out.nights.slice(6).some((n: any) => 'segments' in n)).toBe(false)
  expect(out.segments_note).toMatch(/ended in the last 7 days/)
  expect('covered_since' in out).toBe(false)
})

test('the coaching brief counts every row in its windows', async () => {
  // The fixture of test_coaching_brief_counts_every_row_in_its_windows in test_row_caps.py.
  const rows: [string, number, string, string, number, number | null][] = []
  const midnight = Math.floor(NOW / D) * D // ctx days are UTC
  for (let k = 1; k <= 6; k++) {
    for (let i = 0; i < 100; i++) rows.push(['HKQuantityTypeIdentifierStepCount', 10, 'count', 'iPhone', midnight - k * D + 12 * H + i * 60_000, null])
  }
  for (let i = 0; i < 60; i++) rows.push(['HKWorkoutTypeIdentifier', 0, '', 'Apple Watch', NOW - (11 * i + 1) * H, null])
  for (let n = 1; n <= 7; n++) {
    for (const device of ['Oura Ring', 'Apple Watch']) {
      for (let i = 0; i < 70; i++) {
        const start = NOW - n * D - 8 * H + i * 5 * 60_000
        rows.push(['HKCategoryTypeIdentifierSleepAnalysis', 3, '', device, start, start + 5 * 60_000])
      }
    }
  }
  for (let i = 0; i < 59; i++) rows.push(['HKQuantityTypeIdentifierBodyMass', 70 + i / 100, 'kg', 'Withings', NOW - (12 * i + 1) * H, null])
  await insert(rows)
  const out: any = await getCoachingBrief(ctx)
  expect(out.training_load_30d.total_workouts).toBe(60)
  expect(out.data_status.workouts_30d).toBe(60)
  expect(out.data_status.sleep_rows_14d).toBe(980)
  // Night 7 ended 2 h 10 min before the 7-day window began, so the brief counts nights 1-6.
  expect(out.sleep.nights_tracked).toBe(6)
  expect(out.fitness_markers.weight_kg_30d_ago).toBe(70.58) // the oldest of the 59, the nearest 30 days ago
  expect(out.activity_7d.avg_daily_steps).toBe(1000) // 100 x 10 steps on each of 6 days
})

test('the coaching brief means 7 days by "7d" and reports weight in kg', async () => {
  // The fixtures of mcp-server/tests/test_coaching_brief_windows.py.
  const rows: [string, number, string, string, number, number | null][] = []
  for (let i = 0; i < 10; i++) rows.push(['HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 60, 'ms', 'Apple Watch', NOW - (4 * i + 1) * H, null])
  for (let i = 0; i < 5; i++) rows.push(['HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 40, 'ms', 'Apple Watch', NOW - (240 + i) * H, null])
  for (let d = 0; d < 13; d++) rows.push(['HKQuantityTypeIdentifierRestingHeartRate', d < 7 ? 50 : 60, 'count/min', 'Apple Watch', NOW - (24 * d + 3) * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 72650, 'g', 'iPhone', NOW - 1 * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 160, 'lb', 'Scale', NOW - 50 * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 1, 'furlong', 'Odd', NOW - 60 * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 11, 'st', 'Scale', NOW - 24 * 30 * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 160, 'lb', 'Scale', NOW - 24 * 32 * H, null])
  rows.push(['HKQuantityTypeIdentifierBodyMass', 72.4, 'kg', 'Withings', NOW - 24 * 40 * H, null])
  await insert(rows)
  const out: any = await getCoachingBrief(ctx)
  expect(out.recovery.hrv_7d_avg_ms).toBe(60)
  expect(out.recovery.hrv_delta_vs_prior_week_ms).toBe(20)
  expect(out.recovery.hrv_trend).toBe('improving')
  expect(out.recovery.resting_hr_7d_avg_bpm).toBe(50)
  expect(out.fitness_markers.weight_kg_latest).toBe(72.65) // 72650 g
  // The day nearest 30 days ago: 30 days old beats 32; 11 st = 69.85322498 kg.
  expect(out.fitness_markers.weight_kg_30d_ago).toBe(69.85)
})

test('daily snapshot highlights do not depend on the 1000-row listing', async () => {
  // Yesterday (UTC, as ctx days are): 1000 mindful-session rows list before every quantity type, so
  // the listing stops before the steps. Two step rows of 400 and 600, and a body mass of 154 lb.
  const day = Math.floor(NOW / D) * D - D
  await insert([
    ...Array.from({ length: 1000 }, (_, i) => ['HKCategoryTypeIdentifierMindfulSession', 1, '', 'iPhone', day + i * 60_000, day + i * 60_000 + 30_000] as const),
    ['HKQuantityTypeIdentifierStepCount', 400, 'count', 'iPhone', day + 20 * H, null],
    ['HKQuantityTypeIdentifierStepCount', 600, 'count', 'iPhone', day + 21 * H, null],
    ['HKQuantityTypeIdentifierBodyMass', 154, 'lb', 'Withings', day + 22 * H, null],
  ])
  const out: any = await getDailySnapshot(ctx, new Date(day).toISOString().slice(0, 10))
  expect(out.truncated).toBe(true)
  expect(out.highlights.steps).toBe(1000)
  expect(out.highlights.weight_kg).toBe(69.85) // 154 x 0.45359237 = 69.853
  expect(out.metrics_present).toEqual(expect.arrayContaining(['HKQuantityTypeIdentifierStepCount', 'HKQuantityTypeIdentifierBodyMass']))
})

test('an unpadded date reads the same day as its padded form', async () => {
  const padded: any = await getDailySnapshot(ctx, '2026-01-05')
  const unpadded: any = await getDailySnapshot(ctx, '2026-1-5')
  expect(unpadded.date).toBe('2026-01-05')
  expect(unpadded).toEqual(padded)
})

test('with no weigh-in in the last 30 days the brief gives neither weight', async () => {
  await insert([['HKQuantityTypeIdentifierBodyMass', 72, 'kg', 'Withings', NOW - 33 * D, null]])
  const out: any = await getCoachingBrief(ctx)
  expect([out.fitness_markers.weight_kg_latest, out.fitness_markers.weight_kg_30d_ago]).toEqual([null, null])
})

test('the health summary counts sleep rows and workout types in SQL', async () => {
  await insert([
    ['HKCategoryTypeIdentifierSleepAnalysis', 3, '', 'Apple Watch', NOW - 2 * D, NOW - 2 * D + H],
    ['HKCategoryTypeIdentifierSleepAnalysis', 4, '', 'Apple Watch', NOW - 2 * D + H, NOW - 2 * D + 2 * H],
    ['HKWorkoutTypeIdentifier', 0, '', 'Apple Watch', NOW - 3 * D, null],
  ])
  const out: any = await getHealthSummary(ctx, 7)
  // insert() writes no metadata, so no sleep row mentions sleep there, and the workout type is unknown.
  expect(out.sleep).toEqual({ total_records: 2, stage_records: 0 })
  expect(out.workouts).toEqual({ count: 1, types: ['unknown'] })
})

test('an Apple Watch name with a no-break space still ranks as Apple Watch', async () => {
  const watch = 'Synthetic\u2019s Apple\u00a0Watch'
  const start = NOW - 2 * D
  await insert([
    ['HKCategoryTypeIdentifierSleepAnalysis', 3, '', watch, start, start + H],
    // Garmin ranks below the Watch even with more stage records.
    ['HKCategoryTypeIdentifierSleepAnalysis', 3, '', 'Garmin', start, start + H],
    ['HKCategoryTypeIdentifierSleepAnalysis', 4, '', 'Garmin', start + H, start + 2 * H],
  ])
  const out: any = await getSleep(ctx, 7)
  expect(out.nights.map((n: any) => n.source)).toEqual([watch])
})
