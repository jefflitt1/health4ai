// /mcp over the real MCP SDK against a local Netlify Database. Expected behaviour comes from the
// MCP Streamable HTTP spec (JSON-RPC over POST), the Python server's tool list in
// mcp-server/health4ai/server.py, and the read/write key rule in docs/adr/0001.

import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { NetlifyDB } from '@netlify/database-dev'
import pg from 'pg'
import { ensureOwner, issueDeviceKey, revokeDeviceKey } from '../src/store.ts'
import { handleMcp } from '../src/mcp/handler.ts'

let db: NetlifyDB
let pool: pg.Pool
let readKey: string
let writeKey: string

beforeAll(async () => {
  db = new NetlifyDB({ logger: () => {} })
  const connectionString = await db.start()
  await db.applyMigrations('./netlify/database/migrations')
  pool = new pg.Pool({ connectionString, max: 1 })
  const owner = await ensureOwner(pool)
  readKey = (await issueDeviceKey(pool, owner, 'Claude', 'read')).key
  writeKey = (await issueDeviceKey(pool, owner, 'iPhone', 'write')).key
})

afterAll(async () => {
  await pool?.end()
  await db?.stop()
})

function rpc(key: string | null, method: string, params: object = {}, init: RequestInit = {}, tz = 'UTC') {
  return handleMcp(new Request('https://example.test/mcp', {
    method: 'POST',
    headers: {
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    ...init,
  }), () => pool, tz)
}

test('lists the eleven tools, read-only', async () => {
  const body = await (await rpc(readKey, 'tools/list')).json()
  expect(body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
    'compare_periods', 'get_coaching_brief', 'get_daily_snapshot', 'get_health_summary',
    'get_hrv_trend', 'get_long_term_trend', 'get_metric_stats', 'get_sleep', 'get_workouts', 'query_metric', 'search_records',
  ])
  expect(body.result.tools.every((t: { annotations?: { readOnlyHint?: boolean } }) => t.annotations?.readOnlyHint)).toBe(true)
})

test('numeric arguments sent as strings are coerced, as FastMCP does', async () => {
  const body = await (await rpc(readKey, 'tools/call', { name: 'get_health_summary', arguments: { days: '14' } })).json()
  expect(body.result.isError).toBeFalsy()
  expect(JSON.parse(body.result.content[0].text).period_days).toBe(14)
})

test('search_records thresholds: null or omitted means no filter, never 0', async () => {
  for (const args of [{}, { min_value: null, max_value: null }, { min_value: '40' }]) {
    const body = await (await rpc(readKey, 'tools/call', {
      name: 'search_records', arguments: { metric_type: 'HKQuantityTypeIdentifierHeartRate', ...args },
    })).json()
    expect(body.result.isError).toBeFalsy()
    const want = 'min_value' in args && args.min_value !== null ? 40 : null
    expect(JSON.parse(body.result.content[0].text).filters).toEqual({ min_value: want, max_value: null })
  }
  // FastMCP rejects an empty threshold; it must not become a filter at 0.
  const body = await (await rpc(readKey, 'tools/call', {
    name: 'search_records', arguments: { metric_type: 'HKQuantityTypeIdentifierHeartRate', max_value: '' },
  })).json()
  expect(body.result.isError).toBe(true)
})

test('a write key, no key, or an unknown key is 401 with a Bearer challenge', async () => {
  for (const key of [writeKey, null, 'h4a_unknown']) {
    const res = await rpc(key, 'tools/list')
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toBe('Bearer')
  }
})

test('GET is refused: a stateless function cannot hold an SSE stream', async () => {
  const res = await handleMcp(new Request('https://example.test/mcp', {
    headers: { Authorization: `Bearer ${readKey}` },
  }), () => pool, 'UTC')
  expect(res.status).toBe(405)
})

test('a bad HEALTH4AI_TZ answers with the variable named, not a bare 500', async () => {
  const res = await rpc(readKey, 'tools/list', {}, {}, 'America/NewYork')
  expect(res.status).toBe(500)
  expect((await res.json()).error).toMatch(/HEALTH4AI_TZ/)
})

test('every answer forbids caching, and a tool result never carries the person ID', async () => {
  const call = await rpc(readKey, 'tools/call', { name: 'get_health_summary', arguments: {} })
  for (const res of [call, await rpc(writeKey, 'tools/list'), await rpc(readKey, 'tools/list', {}, {}, 'America/NewYork')]) {
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
  }
  const { rows: [{ id }] } = await pool.query('SELECT id FROM people')
  expect(await call.text()).not.toContain(id)
})

test('a revoked read key is refused', async () => {
  const { rows: [{ id: owner }] } = await pool.query('SELECT id FROM people')
  const issued = await issueDeviceKey(pool, owner, 'Lost laptop', 'read')
  expect((await rpc(issued.key, 'tools/list')).status).toBe(200)
  await revokeDeviceKey(pool, owner, issued.id)
  expect((await rpc(issued.key, 'tools/list')).status).toBe(401)
})

test('a read key returns only its own person\'s data', async () => {
  const { rows: [{ id: other }] } = await pool.query(`INSERT INTO people (display_name) VALUES ('Other') RETURNING id`)
  await pool.query(
    `INSERT INTO healthkit_metrics (user_id, metric_type, value, unit, source_device, started_at)
     VALUES ($1, 'HKQuantityTypeIdentifierHeartRate', 61, 'count/min', 'Watch', now() - interval '1 hour')`, [other])
  const count = async (key: string) => {
    const body = await (await rpc(key, 'tools/call', {
      name: 'query_metric', arguments: { metric_type: 'HKQuantityTypeIdentifierHeartRate' },
    })).json()
    return JSON.parse(body.result.content[0].text).count
  }
  const otherKey = (await issueDeviceKey(pool, other, 'Other', 'read')).key
  expect([await count(readKey), await count(otherKey)]).toEqual([0, 1])
})

test.each([[null], [''], [[]], [1.5], ['x']])('days %j is refused, as FastMCP refuses it, never read as 0', async (days) => {
  const body = await (await rpc(readKey, 'tools/call', { name: 'get_health_summary', arguments: { days } })).json()
  expect(body.result.isError).toBe(true)
})

test('a failing query is logged and answered without the database\'s own message', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const failing = {
    query: (text: string, params?: unknown[]) => (text.includes('device_keys')
      ? pool.query(text, params)
      : Promise.reject(Object.assign(new Error('relation "secret_table" does not exist'), { code: '42P01' }))),
  } as unknown as pg.Pool
  try {
    const res = await handleMcp(new Request('https://example.test/mcp', {
      method: 'POST',
      headers: { Authorization: `Bearer ${readKey}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_workouts', arguments: {} } }),
    }), () => failing, 'UTC')
    const { result } = await res.json()
    expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Internal error' }] })
    expect(log).toHaveBeenCalledWith('mcp get_workouts failed', { name: 'Error', code: '42P01' })
  } finally {
    log.mockRestore()
  }
})

test('tools/list tells the client each default, as FastMCP does', async () => {
  const { result } = await (await rpc(readKey, 'tools/list')).json()
  const defaults = Object.fromEntries(result.tools.map((t: { name: string; inputSchema: { properties?: Record<string, { default?: unknown }> } }) =>
    [t.name, Object.fromEntries(Object.entries(t.inputSchema.properties ?? {}).flatMap(([k, v]) => ('default' in v ? [[k, v.default]] : [])))]))
  // The signatures in mcp-server/health4ai/tools.py.
  expect(defaults).toEqual({
    get_health_summary: { days: 7 }, get_sleep: { days: 7 }, get_hrv_trend: { days: 30 },
    query_metric: { days: 7, limit: 200 }, get_workouts: { days: 30, limit: 20 }, get_daily_snapshot: { date: '' },
    get_long_term_trend: { months: 24 }, get_coaching_brief: {},
    search_records: { days: 90, min_value: null, max_value: null, limit: 100 }, get_metric_stats: { days: 90 },
    compare_periods: { label_a: 'Period A', label_b: 'Period B' },
  })
})
