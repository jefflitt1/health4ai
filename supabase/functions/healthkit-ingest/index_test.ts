// Drives the deployed entry point (index.ts), not a copy of its logic: Deno.serve is captured and
// the Supabase client is replaced by fake_supabase.ts through the import map. No network, no DB.
//
//   deno test --allow-env --import-map supabase/functions/healthkit-ingest/test_import_map.json \
//     supabase/functions/healthkit-ingest/index_test.ts

import { calls, type Row, USER_ID } from './fake_supabase.ts'

const STEPS = 'HKQuantityTypeIdentifierStepCount'
const HEART_RATE = 'HKQuantityTypeIdentifierHeartRate'
const MERGED = 'HealthKit (all sources)'

let handler: (req: Request) => Promise<Response> = () => Promise.reject(new Error('index.ts not loaded'))
const realServe = Deno.serve
Deno.env.set('SUPABASE_URL', 'http://localhost')
Deno.env.set('SUPABASE_ANON_KEY', 'test-anon')
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-service')
Object.defineProperty(Deno, 'serve', {
  configurable: true,
  value: (h: typeof handler) => { handler = h },
})
await import('./index.ts')
Object.defineProperty(Deno, 'serve', { configurable: true, value: realServe })

function equal(actual: unknown, expected: unknown, what: string) {
  const [a, e] = [JSON.stringify(actual), JSON.stringify(expected)]
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`)
}

async function post(samples: unknown[]): Promise<{ status: number; body: Row }> {
  calls.reset()
  const res = await handler(new Request('http://localhost/healthkit-ingest', {
    method: 'POST',
    headers: { Authorization: 'Bearer test-token' },
    body: JSON.stringify({ samples }),
  }))
  return { status: res.status, body: await res.json() }
}

const heartRate = (over: Row = {}): Row => ({
  metric_type: HEART_RATE, value: 61, unit: 'count/min', source_device: 'Apple Watch',
  started_at: '2026-12-20T10:00:00.000Z', ended_at: '2026-12-20T10:00:00.000Z', ...over,
})

const mergedSteps = (hour: number, value: number): Row => ({
  metric_type: STEPS, value, unit: 'count', source_device: MERGED,
  started_at: `2026-12-20T${String(hour).padStart(2, '0')}:00:00.000Z`,
  ended_at: `2026-12-20T${String(hour + 1).padStart(2, '0')}:00:00.000Z`,
})

const mergedValues = () => calls.rpcs.flatMap((c) => c.args.p_rows.map((r) => r.value))

Deno.test('per-device rows are upserted for the verified user on the four-column key', async () => {
  const { status, body } = await post([heartRate(), heartRate({ source_device: 'Oura' })])
  equal(status, 200, 'status')
  equal(body.inserted, 2, 'inserted')
  equal(calls.upserts[0].onConflict, 'user_id,metric_type,source_device,started_at', 'conflict key')
  equal(calls.upserts[0].rows.map((r) => r.user_id), [USER_ID, USER_ID], 'user_id')
})

Deno.test('a merged hour of 0 is skipped, so it cannot delete the hour it has no total for', async () => {
  const { status, body } = await post([mergedSteps(10, 0), mergedSteps(11, 250), mergedSteps(12, -4)])
  equal(status, 200, 'status')
  equal(mergedValues(), [250], 'merged values sent to health4ai_replace_merged_hours')
  equal(body.inserted, 1, 'inserted')
  equal(body.skipped_merged_hours, 2, 'skipped_merged_hours')
})

Deno.test('a batch of only empty merged hours writes and deletes nothing', async () => {
  const { status, body } = await post([mergedSteps(10, 0)])
  equal(status, 200, 'status')
  equal(calls.rpcs.length, 0, 'replace calls')
  equal(body.inserted, 0, 'inserted')
})

Deno.test('a 0 never displaces the real total for the same hour, whichever comes first', async () => {
  await post([mergedSteps(10, 420), mergedSteps(10, 0)])
  equal(mergedValues(), [420], 'positive first')
  await post([mergedSteps(10, 0), mergedSteps(10, 420)])
  equal(mergedValues(), [420], 'zero first')
})

// Each of these used to reach Postgres (or crash the handler) and answer 500, which the app
// retries for ever; the strings "NaN" and "Infinity" were STORED and poisoned every later sum.
for (const [name, sample] of Object.entries({
  'null': null,
  'an array': [],
  'a string': 'sample',
  'no metric_type': heartRate({ metric_type: undefined }),
  'an empty metric_type': heartRate({ metric_type: '' }),
  'the value "NaN"': heartRate({ value: 'NaN' }),
  'the value "Infinity"': heartRate({ value: 'Infinity' }),
  'a boolean value': heartRate({ value: true }),
})) {
  Deno.test(`a sample that is or has ${name} is refused with 400 and stores nothing`, async () => {
    const { status } = await post([heartRate(), sample])
    equal(status, 400, 'status')
    equal(calls.upserts.length + calls.rpcs.length, 0, 'database calls')
  })
}

Deno.test('a null or absent value and absent metadata are still accepted', async () => {
  const { status } = await post([
    heartRate({ value: null }),
    heartRate({ value: undefined, started_at: '2026-12-20T10:01:00.000Z' }),
  ])
  equal(status, 200, 'status')
  equal(calls.upserts[0].rows.map((r) => r.value), [null, null], 'values')
})
