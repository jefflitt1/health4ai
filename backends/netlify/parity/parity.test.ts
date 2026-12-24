// Parity: the TypeScript tools, called over MCP through /mcp's handler, must return what the
// Python tools in mcp-server/ return for the same database. The Python server is the reference;
// no expected value here is written by hand.
//
// Opt-in, because it needs uv, Postgres (`mise exec postgres@18`) and the Python dependencies:
// `pnpm test:parity`. Python is pinned to 3.13: from 3.12 its sum() is compensated, as pySum is.
// It runs on a throwaway real Postgres cluster, not the PGlite dev database:
// psycopg2 cannot talk to PGlite's server ("server didn't return client encoding").

import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import type pg from 'pg'
import { startThrowawayPostgres, type ThrowawayPostgres } from './postgres.ts'
import { ensureOwner, issueDeviceKey } from '../src/store.ts'
import { handleMcp } from '../src/mcp/handler.ts'
import { Days, addDays } from '../src/mcp/days.ts'

const TZ = 'America/Toronto'
const MCP_SERVER_DIR = fileURLToPath(new URL('../../../mcp-server', import.meta.url))
const H = 3_600_000
const D = 86_400_000

let cluster: ThrowawayPostgres | undefined
let pool: pg.Pool
let connectionString: string
let owner: string
let readKey: string

beforeAll(async () => {
  if (!process.env.PARITY) return
  cluster = await startThrowawayPostgres()
  pool = cluster.pool
  connectionString = cluster.connectionString
  owner = await ensureOwner(pool)
  readKey = (await issueDeviceKey(pool, owner, 'parity', 'read')).key
  await seed(pool, owner)
}, 60_000)

afterAll(async () => {
  await cluster?.stop()
})

async function seed(pool: pg.Pool, userId: string) {
  const now = Date.now()
  const rows: unknown[][] = []
  const add = (metric: string, value: number | null, unit: string, device: string, startMs: number,
               endMs: number | null, metadata: object | null = null, uid = userId) =>
    rows.push([uid, metric, value, unit, device, new Date(startMs).toISOString(),
               endMs === null ? null : new Date(endMs).toISOString(), metadata && JSON.stringify(metadata)])

  // Every instant sits hours away from any "now minus N days" edge, so the two runs, seconds
  // apart, see the same windows.
  for (let k = 0; k < 40; k++) {
    const t = now - k * D - 2 * H
    add('HKQuantityTypeIdentifierStepCount', 500 + k * 37.5, 'count', 'HealthKit (all sources)', t, t + H,
        { h4ai_aggregation: 'hkstatistics_cumulative_sum_hourly' })
    add('HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 40 + (k % 7) * 1.15, 'ms', 'Apple Watch', t - 5 * H, t - 5 * H)
    if (k % 3 === 0) add('HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 47.333, 'ms', 'Apple Watch', t - 9 * H, t - 9 * H)
    add('HKQuantityTypeIdentifierRestingHeartRate', 50 + (k % 5), 'count/min', 'Apple Watch', t - 3 * H, t - 3 * H)
  }
  for (let k = 1; k <= 2; k++) add('HKQuantityTypeIdentifierStepCount', 123.45, 'count', 'iPhone', now - k * D - 7 * H, now - k * D - 6.5 * H)
  // A month of hourly rows: more than the old 500-row cap in get_health_summary.
  for (let h = 0; h < 720; h++) add('HKQuantityTypeIdentifierStepCount', 7.25, 'count', 'iPhone', now - h * H - 20 * 60_000, now - h * H - 10 * 60_000)
  for (let i = 0; i < 10; i++) {
    const t = now - i * 7 * H - 30 * 60_000
    add('HKQuantityTypeIdentifierHeartRate', 60 + i * 2.55, 'count/min', 'Apple Watch', t, t, i % 2 ? { HKWasUserEntered: 1 } : null)
  }
  // Sleep: Oura and Apple Watch both on some nights, iPhone in-bed rows, one Garmin-only night.
  for (let n = 1; n <= 5; n++) {
    const bed = now - n * D - 10 * H
    const sources = n === 4 ? ['Garmin Venu'] : n % 2 ? ["Sam's Apple Watch", 'Oura Ring'] : ["Sam's Apple Watch"]
    for (const device of sources) {
      let t = bed
      for (const [stage, mins] of [[3, 91.5], [4, 47.25], [5, 33.333], [3, 120], [2, 10]] as const) {
        add('HKCategoryTypeIdentifierSleepAnalysis', stage, '', device, t, t + mins * 60_000, { HKMetadataKeySleepSource: device })
        t += mins * 60_000
      }
    }
    add('HKCategoryTypeIdentifierSleepAnalysis', 0, '', 'iPhone', bed - 20 * 60_000, bed + 6 * H, null)
  }
  // One source storing a coarse stage and a finer record of the same span: each minute counts once.
  const coarse = now - 6 * D - 10 * H
  for (const [stage, from, to] of [[3, 0, 120], [3, 10, 40], [2, 40, 55.5], [5, 55.5, 90]] as const) {
    add('HKCategoryTypeIdentifierSleepAnalysis', stage, '', 'Oura Ring', coarse + from * 60_000, coarse + to * 60_000, null)
  }
  // Rows that take no time, or end before they start, must not split the stage around them.
  for (const [value, from, to] of [[2, 100, 100], [2, 110, 95]] as const) {
    add('HKCategoryTypeIdentifierSleepAnalysis', value, '', 'Oura Ring', coarse + from * 60_000, coarse + to * 60_000, null)
  }
  const workouts: [number, object][] = [
    [2, { workout_type: 'running', duration_seconds: 1834.5, total_distance_meters: 5012.345, total_energy_burned_cal: 412.7 }],
    [5, { workout_type: 'yoga', duration_seconds: 2700, total_energy_burned_cal: 150 }],
    [9, { duration_seconds: 600 }],
    [12, { workout_type: 'cycling', duration_seconds: 3600, workout_uuid: '6F1C2B0E-0000-4000-8000-000000000012',
           workout_events: [{ type: 'pause', start: '2026-01-01T10:00:00Z' }], workout_events_total: 3, workout_events_truncated: true }],
  ]
  for (const [k, meta] of workouts) add('HKWorkoutTypeIdentifier', null, '', 'Apple Watch', now - k * D - 4 * H, now - k * D - 3 * H, meta)
  // Body mass in three units, all reported in kg: grams the same day as a kg reading (one day,
  // weighted by readings), and pounds 31 days ago for the coaching brief's weight 30 days ago.
  for (const k of [1, 6, 20]) add('HKQuantityTypeIdentifierBodyMass', 72.4 + k / 10, 'kg', 'Withings', now - k * D - 5 * H, null)
  add('HKQuantityTypeIdentifierBodyMass', 72_650, 'g', 'iPhone', now - 3 * D - 5 * H, null)
  add('HKQuantityTypeIdentifierBodyMass', 72_300, 'g', 'iPhone', now - 1 * D - 5 * H + 60_000, null)
  add('HKQuantityTypeIdentifierBodyMass', 160, 'lb', 'Scale', now - 31 * D - 5 * H, null)
  // Active energy for the coaching brief; a VO2Max reading only older than the raw window.
  for (let h = 0; h < 72; h++) add('HKQuantityTypeIdentifierActiveEnergyBurned', 20.125 + (h % 9), 'kcal', 'Apple Watch', now - h * H - 40 * 60_000, now - h * H - 35 * 60_000)
  add('HKQuantityTypeIdentifierVO2Max', 43.7, 'mL/min·kg', 'Apple Watch', now - 45 * D - 2 * H, null)
  // Someone else's data must never appear.
  const other = (await pool.query(`INSERT INTO people (display_name) VALUES ('Other') RETURNING id`)).rows[0].id
  add('HKQuantityTypeIdentifierStepCount', 99999, 'count', 'iPhone', now - D - 2 * H, now - D - H, null, other)

  for (const r of rows) {
    await pool.query(
      `INSERT INTO healthkit_metrics (user_id, metric_type, value, unit, source_device, started_at, ended_at, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, r)
  }
  // Daily summaries older than the 30-day raw window, to exercise the summary tier.
  const days = new Days(TZ)
  const today = days.today()
  for (const [metric, k, avg, sumV, n, unit] of [
    ['HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 35, 44.4, 88.8, 2, 'ms'],
    ['HKQuantityTypeIdentifierStepCount', 38, 4321, 4321, 1, 'count'],
    ['HKQuantityTypeIdentifierVO2Max', 100, 41.2, 41.2, 1, 'mL/min·kg'],
  ] as const) {
    await pool.query(
      `INSERT INTO healthkit_daily_summaries (user_id, metric_type, summary_date, avg_value, min_value, max_value, sum_value, sample_count, unit)
       VALUES ($1, $2, $3, $4, $4, $4, $5, $6, $7)`, [userId, metric, addDays(today, -k), avg, sumV, n, unit])
  }
}

async function callTs(name: string, args: Record<string, unknown>) {
  const res = await handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${readKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), () => pool, TZ)
  const body = await res.json()
  if (!body.result) throw new Error(`MCP error for ${name}: ${JSON.stringify(body)}`)
  return JSON.parse(body.result.content[0].text)
}

async function callPython(calls: [string, Record<string, unknown>][] | 'list_tools'): Promise<unknown[]> {
  const { stdout } = await promisify(execFile)('uv', [
    'run', '-q', '--no-project', '--python', '3.13', '--with', 'fastmcp>=2', '--with', 'psycopg2-binary', '--with', 'python-dotenv',
    'python', 'parity/run_python.py', MCP_SERVER_DIR, calls === 'list_tools' ? calls : JSON.stringify(calls),
  ], {
    env: { ...process.env, DATABASE_URL: connectionString, HEALTHKIT_USER_ID: owner, HEALTH4AI_TZ: TZ },
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}

/** Fields that legitimately differ between two runs, or whose Python order is a set's. */
function normalise(name: string, r: any) {
  const copy = structuredClone(r)
  delete copy.data_as_of
  if (name === 'get_health_summary') copy.workouts.types.sort()
  if (name === 'get_coaching_brief') {
    delete copy.generated_at
    delete copy.data_status.hours_since_newest_sample
  }
  return copy
}

describe.runIf(process.env.PARITY)('TypeScript tools match the Python tools', () => {
  const today = new Days(TZ).today()
  const calls: [string, Record<string, unknown>][] = [
    ['get_health_summary', { days: 7 }],
    ['get_health_summary', { days: 30 }],
    ['get_health_summary', { days: 40 }],
    ['get_sleep', { days: 7 }],
    ['get_sleep', { days: 3 }],
    ['get_sleep', { days: 30 }],
    ['get_sleep', { days: 1_000_000_000 }],
    ['get_hrv_trend', { days: 30 }],
    ['get_hrv_trend', { days: 40 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierStepCount', days: 7 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierStepCount', days: 40 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierHeartRate', days: 3 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierHeartRate', days: 7, limit: 5 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierBodyMass', days: 40 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierBodyMass', days: 7 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierActiveEnergyBurned', days: 7 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierOxygenSaturation', days: 7 }],
    ['query_metric', { metric_type: 'HKQuantityTypeIdentifierDistanceWalkingRunning', days: 7 }],
    ['get_workouts', { days: 30 }],
    ['get_workouts', { days: 30, limit: 2 }],
    ['get_workouts', { days: 1_000_000_000, limit: 1_000_000_000 }],
    ['get_daily_snapshot', { date: today }],
    ['get_daily_snapshot', { date: addDays(today, -2) }],
    ['get_daily_snapshot', { date: addDays(today, -35) }],
    ['get_daily_snapshot', { date: '2026-02-30' }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN' }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierStepCount', months: 2 }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierBodyMass', months: 1_000_000 }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierVO2Max', months: 0 }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierVO2Max', months: 6 }],
    ['get_long_term_trend', { metric_type: 'HKQuantityTypeIdentifierOxygenSaturation' }],
    ['get_coaching_brief', {}],
    ['search_records', { metric_type: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN', max_value: 45 }],
    ['search_records', { metric_type: 'HKQuantityTypeIdentifierStepCount', min_value: 1000, days: 60 }],
    ['search_records', { metric_type: 'HKQuantityTypeIdentifierStepCount', min_value: 600, max_value: 1500, limit: 3 }],
    ['search_records', { metric_type: 'HKQuantityTypeIdentifierHeartRate', days: 7 }],
    ['search_records', { metric_type: 'HKQuantityTypeIdentifierBodyMass', days: 1_000_000_000, limit: 0 }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN' }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierStepCount', days: 45 }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierRestingHeartRate', days: 7 }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierBodyMass', days: 40 }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierOxygenSaturation' }],
    ['get_metric_stats', { metric_type: 'HKQuantityTypeIdentifierDistanceWalkingRunning' }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: addDays(today, -13),
      period_a_end: addDays(today, -7), period_b_start: addDays(today, -6), period_b_end: today }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN', period_a_start: addDays(today, -39),
      period_a_end: addDays(today, -31), period_b_start: addDays(today, -9), period_b_end: today,
      label_a: 'Before', label_b: 'After' }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: '2020-01-01',
      period_a_end: '2020-01-31', period_b_start: addDays(today, -6), period_b_end: today }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierRestingHeartRate', period_a_start: addDays(today, -6),
      period_a_end: today, period_b_start: addDays(today, -13), period_b_end: addDays(today, -7),
      label_a: 'Same', label_b: 'Same' }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierRestingHeartRate', period_a_start: addDays(today, -6),
      period_a_end: today, period_b_start: addDays(today, -13), period_b_end: addDays(today, -7),
      label_a: 'metric_type', label_b: '🏃'.repeat(40) }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: today,
      period_a_end: addDays(today, -1), period_b_start: today, period_b_end: today }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: '2023-1-5',
      period_a_end: addDays(today, -1), period_b_start: today, period_b_end: today }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: '2026-02-30',
      period_a_end: today, period_b_start: today, period_b_end: today }],
    ['compare_periods', { metric_type: 'HKQuantityTypeIdentifierStepCount', period_a_start: '2019-01-01',
      period_a_end: today, period_b_start: today, period_b_end: today }],
  ]

  let python: unknown[]
  beforeAll(async () => { python = await callPython(calls) }, 300_000)

  test.each(calls.map((c, i) => [`${c[0]} ${JSON.stringify(c[1])}`, i] as const))('%s', async (_label, i) => {
    const [name, args] = calls[i]
    expect(normalise(name, await callTs(name, args))).toEqual(normalise(name, python[i]))
  })

  // get_workout_details and get_workout_routes read tables only the Supabase schema has.
  test('tools/list names and descriptions match FastMCP\'s, less the two Supabase-only tools', async () => {
    const res = await handleMcp(new Request('https://example.test/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readKey}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }), () => pool, TZ)
    const ts = Object.fromEntries((await res.json()).result.tools.map((t: any) => [t.name, t.description]))
    const { get_workout_details, get_workout_routes, ...python } =
      Object.fromEntries((await callPython('list_tools')) as [string, string][])
    expect([typeof get_workout_details, typeof get_workout_routes]).toEqual(['string', 'string'])
    expect(ts).toEqual(python)
  }, 120_000)
})
