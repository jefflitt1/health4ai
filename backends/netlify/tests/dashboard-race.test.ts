import { expect, test, vi } from 'vitest'

vi.mock('../app/charts.ts', () => ({}))
vi.mock('../app/trend.ts', () => ({}))

test('returning to a cached period invalidates a pending load', async () => {
  const element = () => ({ hidden: false, value: 'test', setAttribute() {}, removeAttribute() {},
    replaceChildren() {}, dataset: { days: '365' }, onclick: () => {} })
  const nodes = new Map<string, ReturnType<typeof element>>()
  function get(id: string) {
    if (!nodes.has(id)) nodes.set(id, element())
    return nodes.get(id)!
  }
  const button = element()
  vi.stubGlobal('document', { getElementById: get, querySelectorAll: () => [button] })
  vi.stubGlobal('location', { hash: '' })
  vi.stubGlobal('addEventListener', () => {})
  vi.stubGlobal('sessionStorage', { getItem: () => null, setItem() {} })
  const reply = (first_date: string | null) => Response.json({ first_date, series: [], time_zone: 'UTC' })
  let resolve!: (response: Response) => void
  const request = vi.fn().mockResolvedValueOnce(reply(null))
    .mockReturnValueOnce(new Promise<Response>(done => { resolve = done }))
  vi.stubGlobal('fetch', request)
  try {
    await import('../app/main.ts')
    await (get('unlock-form') as unknown as HTMLFormElement).onsubmit!(new Event('submit') as SubmitEvent)
    button.onclick()
    button.dataset.days = '7'
    button.onclick()
    resolve(reply('2026-01-01'))
    await new Promise(done => setImmediate(done))
    expect(request).toHaveBeenCalledTimes(2)
    expect(get('first-run').hidden).toBe(false)
    expect(get('charts-status').hidden).toBe(true)
    request.mockResolvedValueOnce(Response.json({}, { status: 429 }))
    button.dataset.days = '365'
    button.onclick()
    await new Promise(done => setImmediate(done))
    expect(get('error').hidden).toBe(false)
    expect(get('charts').hidden).toBe(true)
    expect(get('first-run').hidden).toBe(true)
    button.dataset.days = '7'
    button.onclick()
    expect(get('charts').hidden).toBe(false)
    expect(get('first-run').hidden).toBe(false)
    expect(request).toHaveBeenCalledTimes(3)
  } finally { vi.unstubAllGlobals() }
})
