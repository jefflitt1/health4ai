// A read key refused while the page opens straight on a Night: /api/dashboard accepted it, then it was
// revoked before /api/nights/<date> was asked.

import { expect, test, vi } from 'vitest'

vi.mock('../app/charts.ts', () => ({}))
vi.mock('../app/trend.ts', () => ({}))
vi.mock('../app/nights.ts', () => ({
  clearSleep() {}, closeNight() {}, loadSleep: async () => {},
  openNight: (get: (path: string, what: string) => Promise<unknown>, date: string) => get(`/api/nights/${date}`, 'this Night'),
}))

test('locks the page and says why', async () => {
  const element = () => ({ hidden: false, value: 'test', textContent: '', setAttribute() {}, removeAttribute() {},
    replaceChildren() {}, focus() {}, dataset: { days: '7' }, onclick: () => {} })
  const nodes = new Map<string, ReturnType<typeof element>>()
  const get = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, element())
    return nodes.get(id)!
  }
  vi.stubGlobal('document', { getElementById: get, querySelectorAll: () => [] })
  vi.stubGlobal('location', { hash: '#night/2026-10-23' })
  vi.stubGlobal('addEventListener', () => {})
  const stored = new Map<string, string>()
  vi.stubGlobal('sessionStorage', { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => { stored.set(k, v) }, removeItem: (k: string) => { stored.delete(k) } })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ first_date: '2026-01-01', series: [], time_zone: 'UTC' }))
    .mockResolvedValueOnce(Response.json({ error: 'This is not an active read key for this site' }, { status: 401 })))
  try {
    await import('../app/main.ts')
    await (get('unlock-form') as unknown as HTMLFormElement).onsubmit!(new Event('submit') as SubmitEvent)
    expect([get('home').hidden, get('unlock').hidden]).toEqual([true, false])
    expect(get('unlock-error')).toMatchObject({ hidden: false, textContent: 'This is not an active read key for this site' })
    expect(stored.size).toBe(0)
  } finally { vi.unstubAllGlobals() }
})
