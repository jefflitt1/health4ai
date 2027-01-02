// GET /api/dashboard against a local Netlify Database: every chart's series in one response, for
// the Person a read Device key belongs to. Expected values come from the seeded Samples themselves,
// worked out by hand below.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { NetlifyDB } from '@netlify/database-dev'
import pg from 'pg'
import { handleDashboard } from '../src/dashboard.ts'
import { ensureOwner, issueDeviceKey, revokeDeviceKey, setupSecret, upsertDeviceRows } from '../src/store.ts'

const H = 3_600_000
const D = 86_400_000
let db: NetlifyDB
let pool: pg.Pool
let ownerId: string
let otherId: string
let readKey: string
let readKeyId: string
let writeKey: string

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
  ownerId = await ensureOwner(pool)
  // A second Person, whose data the Owner's read key must never show.
  otherId = (await pool.query<{ id: string }>(`INSERT INTO people (display_name) VALUES ('Other') RETURNING id`)).rows[0].id
  const read = await issueDeviceKey(pool, ownerId, 'dashboard', 'read')
  readKey = read.key
  readKeyId = read.id
  writeKey = (await issueDeviceKey(pool, ownerId, 'phone', 'write')).key
})

async function dashboard(query = 'days=30', tz = 'UTC', key: string | null = readKey) {
  const headers: Record<string, string> = key === null ? {} : { Authorization: `Bearer ${key}` }
  const res = await handleDashboard(new Request(`https://example.test/api/dashboard?${query}`, { headers }), () => pool, tz)
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() }
}

type Row = [metric: string, value: number | null, unit: string, startMs: number, endMs?: number, metadata?: Record<string, unknown>]
async function insert(userId: string, rows: Row[], device = 'Apple Watch') {
  await upsertDeviceRows(pool, rows.map(([metric_type, value, unit, start, end, metadata]) => ({
    user_id: userId, metric_type, value, unit, source_device: device, metadata: metadata ?? null,
    started_at: new Date(start).toISOString(), ended_at: end === undefined ? null : new Date(end).toISOString(),
  })))
}

// Noon UTC on the day `k` days before today, so every row sits well inside its UTC calendar day.
const noon = (k: number) => Math.floor(Date.now() / D) * D - k * D + 12 * H
const dateOf = (k: number) => new Date(noon(k)).toISOString().slice(0, 10)
const series = (body: { series: { key: string }[] }, key: string) => body.series.find((s) => s.key === key) as any
const STAND = 'HKQuantityTypeIdentifierAppleStandTime'
const WRIST_TEMP = 'HKQuantityTypeIdentifierAppleSleepingWristTemperature'

describe('who may see what', () => {
  test('only an active read key opens it', async () => {
    expect(await dashboard('days=30', 'UTC', null)).toMatchObject({ status: 401, body: { error: 'Missing Authorization header' } })
    const refused = { status: 401, body: { error: 'This is not an active read key for this site' } }
    expect(await dashboard('days=30', 'UTC', writeKey)).toMatchObject(refused)
    expect(await dashboard('days=30', 'UTC', await setupSecret(pool))).toMatchObject(refused)
    expect(await dashboard('days=30', 'UTC', 'h4a_not-a-key')).toMatchObject(refused)
    expect((await dashboard()).status).toBe(200)
    await revokeDeviceKey(pool, ownerId, readKeyId)
    expect(await dashboard()).toMatchObject(refused)
  })

  test('a read key shows its own Person\'s data, never anyone else\'s', async () => {
    await insert(otherId, [['HKQuantityTypeIdentifierStepCount', 500, 'count', noon(1), noon(1) + H]], 'iPhone')
    const own = await dashboard()
    expect(own.body.person).toBeUndefined()
    expect(own.cache).toBe("private, no-store")
    expect(series(own.body, 'steps').points).toEqual([])
    const theirs = await dashboard('days=30', 'UTC', (await issueDeviceKey(pool, otherId, 'theirs', 'read')).key)
    expect(theirs.body.person).toBeUndefined()
    expect(series(theirs.body, 'steps').points).toEqual([[dateOf(1), 500]])
  })

  test('only GET; a time zone that is not one says which variable to fix', async () => {
    const post = await handleDashboard(new Request('https://example.test/api/dashboard', { method: 'POST', headers: { Authorization: `Bearer ${readKey}` } }), () => pool)
    expect(post.status).toBe(405)
    expect(await dashboard('days=30', 'Mars/Olympus')).toMatchObject({ status: 500, body: { error: expect.stringContaining('HEALTH4AI_TZ') } })
  })

  test('the range is 7, 30, 90 or 365 days', async () => {
    expect((await dashboard('days=14')).status).toBe(400)
    expect((await dashboard('days=365')).body.days).toBe(365)
  })

  test('7 days runs from the date a week ago to today', async () => {
    await insert(ownerId, [
      ['HKQuantityTypeIdentifierStepCount', 800, 'count', noon(8), noon(8) + H],
      ['HKQuantityTypeIdentifierStepCount', 700, 'count', noon(7), noon(7) + H],
      ['HKQuantityTypeIdentifierStepCount', 100, 'count', noon(0) - 12 * H + 60_000, noon(0) - 12 * H + 120_000],
    ], 'iPhone')
    const { status, body } = await dashboard('days=7')
    expect(status).toBe(200)
    expect(body).toMatchObject({ days: 7, from: dateOf(7), to: dateOf(0) })
    expect(series(body, 'steps').points).toEqual([[dateOf(7), 700], [dateOf(0), 100]])
  })

  test('a custom range is two dates, in order, at most 366 of them, none after today', async () => {
    const range = (from: string, to: string) => dashboard(`from=${from}&to=${to}`)
    expect(await dashboard(`from=${dateOf(3)}`)).toMatchObject({ status: 400, body: { error: 'from and to must both be dates: YYYY-MM-DD' } })
    expect((await range('2026-02-30', dateOf(0))).status).toBe(400)
    expect(await range(dateOf(5), dateOf(10))).toMatchObject({ status: 400, body: { error: 'from must not be after to' } })
    expect(await range(dateOf(1), dateOf(-1))).toMatchObject({ status: 400, body: { error: 'to must not be after today' } })
    expect(await dashboard(`days=7&from=${dateOf(3)}&to=${dateOf(1)}`))
      .toMatchObject({ status: 400, body: { error: 'Ask for days or for from and to, not both' } })
    // 365 days ago to today is 366 dates, the same as the 365-day period; one more is too many.
    expect(await range(dateOf(365), dateOf(0))).toMatchObject({ status: 200, body: { days: null, from: dateOf(365), to: dateOf(0) } })
    expect(await range(dateOf(366), dateOf(0))).toMatchObject({ status: 400, body: { error: 'A range may span at most 366 days' } })
  })

  test('a custom range covers its dates whole and nothing outside them', async () => {
    const midnight = (k: number) => noon(k) - 12 * H // 00:00 UTC, k days ago
    await insert(ownerId, [
      ['HKQuantityTypeIdentifierStepCount', 900, 'count', noon(41), noon(41) + H], // the day before: out
      ['HKQuantityTypeIdentifierStepCount', 400, 'count', midnight(40), midnight(40) + H], // first date, 00:00
      ['HKQuantityTypeIdentifierStepCount', 300, 'count', noon(36), noon(36) + H],
      ['HKQuantityTypeIdentifierStepCount', 200, 'count', midnight(33) - 60_000, midnight(33)], // last date, 23:59
      ['HKQuantityTypeIdentifierStepCount', 800, 'count', midnight(33), midnight(33) + H], // the day after: out
      ['HKQuantityTypeIdentifierBodyMass', 70, 'kg', noon(38)],
      ['HKQuantityTypeIdentifierBodyMass', 71, 'kg', noon(20)], // out
    ], 'iPhone')
    await insert(ownerId, [
      [STAND, 2, 'min', noon(36), noon(36) + H],
      [STAND, 2, 'min', noon(33), noon(33) + H], // out
      // Four workouts in the range's 7 dates (one week), one before it and one after.
      ...[41, 40, 39, 37, 35, 33].map((k) => ['HKWorkoutTypeIdentifier', null, '', noon(k), noon(k) + H, { workout_type: 'walk' }] as Row),
    ], 'Apple Watch')
    const { status, body } = await dashboard(`from=${dateOf(40)}&to=${dateOf(34)}`)
    expect(status).toBe(200)
    expect(body).toMatchObject({ days: null, from: dateOf(40), to: dateOf(34) })
    expect(series(body, 'steps').points).toEqual([[dateOf(40), 400], [dateOf(36), 300], [dateOf(34), 200]])
    expect(series(body, 'steps').average).toBe(300)
    expect(series(body, 'weight').points).toEqual([[dateOf(38), 70]])
    expect(series(body, 'stand').points).toEqual([[dateOf(36), 1]])
    const workouts = series(body, 'workouts')
    expect(workouts.points.reduce((n: number, p: [string, number]) => n + p[1], 0)).toBe(4)
    // 4 workouts over 7 whole dates, one week: 4 a week.
    expect(workouts.average).toBe(4)
  })

  test('the dashboard names the first date the Person\'s data shows on', async () => {
    expect((await dashboard()).body.first_date).toBeNull()
    await insert(otherId, [['HKQuantityTypeIdentifierStepCount', 10, 'count', noon(90), noon(90) + H]], 'iPhone') // not this Person's
    await insert(ownerId, [
      ['HKQuantityTypeIdentifierStepCount', 10, 'count', noon(50) + H, noon(50) + 2 * H], // 13:00
      ['HKQuantityTypeIdentifierHeartRate', 60, 'count/min', noon(3)],
    ], 'Apple Watch')
    expect((await dashboard()).body.first_date).toBe(dateOf(50))
    // A morning Sample that is not sleep shows on its own date, not the evening before.
    await insert(ownerId, [['HKQuantityTypeIdentifierStepCount', 10, 'count', noon(52) - 3 * H, noon(52) - 2 * H]], 'iPhone') // 09:00
    expect((await dashboard()).body.first_date).toBe(dateOf(52))
    // Sleep from 01:00 shows on its Night, the evening before (the noon rule).
    await insert(ownerId, [['HKCategoryTypeIdentifierSleepAnalysis', 3, '', noon(55) - 11 * H, noon(55) - 9 * H]], 'Apple Watch')
    expect((await dashboard()).body.first_date).toBe(dateOf(56))
    // So does a CPAP Night whose mask went on after midnight, by the Night the importer gave it.
    await insert(ownerId, [['cpap.usage_hours', 6, 'h', noon(57) - 11.5 * H, noon(57) - 5.5 * H, { night: dateOf(58) }]], 'AirSense 11')
    expect((await dashboard()).body.first_date).toBe(dateOf(58))
    // An older Daily summary counts too.
    await pool.query(`INSERT INTO healthkit_daily_summaries (user_id, metric_type, summary_date, sum_value, unit)
                      VALUES ($1, 'HKQuantityTypeIdentifierStepCount', $2, 1000, 'count')`, [ownerId, dateOf(60)])
    expect((await dashboard()).body.first_date).toBe(dateOf(60))
  })

  test('a range that runs to today averages over its whole dates, however early in the day', async () => {
    await insert(ownerId, [['HKWorkoutTypeIdentifier', null, '', Date.now() - 60_000, Date.now(), { workout_type: 'walk' }]])
    const today = (await dashboard('days=7')).body.to
    // One workout over one date is 7 a week, not one over the minutes since midnight.
    expect(series((await dashboard(`from=${today}&to=${today}`)).body, 'workouts').average).toBe(7)
  })
})

describe('series', () => {
  test('steps are daily totals with their average; other people\'s steps never appear', async () => {
    await insert(ownerId, [
      ['HKQuantityTypeIdentifierStepCount', 4000, 'count', noon(1) - H, noon(1)],
      ['HKQuantityTypeIdentifierStepCount', 2000, 'count', noon(1), noon(1) + H],
      ['HKQuantityTypeIdentifierStepCount', 3000, 'count', noon(2), noon(2) + H],
    ], 'iPhone')
    await insert(otherId, [['HKQuantityTypeIdentifierStepCount', 99999, 'count', noon(1), noon(1) + H]], 'iPhone')
    const steps = series((await dashboard()).body, 'steps')
    expect(steps.points).toEqual([[dateOf(2), 3000], [dateOf(1), 6000]])
    expect(steps.average).toBe(4500)
    expect(steps.note).toBeUndefined()
  })

  test('Stand hours count the clock hours with at least a minute of stand time', async () => {
    const hour = (k: number, h: number) => noon(k) - 12 * H + h * H // h o'clock UTC, k days ago
    await insert(ownerId, [
      [STAND, 2, 'min', hour(1, 9), hour(1, 10)], // 09:00: counts
      [STAND, 0.5, 'min', hour(1, 10), hour(1, 11)], // 10:00: under a minute
      [STAND, 0.5, 'min', hour(1, 11), hour(1, 11) + 30 * 60_000], // 11:00: two halves make a minute
      [STAND, 120, 's', hour(1, 15), hour(1, 16)], // not minutes: left out
      [STAND, 3, 'min', hour(2, 23), hour(2, 23) + 30 * 60_000], // 23:00 twice: one hour
    ], 'Apple Watch')
    await insert(ownerId, [
      [STAND, 0.5, 'min', hour(1, 11) + 30 * 60_000, hour(1, 12)],
      [STAND, 1, 'min', hour(2, 23) + 30 * 60_000, hour(2, 24)],
    ], 'Apple Watch (2)')
    await insert(otherId, [[STAND, 5, 'min', hour(1, 14), hour(1, 15)]], 'Apple Watch')
    const stand = series((await dashboard()).body, 'stand')
    expect(stand).toMatchObject({ title: 'Stand hours', unit: 'hours', chart: 'bars' })
    expect(stand.points).toEqual([[dateOf(2), 1], [dateOf(1), 2]])
    expect(stand.average).toBe(1.5)
  })

  test('Stand hours fall on the local day of the hour', async () => {
    // 02:00 UTC is the evening before in Toronto (UTC-4 or UTC-5).
    await insert(ownerId, [[STAND, 4, 'min', noon(1) - 10 * H, noon(1) - 9 * H]])
    expect(series((await dashboard('days=30', 'America/Toronto')).body, 'stand').points).toEqual([[dateOf(2), 1]])
    expect(series((await dashboard()).body, 'stand').points).toEqual([[dateOf(1), 1]])
  })

  test('sleeping wrist temperature is one reading per Night, in °C', async () => {
    await insert(ownerId, [
      // 23:00 UTC: the Night of that same date.
      [WRIST_TEMP, 36.1, 'degC', noon(3) + 11 * H, noon(2) - 5 * H],
      // 00:30 UTC: after midnight, so the Night of the evening before (dateOf(2)), not dateOf(1).
      [WRIST_TEMP, 36.4, 'degC', noon(1) - 11.5 * H, noon(1) - 5 * H],
    ])
    const temp = series((await dashboard()).body, 'wrist_temp')
    expect(temp).toMatchObject({ title: 'Wrist temperature', unit: '°C', chart: 'line', per: 'day' })
    expect(temp.points).toEqual([[dateOf(3), 36.1], [dateOf(2), 36.4]])
    // (36.1 + 36.4) / 2
    expect(temp.average).toBe(36.25)
  })

  test('wrist temperature: several readings in a Night are averaged, degF is converted, the Night before the period is left out', async () => {
    await insert(ownerId, [
      // 01:00 UTC on the first date of the 30 days: the Night before the period, so not shown.
      [WRIST_TEMP, 35.0, 'degC', noon(30) - 11 * H, noon(30) - 5 * H],
      // Two readings the same Night: (36.0 + 36.3) / 2 = 36.15.
      [WRIST_TEMP, 36.0, 'degC', noon(5) + 10 * H, noon(4) - 5 * H],
      [WRIST_TEMP, 36.3, 'degC', noon(5) + 11 * H, noon(4) - 4 * H],
      // 97.7 °F = (97.7 - 32) × 5 / 9 = 36.5 °C.
      [WRIST_TEMP, 97.7, 'degF', noon(3) + 11 * H, noon(2) - 5 * H],
      // A unit with no conversion is left out.
      [WRIST_TEMP, 309.6, 'K', noon(2) + 11 * H, noon(1) - 5 * H],
    ])
    const temp = series((await dashboard()).body, 'wrist_temp')
    expect(temp.points).toEqual([[dateOf(5), 36.15], [dateOf(3), 36.5]])
  })

  test('weight is in kg whatever unit it was stored in', async () => {
    await insert(ownerId, [
      ['HKQuantityTypeIdentifierBodyMass', 72650, 'g', noon(3)],
      ['HKQuantityTypeIdentifierBodyMass', 160, 'lb', noon(2)], // 72.5747792 kg
      ['HKQuantityTypeIdentifierBodyMass', 72.4, 'kg', noon(1)],
    ], 'Scale')
    const weight = series((await dashboard()).body, 'weight')
    expect(weight).toMatchObject({ unit: 'kg', chart: 'line', per: 'day' })
    expect(weight.points).toEqual([[dateOf(3), 72.65], [dateOf(2), 72.57], [dateOf(1), 72.4]])
  })

  test('workouts are counted per week; there are seven series', async () => {
    await insert(ownerId, [
      ['HKWorkoutTypeIdentifier', null, '', noon(1), noon(1) + H, { workout_type: 'running', duration_seconds: 3600 }],
      ['HKWorkoutTypeIdentifier', null, '', noon(2), noon(2) + H, { workout_type: 'yoga', duration_seconds: 1800 }],
    ])
    const body = (await dashboard()).body
    expect(body.series.map((s: { key: string }) => s.key)).toEqual(['steps', 'stand', 'hrv', 'resting_hr', 'wrist_temp', 'weight', 'workouts'])
    const workouts = series(body, 'workouts')
    expect(workouts.per).toBe('week')
    expect(workouts.points.reduce((n: number, p: [string, number]) => n + p[1], 0)).toBe(2)
    // Weeks start on Sunday; every point's date is a Sunday.
    expect(workouts.points.every((p: [string, number]) => new Date(`${p[0]}T12:00:00Z`).getUTCDay() === 0)).toBe(true)
  })

  test('a preset counts workouts from midnight on its first date, as the other charts count it', async () => {
    // 00:30 UTC on the first date of the last 7 days: before this time of day, but on a date shown.
    await insert(ownerId, [['HKWorkoutTypeIdentifier', null, '', noon(7) - 11.5 * H, noon(7) - 11 * H, { workout_type: 'walk' }]])
    const points = series((await dashboard('days=7')).body, 'workouts').points as [string, number][]
    expect(points.reduce((n, p) => n + p[1], 0)).toBe(1)
  })

  test('a preset\'s workout average divides by the dates it counts', async () => {
    // "7 days" shows the 8 dates from 7 days ago to today. One workout at 00:30 UTC on each:
    // 8 workouts over 8 dates is 8 / (8 / 7) = 7 a week.
    await insert(ownerId, [0, 1, 2, 3, 4, 5, 6, 7].map((k) => ['HKWorkoutTypeIdentifier', null, '', noon(k) - 11.5 * H, noon(k) - 11 * H, { workout_type: 'walk' }] as Row))
    expect(series((await dashboard('days=7')).body, 'workouts').average).toBe(7)
  })

  test('a Sunday workout starts a new week; the Saturday before belongs to the week before', async () => {
    const sunday = [1, 2, 3, 4, 5, 6, 7].find((k) => new Date(noon(k)).getUTCDay() === 0)!
    await insert(ownerId, [
      ['HKWorkoutTypeIdentifier', null, '', noon(sunday), noon(sunday) + H, { workout_type: 'running', duration_seconds: 3600 }],
      ['HKWorkoutTypeIdentifier', null, '', noon(sunday + 1), noon(sunday + 1) + H, { workout_type: 'yoga', duration_seconds: 1800 }],
    ])
    const points = new Map(series((await dashboard()).body, 'workouts').points as [string, number][])
    expect(points.get(dateOf(sunday))).toBe(1)
    expect(points.get(dateOf(sunday + 7))).toBe(1)
  })

  test('a weight with no unit is read as kg, as the MCP tools read it', async () => {
    await upsertDeviceRows(pool, [{ user_id: ownerId, metric_type: 'HKQuantityTypeIdentifierBodyMass', value: 71.2, unit: null as unknown as string,
      source_device: 'Scale', metadata: null, started_at: new Date(noon(1)).toISOString(), ended_at: null }])
    expect(series((await dashboard()).body, 'weight').points).toEqual([[dateOf(1), 71.2]])
  })

  test('the workout average is per week of the window; no workouts at all is a note, not zeros', async () => {
    expect(series((await dashboard()).body, 'workouts')).toMatchObject({ points: [], average: null })
    expect(series((await dashboard()).body, 'workouts').note).toBeTruthy()
    // 12 workouts in the last 30 days, which show the 31 dates from 30 days ago to today:
    // 12 / (31 / 7) = 2.71, so 2.7 a week.
    await insert(ownerId, Array.from({ length: 12 }, (_, i) => ['HKWorkoutTypeIdentifier', null, '', noon(2 * i + 1), noon(2 * i + 1) + H, { workout_type: 'walk' }] as Row))
    expect(series((await dashboard()).body, 'workouts').average).toBe(2.7)
  })

  test('an empty chart says why in words for the person reading it', async () => {
    const enable = 'check that it is turned on for health4ai in Settings → Privacy & Security → Health.'
    // Nothing of any kind has arrived: every chart says so, not only the ones always expected.
    const empty = (await dashboard()).body
    for (const key of ['steps', 'stand', 'hrv', 'resting_hr', 'wrist_temp', 'weight', 'workouts']) {
      expect(series(empty, key).note).toBe('No Health data has arrived yet. The first import from the iPhone may still be running.')
    }
    await insert(ownerId, [['HKQuantityTypeIdentifierHeartRateVariabilitySDNN', 40, 'ms', noon(1)]], 'Apple Watch')
    await insert(ownerId, [['HKQuantityTypeIdentifierBodyMass', 70, 'kg', noon(60)]], 'Scale')
    const body = (await dashboard()).body
    // Other data arrives, but this metric never has: most likely not shared with health4ai.
    expect(series(body, 'steps').note).toBe(`Nothing has arrived for steps yet. Please ${enable}`)
    // A Watch-only metric says where it comes from.
    expect(series(body, 'resting_hr').note).toBe(`Nothing has arrived for resting heart rate yet. It comes from an Apple Watch. If you wear one, ${enable}`)
    // One the app sends only with its "All supported Health data" choice says so too.
    const allData = 'The app sends it only when its Health data choice is “All supported Health data”; if it is,'
    expect(series(body, 'stand').note).toBe(`Nothing has arrived for stand hours yet. It comes from an Apple Watch. ${allData} ${enable}`)
    expect(series(body, 'wrist_temp').note).toBe(`Nothing has arrived for wrist temperature yet. It comes from an Apple Watch. ${allData} ${enable}`)
    // Recorded before this period, just not in it.
    expect(series(body, 'weight')).toMatchObject({ points: [], note: 'Nothing recorded in this period.' })
    expect(series(body, 'hrv').note).toBeUndefined()
  })

})
