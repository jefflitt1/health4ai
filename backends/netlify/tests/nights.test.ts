// GET /api/nights and /api/nights/:date against a local Netlify Database. Expected values are
// worked out by hand from the seeded Samples below; Nights follow the noon rule (GLOSSARY.md), the
// Watch source is chosen as get_sleep chooses it, AHI counts obstructive, central, unclassified
// apneas and hypopneas (ResMed's EVE labels), and only a read Device key opens either route.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { NetlifyDB } from '@netlify/database-dev'
import pg from 'pg'
import { handleNights } from '../src/nights.ts'
import { ensureOwner, issueDeviceKey, revokeDeviceKey, setupSecret, upsertDeviceRows } from '../src/store.ts'

const M = 60_000
const H = 3_600_000
const D = 86_400_000
let db: NetlifyDB
let pool: pg.Pool
// The Person whose Nights the tests read, and another whose data must never reach them.
let annId: string
let otherId: string
let ann: string
let other: string

beforeAll(async () => {
  db = new NetlifyDB({ logger: () => {} })
  const connectionString = await db.start()
  await db.applyMigrations('./netlify/database/migrations')
  pool = new pg.Pool({ connectionString, max: 1 })
})

afterAll(async () => {
  await pool?.end()
  await db?.stop()
})

beforeEach(async () => {
  await pool.query('TRUNCATE healthkit_metrics, healthkit_daily_summaries, device_keys, people CASCADE')
  annId = await ensureOwner(pool)
  otherId = (await pool.query<{ id: string }>(`INSERT INTO people (display_name) VALUES ('Other') RETURNING id`)).rows[0].id
  ann = (await issueDeviceKey(pool, annId, 'dashboard', 'read')).key
  other = (await issueDeviceKey(pool, otherId, 'dashboard', 'read')).key
})

async function get(key: string | null, path: string, tz = 'UTC') {
  const headers: Record<string, string> = key === null ? {} : { Authorization: `Bearer ${key}` }
  const res = await handleNights(new Request(`https://example.test${path}`, { headers }), () => pool, tz)
  return { status: res.status, cache: res.headers.get('cache-control'), body: await res.json() }
}

type Row = [metric: string, value: number | null, unit: string, startMs: number, endMs?: number, metadata?: Record<string, unknown>]
async function insert(userId: string, rows: Row[], device: string) {
  await upsertDeviceRows(pool, rows.map(([metric_type, value, unit, start, end, metadata]) => ({
    user_id: userId, metric_type, value, unit, source_device: device, metadata: metadata ?? null,
    started_at: new Date(start).toISOString(), ended_at: end === undefined ? null : new Date(end).toISOString(),
  })))
}

// Noon UTC on the day `k` days before today. Night k (UTC) runs from noon(k) to noon(k - 1).
const noon = (k: number) => Math.floor(Date.now() / D) * D - k * D + 12 * H
const dateOf = (k: number) => new Date(noon(k)).toISOString().slice(0, 10)
const at = (ms: number) => new Date(ms).toISOString()
const SLEEP = 'HKCategoryTypeIdentifierSleepAnalysis'
const SPO2 = 'HKQuantityTypeIdentifierOxygenSaturation'
const HR = 'HKQuantityTypeIdentifierHeartRate'
const HRV = 'HKQuantityTypeIdentifierHeartRateVariabilitySDNN'

/**
 * Night A = Night 2 (Watch and CPAP), Night B = Night 3 (CPAP only, under 4 h), Night C = Night 4
 * (Watch only), plus a nap today (tonight's Night, never listed) and an old CPAP Night 40.
 */
async function seed() {
  const a = noon(2) + 11 * H // 23:00 the evening of Night 2
  await insert(annId, [
    [SLEEP, 3, '', a, a + 120 * M], // core 120
    [SLEEP, 4, '', a + 120 * M, a + 180 * M], // deep 60
    [SLEEP, 2, '', a + 180 * M, a + 190 * M], // awake 10
    [SLEEP, 5, '', a + 190 * M, a + 250 * M], // REM 60
    [SLEEP, 3, '', a + 250 * M, a + 480 * M], // core 230, until 07:00
  ], 'Apple Watch')
  // A second tracker the same Night: lower priority than the Watch, so ignored, awake time included.
  await insert(annId, [[SLEEP, 3, '', a, a + 60 * M], [SLEEP, 2, '', a + 60 * M, a + 90 * M]], 'iPhone')
  const night2 = { night: dateOf(2) }
  const on = a - 10 * M // 22:50
  const off = a + 500 * M // 07:20, 8.5 h later
  await insert(annId, [
    ['cpap.ahi', 2.5, 'events/h', on, off, night2],
    ['cpap.usage_hours', 8.5, 'h', on, off, night2],
    ['cpap.leak_p95', 6, 'L/min', on, off, night2],
    ['cpap.pressure_median', 9, 'cmH2O', on, off, night2],
    ['cpap.event.obstructive_apnea', 12, 's', a + 30 * M, a + 30 * M + 12_000, night2],
    ['cpap.event.obstructive_apnea', 15, 's', a + 200 * M, a + 200 * M + 15_000, night2],
    ['cpap.event.obstructive_apnea', 11, 's', a + 300 * M, a + 300 * M + 11_000, night2],
    ['cpap.event.hypopnea', 20, 's', a + 100 * M, a + 100 * M + 20_000, night2],
    ['cpap.event.hypopnea', 18, 's', a + 400 * M, a + 400 * M + 18_000, night2],
    ['cpap.event.central_apnea', 10, 's', a + 150 * M, a + 150 * M + 10_000, night2],
    ['cpap.event.apnea', 10, 's', a + 260 * M, a + 260 * M + 10_000, night2],
    ['cpap.event.arousal', 5, 's', a + 50 * M, a + 50 * M + 5_000, night2],
    ['cpap.event.arousal', 6, 's', a + 350 * M, a + 350 * M + 6_000, night2],
  ], 'AirSense 11')
  await insert(annId, [
    [SPO2, 0.89, '%', a - 120 * M], // 21:00, before sleep: not overnight
    [SPO2, 0.95, '%', a + 60 * M], // 00:00
    [SPO2, 0.91, '%', a + 240 * M], // 03:00, the Night's lowest
    [SPO2, 0.88, '%', a + 780 * M], // 12:00 the next day: not overnight
    [HR, 55, 'count/min', a - 60 * M], // 22:00, outside the padded window
    [HR, 60, 'count/min', a + 30 * M], // 23:30
    [HR, 70, 'count/min', a + 240 * M], // 03:00
    [HR, 80, 'count/min', a + 510 * M], // 07:30: padded window only
    [HRV, 35, 'ms', a + 120 * M],
    [HRV, 25, 'ms', a + 300 * M],
    [HRV, 50, 'ms', a + 780 * M], // midday, not overnight
  ], 'Apple Watch')

  const b = noon(3) + 11.5 * H // 23:30 the evening of Night 3, mask off at 03:00
  const night3 = { night: dateOf(3) }
  await insert(annId, [
    ['cpap.ahi', 6, 'events/h', b, b + 3.5 * H, night3],
    ['cpap.usage_hours', 3.5, 'h', b, b + 3.5 * H, night3],
    ['cpap.leak_p95', 10, 'L/min', b, b + 3.5 * H, night3],
    ['cpap.pressure_median', 9.5, 'cmH2O', b, b + 3.5 * H, night3],
  ], 'AirSense 11')

  const c = noon(4) + 12 * H // 00:00 after the evening of Night 4: still Night 4 by the noon rule
  await insert(annId, [[SLEEP, 3, '', c, c + 360 * M], [SPO2, 0.93, '%', c + 120 * M]], 'Apple Watch')

  await insert(annId, [[SLEEP, 3, '', noon(0) + 2 * H, noon(0) + 3 * H]], 'Apple Watch') // today's nap
  await insert(annId, [['cpap.usage_hours', 7, 'h', noon(40) + 11 * H, noon(40) + 18 * H, { night: dateOf(40) }]], 'AirSense 11')
}

describe('who may see what', () => {
  test('only an active read key opens the list or a Night', async () => {
    await seed()
    const phone = (await issueDeviceKey(pool, annId, 'phone', 'write')).key
    const gone = await issueDeviceKey(pool, annId, 'old laptop', 'read')
    await revokeDeviceKey(pool, annId, gone.id)
    for (const path of ['/api/nights', `/api/nights/${dateOf(2)}`]) {
      expect(await get(null, path)).toMatchObject({ status: 401, body: { error: 'Missing Authorization header' } })
      for (const key of [phone, gone.key, await setupSecret(pool), 'h4a_not-a-key']) {
        expect(await get(key, path)).toMatchObject({ status: 401, body: { error: 'This is not an active read key for this site' } })
      }
      expect(await get(ann, path)).toMatchObject({ status: 200, cache: 'private, no-store' })
      const post = await handleNights(new Request(`https://example.test${path}`, { method: 'POST', headers: { Authorization: `Bearer ${ann}` } }), () => pool)
      expect(post.status).toBe(405)
    }
  })

  test('a key shows only its own Person', async () => {
    await seed()
    expect((await get(other, '/api/nights?days=30')).body).toMatchObject({ nights: [], latest_cpap_night: null })
    expect((await get(other, `/api/nights/${dateOf(2)}`)).status).toBe(404)
    expect((await get(ann, `/api/nights?days=30&person=${otherId}`)).body.nights).toHaveLength(3)
  })

  test('a time zone that is not one is a 500 that names the setting', async () => {
    const res = await get(ann, '/api/nights', 'Mars/Olympus')
    expect(res.status).toBe(500)
    expect(res.body.error).toContain('HEALTH4AI_TZ')
  })

  test('the period is 7, 30, 90 or 365 days; a Night is a real date', async () => {
    expect((await get(ann, '/api/nights?days=14')).status).toBe(400)
    expect((await get(ann, '/api/nights?days=7')).body).toMatchObject({ days: 7, from: dateOf(7), to: dateOf(0) })
    expect((await get(ann, `/api/nights?from=${dateOf(1)}&to=${dateOf(-1)}`)).status).toBe(400)
    expect((await get(ann, '/api/nights/2026-02-30')).status).toBe(400)
    expect((await get(ann, '/api/nights/yesterday')).status).toBe(400)
    expect((await get(ann, '/api/nights/%E0')).status).toBe(400)
  })
})

describe('the Nights list', () => {
  test('each Night carries the Watch, the CPAP machine, or both; tonight and older Nights are left out', async () => {
    await seed()
    const { body } = await get(ann, '/api/nights?days=30')
    expect(body.nights.map((n: { date: string }) => n.date)).toEqual([dateOf(2), dateOf(3), dateOf(4)])
    const [a, b, c] = body.nights
    expect(a.watch).toEqual({
      source: 'Apple Watch', asleep_min: 470, deep_min: 60, core_min: 350, rem_min: 60, awake_min: 10,
      start: at(noon(2) + 11 * H), end: at(noon(2) + 19 * H),
    })
    expect(a.cpap).toEqual({
      usage_hours: 8.5, ahi: 2.5, leak_p95: 6, pressure_median: 9,
      mask_on: at(noon(2) + 11 * H - 10 * M), mask_off: at(noon(2) + 11 * H + 500 * M),
      events: { obstructive: 3, central: 1, hypopnea: 2, unclassified: 1, other: { arousal: 2 } },
    })
    expect(a.spo2_min).toBe(91)
    expect(b.watch).toBeNull()
    expect(b.cpap).toMatchObject({ usage_hours: 3.5, ahi: 6 })
    expect(b.spo2_min).toBeNull()
    expect(c.cpap).toBeNull()
    expect(c.watch).toMatchObject({ asleep_min: 360, core_min: 360 })
    expect(c.spo2_min).toBe(93)
    expect(body.latest_cpap_night).toBe(dateOf(2))
  })

  test('a custom range lists the Nights dated in it; the last one\'s sleep runs into the next morning', async () => {
    await seed()
    const nights = async (from: string, to: string) => (await get(ann, `/api/nights?from=${from}&to=${to}`)).body
    const two = await nights(dateOf(2), dateOf(2))
    expect(two).toMatchObject({ days: null, from: dateOf(2), to: dateOf(2) })
    // Night 2 ends at 07:00 the next day, after its last date: all 470 minutes still count.
    expect(two.nights.map((n: { date: string }) => n.date)).toEqual([dateOf(2)])
    expect(two.nights[0].watch.asleep_min).toBe(470)
    expect(two.summary).toMatchObject({ cpap_nights: 1, watch_nights: 1 })
    expect((await nights(dateOf(4), dateOf(3))).nights.map((n: { date: string }) => n.date)).toEqual([dateOf(3), dateOf(4)])
    expect((await nights(dateOf(40), dateOf(40))).nights).toMatchObject([{ date: dateOf(40), watch: null, cpap: { usage_hours: 7 } }])
    // A range that runs to today still leaves tonight's Night out.
    expect((await nights(dateOf(4), dateOf(0))).nights.map((n: { date: string }) => n.date)).toEqual([dateOf(2), dateOf(3), dateOf(4)])
  })

  test('the period summary', async () => {
    await seed()
    const { summary } = (await get(ann, '/api/nights?days=30')).body
    expect(summary).toEqual({
      cpap_nights: 2,
      cpap_span_nights: 29, // Nights 30 to 2: CPAP began on Night 40 and the newest Night is 2
      compliant_nights: 1, // 8.5 h; 3.5 h is under 4
      compliance_pct: 3, // 1 of 29
      avg_usage_hours: 6, // (8.5 + 3.5) / 2
      median_ahi: 4.25, // of 2.5 and 6
      median_leak_p95: 8,
      median_pressure: 9.25,
      watch_nights: 2,
      avg_asleep_min: 415, // (470 + 360) / 2
      deep_pct: 7, // 60 of 830 asleep minutes
      rem_pct: 7,
      median_spo2_min: 92, // of 91 and 93
      events: { // per hour of the 12 h of mask-on time
        obstructive: { count: 3, per_hour: 0.25 },
        central: { count: 1, per_hour: 0.08 },
        hypopnea: { count: 2, per_hour: 0.17 },
        unclassified: { count: 1, per_hour: 0.08 },
        other: { arousal: 2 },
      },
    })
  })

  test('compliance counts a skipped Night between CPAP Nights against it', async () => {
    await seed()
    const e = noon(5) + 11 * H
    await insert(annId, [['cpap.usage_hours', 6, 'h', e, e + 6 * H, { night: dateOf(5) }]], 'AirSense 11')
    const { summary } = (await get(ann, '/api/nights?days=30')).body
    // CPAP Nights run from 40 to 2, so 29 of the period's count; 8.5 h and 6 h reach 4 hours.
    expect(summary).toMatchObject({ cpap_nights: 3, cpap_span_nights: 29, compliant_nights: 2, compliance_pct: 7, avg_usage_hours: 6 })
  })

  test('compliance counts unused Nights at either end of the period, and a period with no use is 0%', async () => {
    const use = (k: number): Row => ['cpap.usage_hours', 6, 'h', noon(k) + 11 * H, noon(k) + 17 * H, { night: dateOf(k) }]
    await insert(annId, [use(30), use(17), use(4)], 'AirSense 11')
    const between = async (a: number, b: number) =>
      (await get(ann, `/api/nights?from=${dateOf(a)}&to=${dateOf(b)}`)).body.summary
    expect(await between(20, 14)).toMatchObject({ cpap_nights: 1, cpap_span_nights: 7, compliance_pct: 14 }) // 1 of 7
    expect(await between(12, 8)).toMatchObject({ cpap_nights: 0, cpap_span_nights: 5, compliance_pct: 0 })
    // Nights before the first CPAP Night or after the newest say nothing about use.
    expect(await between(33, 29)).toMatchObject({ cpap_span_nights: 2, compliance_pct: 50 })
    expect(await between(5, 1)).toMatchObject({ cpap_span_nights: 2, compliance_pct: 50 })
    expect(await between(40, 35)).toMatchObject({ cpap_span_nights: 0, compliance_pct: null })
  })

  test('a long awakening the tracker recorded does not cut the Night in two', async () => {
    const n = noon(6)
    await insert(annId, [
      [SLEEP, 3, '', n + 10 * H, n + 13.5 * H], // 22:00 to 01:30
      [SLEEP, 2, '', n + 13.5 * H, n + 15 * H], // awake until 03:00
      [SLEEP, 3, '', n + 15 * H, n + 19 * H], // until 07:00
      [SPO2, 0.84, '%', n + 12.5 * H], // 00:30
      [SPO2, 0.93, '%', n + 17 * H],
    ], 'Apple Watch')
    const span = { asleep_min: 450, start: at(n + 10 * H), end: at(n + 19 * H) }
    const listed = (await get(ann, '/api/nights')).body.nights.find((x: { date: string }) => x.date === dateOf(6))
    expect(listed.watch).toMatchObject(span)
    expect(listed.spo2_min).toBe(84)
    const night = (await get(ann, `/api/nights/${dateOf(6)}`)).body
    expect(night.watch).toMatchObject({ ...span, awakenings: 1 })
    expect(night.spo2_min).toMatchObject({ pct: 84 })
  })

  test('a nap the same Night counts as sleep but does not stretch the overnight window', async () => {
    const n = noon(6)
    await insert(annId, [
      [SLEEP, 3, '', n + 3 * H, n + 3.5 * H], // 15:00 nap, 30 min
      [SLEEP, 3, '', n + 11 * H, n + 19 * H], // 23:00 to 07:00
      [SPO2, 0.85, '%', n + 8 * H], // 20:00, awake between the two
      [SPO2, 0.94, '%', n + 14 * H], // 02:00
    ], 'Apple Watch')
    const night = (await get(ann, '/api/nights')).body.nights.find((x: { date: string }) => x.date === dateOf(6))
    expect(night.watch).toMatchObject({ asleep_min: 510, start: at(n + 11 * H), end: at(n + 19 * H) })
    expect(night.spo2_min).toBe(94)
  })

  test('sleep minutes add up as get_sleep adds them: each stage rounded to a tenth first', async () => {
    const n = noon(7) + 11 * H
    const len = 10 * M + 2_000 // 10 min 2 s, 10.0 min rounded
    await insert(annId, [0, 1, 2].map((k) => [SLEEP, 3, '', n + k * len, n + (k + 1) * len] as Row), 'Apple Watch')
    const night = (await get(ann, '/api/nights')).body.nights.find((x: { date: string }) => x.date === dateOf(7))
    expect(night.watch.asleep_min).toBe(30)
  })

  test('CPAP rows without a well-formed Night date are left out everywhere', async () => {
    const b = noon(3) + 11 * H
    await insert(annId, [
      ['cpap.usage_hours', 9, 'h', b, b + 9 * H, { night: 'night 3' }],
      ['cpap.ahi', 2, 'events/h', b, b + 9 * H, {}],
    ], 'AirSense 11')
    const { body } = await get(ann, '/api/nights')
    expect(body.nights).toEqual([])
    expect(body.latest_cpap_night).toBeNull()
  })

  test('nobody\'s Nights reach anyone else; no data is an empty list and an empty summary', async () => {
    await seed()
    const { body } = await get(other, '/api/nights')
    expect(body.nights).toEqual([])
    expect(body.latest_cpap_night).toBeNull()
    expect(body.summary).toMatchObject({ cpap_nights: 0, compliance_pct: null, median_ahi: null, avg_asleep_min: null })
  })
})

describe('overlapping Watch stages', () => {
  // A coarse core 23:00-00:00 beside the finer core 23:00:30-23:30, awake 23:30-23:40 and core
  // 23:40-00:00: the shorter stage wins each overlap, so the coarse core keeps only 23:00-23:00:30.
  // Asleep 0.5 + 29.5 + 20 = 50 minutes (110 if both were counted), awake 10.
  const rows = (n: number): Row[] => [
    [SLEEP, 3, '', n, n + 60 * M],
    [SLEEP, 3, '', n + 30_000, n + 30 * M],
    [SLEEP, 2, '', n + 30 * M, n + 40 * M],
    [SLEEP, 3, '', n + 40 * M, n + 60 * M],
  ]

  test('count each minute once in the Nights list and draw no stage twice', async () => {
    const n = noon(4) + 11 * H
    await insert(annId, rows(n), 'Apple Watch')
    const night = (await get(ann, '/api/nights')).body.nights.find((x: { date: string }) => x.date === dateOf(4))
    expect(night.watch).toMatchObject({ asleep_min: 50, core_min: 50, awake_min: 10 })
    const { body } = await get(ann, `/api/nights/${dateOf(4)}`)
    expect(body.watch.segments).toEqual([
      { stage: 'core', start: at(n), end: at(n + 30_000) },
      { stage: 'core', start: at(n + 30_000), end: at(n + 30 * M) },
      { stage: 'awake', start: at(n + 30 * M), end: at(n + 40 * M) },
      { stage: 'core', start: at(n + 40 * M), end: at(n + 60 * M) },
    ])
  })
})

describe('overlapping awake rows', () => {
  test('a finer stage inside an awake row wins its minutes, and awake keeps only the rest', async () => {
    // Core 23:00-00:00, then awake 00:00-00:30 with a finer core 00:10-00:15 written inside it.
    const n = noon(5) + 11 * H
    await insert(annId, [
      [SLEEP, 3, '', n, n + 60 * M],
      [SLEEP, 2, '', n + 60 * M, n + 90 * M],
      [SLEEP, 3, '', n + 70 * M, n + 75 * M],
    ], 'Apple Watch')
    const night = (await get(ann, '/api/nights')).body.nights.find((x: { date: string }) => x.date === dateOf(5))
    expect(night.watch).toMatchObject({ asleep_min: 65, awake_min: 25 })
    const { body } = await get(ann, `/api/nights/${dateOf(5)}`)
    expect(body.watch.segments).toEqual([
      { stage: 'core', start: at(n), end: at(n + 60 * M) },
      { stage: 'awake', start: at(n + 60 * M), end: at(n + 70 * M) },
      { stage: 'core', start: at(n + 70 * M), end: at(n + 75 * M) },
      { stage: 'awake', start: at(n + 75 * M), end: at(n + 90 * M) },
    ])
  })
})

describe('one Night', () => {
  test('Watch stages with awake time, every CPAP event, and the overnight readings', async () => {
    await seed()
    const a = noon(2) + 11 * H
    const { status, body } = await get(ann, `/api/nights/${dateOf(2)}`)
    expect(status).toBe(200)
    expect(body.date).toBe(dateOf(2))
    // Mask on 22:50 to off 07:20, padded by 30 minutes either side.
    expect(body.window).toEqual({ start: at(a - 40 * M), end: at(a + 530 * M) })
    expect(body.watch.segments).toEqual([
      { stage: 'core', start: at(a), end: at(a + 120 * M) },
      { stage: 'deep', start: at(a + 120 * M), end: at(a + 180 * M) },
      { stage: 'awake', start: at(a + 180 * M), end: at(a + 190 * M) },
      { stage: 'rem', start: at(a + 190 * M), end: at(a + 250 * M) },
      { stage: 'core', start: at(a + 250 * M), end: at(a + 480 * M) },
    ])
    expect(body.watch.awakenings).toBe(1)
    expect(body.cpap.counts).toEqual({ // per hour of 8.5 h
      obstructive: { count: 3, per_hour: 0.35 },
      central: { count: 1, per_hour: 0.12 },
      hypopnea: { count: 2, per_hour: 0.24 },
      unclassified: { count: 1, per_hour: 0.12 },
      other: { arousal: 2 },
    })
    expect(body.cpap.events).toHaveLength(9)
    expect(body.cpap.events[0]).toEqual({ type: 'obstructive_apnea', category: 'obstructive', start: at(a + 30 * M), end: at(a + 30 * M + 12_000), duration_s: 12 })
    expect(body.cpap.events[1]).toMatchObject({ type: 'arousal', category: null })
    expect(body.heart_rate).toEqual([
      { t: at(a + 30 * M), bpm: 60 }, { t: at(a + 240 * M), bpm: 70 }, { t: at(a + 510 * M), bpm: 80 },
    ])
    expect(body.sleeping_hr_avg).toBe(65) // 23:30 and 03:00; 07:30 is after waking
    expect(body.spo2).toEqual([{ t: at(a + 60 * M), pct: 95 }, { t: at(a + 240 * M), pct: 91 }])
    expect(body.spo2_min).toEqual({ pct: 91, at: at(a + 240 * M) })
    expect(body.hrv_avg_ms).toBe(30)
    expect(body.prev).toBe(dateOf(3))
    expect(body.next).toBeNull() // today's nap is tonight's Night
  })

  test('the leak trace, minute by minute; a minute two sessions share is their mean', async () => {
    await seed()
    const a = noon(2) + 11 * H
    const trace = (start: number, minute0: number, lpm: (number | null)[], night = dateOf(2)) =>
      ['cpap.leak_trace', 6, 'L/min', start, start + lpm.length * M, { night, minute0: at(minute0), lpm }] as Row
    await insert(annId, [
      trace(a - 10 * M + 20_000, a - 10 * M, [5, null, 7.25]),
      trace(a - 8 * M + 40_000, a - 8 * M, [9, 30]),
      ['cpap.leak_trace', 6, 'L/min', a, a + M, { night: dateOf(2), lpm: [50] }], // no minute0: left out
      trace(noon(3) + 11 * H, noon(3) + 11 * H, [40], dateOf(3)),
    ], 'AirSense 11')
    expect((await get(ann, `/api/nights/${dateOf(2)}`)).body.leak).toEqual([
      { t: at(a - 10 * M), lpm: 5 }, { t: at(a - 8 * M), lpm: 8.1 }, { t: at(a - 7 * M), lpm: 30 }, // (7.25 + 9) / 2 = 8.125
    ])
    expect((await get(ann, `/api/nights/${dateOf(4)}`)).body.leak).toEqual([])
  })

  test('overnight readings come from the main sleep, not a mask-on span that a nap stretches', async () => {
    // Mask on for a nap at 14:00 and again 23:00 to 07:00: the card gives one span, 14:00 to 07:00.
    const n = noon(8)
    await insert(annId, [['cpap.usage_hours', 9, 'h', n + 2 * H, n + 19 * H, { night: dateOf(8) }]], 'AirSense 11')
    await insert(annId, [
      [SLEEP, 3, '', n + 11 * H, n + 19 * H],
      [SPO2, 0.85, '%', n + 6 * H], [SPO2, 0.94, '%', n + 14 * H], // 18:00 awake, 02:00 asleep
      [HR, 130, 'count/min', n + 6 * H], [HR, 55, 'count/min', n + 14 * H],
    ], 'Apple Watch')
    const { body } = await get(ann, `/api/nights/${dateOf(8)}`)
    expect([body.spo2_min.pct, body.sleeping_hr_avg]).toEqual([94, 55])
    // The timeline still covers the whole span, padded by 30 minutes.
    expect(body.window).toEqual({ start: at(n + 1.5 * H), end: at(n + 19.5 * H) })
    const listed = (await get(ann, '/api/nights?days=30')).body.nights.find((x: { date: string }) => x.date === dateOf(8))
    expect(listed.spo2_min).toBe(94)
  })

  test('the list and the Night agree on the lowest blood oxygen when sources mix fractions and percentages', async () => {
    const n = noon(8) + 11 * H
    await insert(annId, [[SLEEP, 3, '', n, n + 8 * H], [SPO2, 0.96, '%', n + H]], 'Apple Watch')
    await insert(annId, [[SPO2, 89, '%', n + 2 * H]], 'Ring')
    expect((await get(ann, `/api/nights/${dateOf(8)}`)).body.spo2_min.pct).toBe(89)
    expect((await get(ann, '/api/nights?days=30')).body.nights[0].spo2_min).toBe(89)
  })

  test('a database that fails part way rejects once, with no rejection left unhandled', async () => {
    const unhandled: unknown[] = []
    const note = (err: unknown) => { unhandled.push(err) }
    process.on('unhandledRejection', note)
    const broken = { query: async (text: string, values?: unknown[]) => {
      if (/device_keys/.test(text)) return pool.query(text, values)
      throw new Error('connection lost')
    } } as unknown as pg.Pool
    try {
      const req = new Request(`https://example.test/api/nights/${dateOf(2)}`, { headers: { Authorization: `Bearer ${ann}` } })
      await expect(handleNights(req, () => broken)).rejects.toThrow('connection lost')
      await new Promise((done) => setTimeout(done, 20))
    } finally { process.off('unhandledRejection', note) }
    expect(unhandled).toEqual([])
  })

  test('a CPAP-only Night and a Watch-only Night; the Nights either side', async () => {
    await seed()
    const b = (await get(ann, `/api/nights/${dateOf(3)}`)).body
    expect(b.watch).toBeNull()
    expect(b.cpap).toMatchObject({ usage_hours: 3.5, ahi: 6 })
    expect([b.prev, b.next]).toEqual([dateOf(4), dateOf(2)])
    const c = (await get(ann, `/api/nights/${dateOf(4)}`)).body
    expect(c.cpap).toBeNull()
    expect(c.watch.asleep_min).toBe(360)
    expect([c.prev, c.next]).toEqual([dateOf(40), dateOf(3)])
  })

  test('tonight\'s CPAP Night is not the latest, and a stage with no end is no Night to step to', async () => {
    await seed()
    await insert(annId, [['cpap.usage_hours', 1, 'h', noon(0) + H, noon(0) + 2 * H, { night: dateOf(0) }]], 'AirSense 11')
    await insert(annId, [[SLEEP, 3, '', noon(5) + 11 * H]], 'Apple Watch') // no ended_at
    expect((await get(ann, '/api/nights')).body.latest_cpap_night).toBe(dateOf(2))
    expect((await get(ann, `/api/nights/${dateOf(4)}`)).body.prev).toBe(dateOf(40))
  })

  test('the Nights either side skip one whose sleep is all covered by awake time', async () => {
    const sleepOn = (k: number): Row => [SLEEP, 3, '', noon(k) + 11 * H, noon(k) + 19 * H]
    await insert(annId, [sleepOn(8), sleepOn(4)], 'Apple Watch')
    for (const k of [7, 6, 5]) { // a 5-minute Core under two shorter awake rows
      const s = noon(k) + 11 * H
      await insert(annId, [[SLEEP, 3, '', s, s + 5 * M], [SLEEP, 2, '', s - M, s + 2 * M], [SLEEP, 2, '', s + 2 * M, s + 5 * M]], 'Apple Watch')
      expect((await get(ann, `/api/nights/${dateOf(k)}`)).status).toBe(404)
    }
    expect((await get(ann, `/api/nights/${dateOf(4)}`)).body.prev).toBe(dateOf(8))
    expect((await get(ann, `/api/nights/${dateOf(8)}`)).body.next).toBe(dateOf(4))
  })

  test('a Night with nothing recorded, and tonight, are 404', async () => {
    await seed()
    expect((await get(ann, `/api/nights/${dateOf(10)}`)).status).toBe(404)
    expect((await get(ann, `/api/nights/${dateOf(0)}`)).status).toBe(404)
  })

  test('Nights follow the local noon rule: a 09:00 Toronto wake-up is still the previous date', async () => {
    // 00:00 to 10:00 Toronto time (04:00 to 14:00 UTC, either offset) after the evening of Night 5.
    const start = noon(5) + 16 * H
    await insert(annId, [[SLEEP, 3, '', start, start + 9 * H], [SLEEP, 5, '', start + 9 * H, start + 10 * H]], 'Apple Watch')
    const later = noon(3) + 11 * H
    await insert(annId, [['cpap.usage_hours', 7, 'h', later, later + 7 * H, { night: dateOf(3) }]], 'AirSense 11')
    const night = (await get(ann, `/api/nights/${dateOf(5)}`, 'America/Toronto')).body
    expect(night.watch).toMatchObject({ asleep_min: 600, rem_min: 60 })
    expect(night.next).toBe(dateOf(3))
    expect((await get(ann, `/api/nights/${dateOf(3)}`, 'America/Toronto')).body.prev).toBe(dateOf(5))
  })
})
