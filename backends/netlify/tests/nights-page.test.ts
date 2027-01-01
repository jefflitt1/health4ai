// What the dashboard's sleep section and the Night view do with answers that arrive late, fail, or
// are refused. The page is stubbed; drawing is replaced by a record of what would have been drawn.

import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const drawn: string[] = []
vi.mock('../app/sleep.ts', () => ({
  renderLatestNight: () => {}, retitleLatestNight: () => {},
  renderSleep: (_a: unknown, _b: unknown, data: { from: string }) => { drawn.push(data.from); return () => { drawn.push(`freed ${data.from}`) } },
}))
vi.mock('../app/night.ts', () => ({
  nightSubtitle: () => '', renderNightHead: () => {},
  renderNight: (_a: unknown, night: { date: string }) => { drawn.push(night.date); return () => { drawn.push(`freed ${night.date}`) } },
}))

const nodes = new Map<string, { hidden: boolean; textContent: string; replaceChildren(): void; contains(): boolean; querySelector(): null }>()
const node = (id: string) => {
  if (!nodes.has(id)) nodes.set(id, { hidden: false, textContent: '', replaceChildren() {}, contains: () => false, querySelector: () => null })
  return nodes.get(id)!
}
const nightsFrom = (from: string) => ({ from, to: '2026-01-31', time_zone: 'UTC', latest_cpap_night: null, nights: [{}] })
/** A `get` whose answers the test gives, in any order. */
function pending() {
  const calls: { path: string; resolve: (body: unknown) => void; reject: (err: unknown) => void }[] = []
  return { calls, get: (path: string) => new Promise<unknown>((resolve, reject) => { calls.push({ path, resolve, reject }) }) }
}
let page: typeof import('../app/nights.ts')

beforeEach(async () => {
  drawn.length = 0
  nodes.clear()
  vi.stubGlobal('document', { getElementById: node, activeElement: null })
  vi.stubGlobal('addEventListener', () => {})
  vi.resetModules()
  page = await import('../app/nights.ts')
})
afterEach(() => { vi.unstubAllGlobals() })

test('only the newest period is drawn, whichever answer comes first', async () => {
  const { calls, get } = pending()
  const old = page.loadSleep(get, { days: 365 })
  const now = page.loadSleep(get, { days: 7 })
  expect(calls.map((c) => c.path)).toEqual(['/api/nights?days=365', '/api/nights?days=7'])
  calls[1].resolve(nightsFrom('2026-01-24'))
  calls[0].resolve(nightsFrom('2025-01-31'))
  await Promise.all([old, now])
  expect(drawn).toEqual(['2026-01-24'])
})

test('a period already shown is not asked for again; a new one frees its charts first', async () => {
  const { calls, get } = pending()
  const first = page.loadSleep(get, { days: 7 })
  calls[0].resolve(nightsFrom('2026-01-24'))
  await first
  await page.loadSleep(get, { days: 7 })
  expect(calls).toHaveLength(1)
  void page.loadSleep(get, { days: 30 })
  expect(drawn).toEqual(['2026-01-24', 'freed 2026-01-24'])
})

test('after a Lock, neither the sleep section nor a Night still loading is drawn', async () => {
  const { calls, get } = pending()
  const loads = [page.loadSleep(get, { days: 7 }), page.openNight(get, '2026-01-30', 'UTC')]
  page.clearSleep()
  page.closeNight()
  calls[0].resolve(nightsFrom('2026-01-24'))
  calls[1].reject(Object.assign(new Error('revoked'), { status: 401 }))
  await Promise.all(loads)
  expect(drawn).toEqual([])
  expect(node('sleep').hidden).toBe(true)
})

test('a refused key is passed on, so the page locks; any other failure is said in place and tried again', async () => {
  const { calls, get } = pending()
  const refused = page.loadSleep(get, { days: 7 })
  calls[0].reject(Object.assign(new Error('revoked'), { status: 401 }))
  await expect(refused).rejects.toThrow('revoked')
  const failed = page.loadSleep(get, { days: 7 })
  calls[1].reject(Object.assign(new Error('Could not load your Nights (502)'), { status: 502 }))
  await failed
  expect(node('sleep-status')).toMatchObject({ hidden: false, textContent: 'Could not load your Nights (502)' })
  void page.loadSleep(get, { days: 7 })
  expect(calls).toHaveLength(3)
})

test('stepping on before a Night loads draws only the last one; a missing Night says so', async () => {
  const { calls, get } = pending()
  const loads = [page.openNight(get, '2026-01-29', 'UTC'), page.openNight(get, '2026-01-30', 'UTC')]
  calls[1].resolve({ date: '2026-01-30', prev: null, next: null })
  calls[0].resolve({ date: '2026-01-29', prev: null, next: null })
  await Promise.all(loads)
  expect(drawn).toEqual(['2026-01-30'])
  const missing = page.openNight(get, '2026-01-02', 'UTC') // a Friday
  calls[2].reject(Object.assign(new Error('Nothing'), { status: 404 }))
  await missing
  expect(node('night-status')).toMatchObject({ hidden: false, textContent: 'Nothing was recorded for the Night of Friday, Jan 2.' })
})
