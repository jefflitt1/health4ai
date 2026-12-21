import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

class Element {
  hidden = false; disabled = false; value = 'synthetic'; textContent = ''; className = ''
  children: Element[] = []; onclick?: () => Promise<void>
  attributes = new Map<string, string>()
  append(child: Element) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  addEventListener() {}
  setAttribute(k: string, v: string) { this.attributes.set(k, v) }
  removeAttribute(k: string) { this.attributes.delete(k) }
}
/** This tab's sessionStorage, as a Map. */
function tabStorage(items = new Map<string, string>()) {
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
}

function fixture(failCleanup = false, tab: { storage?: ReturnType<typeof tabStorage>; refuse?: boolean; offline?: boolean; confirmLock?: boolean } = {}) {
  const elements = new Map<string, Element>()
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  get('new-key').hidden = true
  // As in the page's HTML, the panel starts hidden.
  get('panel').hidden = true
  let posts = 0
  const bodies: unknown[] = []
  let release: (() => void) | undefined
  let holdIssue = false
  let withoutScope = false
  const keys = [
    { id: 'older', label: 'Older', key_prefix: 'h4a_old', last_used_at: null, revoked_at: null as string | null },
    { id: 'issued', label: 'New', key_prefix: 'h4a_new', last_used_at: null, revoked_at: null as string | null },
    { id: 'reader', label: 'Dashboard', key_prefix: 'h4a_rd', scope: 'read', last_used_at: null, revoked_at: null as string | null },
  ]
  const script = readFileSync('public/index.html', 'utf8').split('<script>')[1].split('</script>')[0]
  const secretsSent: string[] = []
  let reloads = 0
  const confirms: string[] = []
  const pageshow: ((e: { persisted: boolean }) => void)[] = []
  vm.runInNewContext(script, {
    document: { getElementById: get, createElement: () => new Element(), addEventListener() {} },
    location: { origin: 'https://fixture.invalid', reload: () => { reloads++ } }, setTimeout,
    confirm: (text: string) => { confirms.push(text); return text.includes('Lock') ? tab.confirmLock ?? true : true },
    addEventListener: (type: string, f: (e: { persisted: boolean }) => void) => { if (type === 'pageshow') pageshow.push(f) },
    ...(tab.storage ? { sessionStorage: tab.storage } : {}),
    fetch: async (path: string, init: { method?: string; headers?: Record<string, string> }) => {
      if (path === '/api/setup') secretsSent.push(init.headers?.['X-Setup-Secret'] ?? '')
      if (tab.offline && path === '/api/setup') throw new TypeError('Failed to fetch')
      if (tab.refuse && path === '/api/setup') return { status: 403, ok: false, json: async () => ({ error: 'Wrong setup secret' }) }
      if (failCleanup && (path.endsWith('/revoke') || init.method !== 'POST')) throw new Error('offline')
      if (path.endsWith('/revoke')) {
        keys.find(k => path.includes(k.id))!.revoked_at = 'now'
        return { status: 204 }
      }
      if (init.method === 'POST') {
        posts++
        bodies.push(JSON.parse((init as { body?: string }).body ?? 'null'))
        if (holdIssue) await new Promise<void>(resolve => { release = resolve })
        // As the API does, the issued key carries the scope it was asked for.
        const scope = withoutScope ? undefined : (bodies.at(-1) as { scope?: string } | null)?.scope
        return { status: 201, ok: true, json: async () => ({ id: 'issued', key: 'h4a_SYNTHETIC', scope }) }
      }
      return { status: 200, ok: true, json: async () => ({ keys, person_id: 'fixture' }) }
    },
  })
  return { get, keys, secretsSent, confirms, reloads: () => reloads, showPage: (persisted: boolean) => pageshow.forEach((f) => f({ persisted })), posts: () => posts, bodies, answerWithoutScope: () => { withoutScope = true }, hold: () => { holdIssue = true }, release: () => release!(),
    revoke: async (index: number) => {
      const row = get('keys').children[index]
      await row.children[3].children[0].onclick!()
    } }
}

test('revoking the issued key clears the secret and copy panel', async () => {
  const f = fixture()
  await f.get('issue-btn').onclick!()
  expect(f.get('new-key').hidden).toBe(false)
  await f.revoke(1)
  expect(f.get('new-key').hidden).toBe(true)
  expect(f.get('new-key-value').textContent).toBe('')
})

test('revoking another key preserves the only copy of the new key', async () => {
  const f = fixture()
  await f.get('issue-btn').onclick!()
  await f.revoke(0)
  expect(f.get('new-key').hidden).toBe(false)
  expect(f.get('new-key-value').textContent).toBe('h4a_SYNTHETIC')
})

test('a second issue action during the request cannot mint another key', async () => {
  const f = fixture(); f.hold()
  const first = f.get('issue-btn').onclick!()
  expect(f.get('issue-btn').disabled).toBe(true)
  await f.get('issue-btn').onclick!()
  expect(f.posts()).toBe(1)
  f.release(); await first
  expect(f.get('issue-btn').disabled).toBe(false)
})

test('a key is issued with the scope picked, and a read key is marked in the list', async () => {
  const f = fixture()
  f.get('label').value = 'Dashboard'
  f.get('scope').value = 'read'
  await f.get('issue-btn').onclick!()
  expect(f.bodies).toEqual([{ label: 'Dashboard', scope: 'read' }])
  const keyCells = f.get('keys').children.map((row) => row.children[1].textContent)
  expect(keyCells).toEqual(['h4a_old…', 'h4a_new…', 'h4a_rd… (Read)'])
})

test('the issued key says its scope, and the next key goes back to Write', async () => {
  const f = fixture()
  f.get('scope').value = 'read'
  await f.get('issue-btn').onclick!()
  expect(f.get('new-key-scope').textContent).toBe('Read key')
  expect(f.get('scope').value).toBe('write')
  await f.get('issue-btn').onclick!()
  expect(f.bodies.map((b) => (b as { scope: string }).scope)).toEqual(['read', 'write'])
  expect(f.get('new-key-scope').textContent).toBe('Write key')
})

test('a key issued with another scope than the one picked is not shown, and the page says so', async () => {
  // A setup API from before scopes ignores the field and issues a write key, with no scope in its reply.
  const f = fixture()
  await f.get('issue-btn').onclick!() // an earlier key, still on screen
  expect(f.get('new-key').hidden).toBe(false)
  f.get('scope').value = 'read'
  f.answerWithoutScope()
  await f.get('issue-btn').onclick!()
  expect(f.get('new-key').hidden).toBe(true)
  expect(f.get('new-key-value').textContent).toBe('')
  expect(f.get('panel-error').hidden).toBe(false)
  expect(f.get('panel-error').textContent).toContain('not a read key')
  expect(f.keys.find(k => k.id === 'issued')?.revoked_at).toBe('now')
})

test('a cleanup outage keeps the scope warning and gives a recovery action', async () => {
  const f = fixture(true)
  f.get('scope').value = 'read'
  f.answerWithoutScope()
  await f.get('issue-btn').onclick!()
  const message = f.get('panel-error').textContent
  expect(message).toContain('Revocation could not be confirmed')
  expect(message).toContain('Reload the setup page')
  expect(f.get('new-key-value').textContent).toBe('')
})

// The setup secret in this tab's sessionStorage: the setup page and CPAP import open without asking
// again until the tab closes or Lock is pressed. The Element stand-in's value is 'synthetic'.
const flush = () => new Promise((r) => setTimeout(r, 0))

test('an unlock keeps the secret for this tab', async () => {
  const storage = tabStorage()
  const f = fixture(false, { storage })
  await f.get('unlock-btn').onclick!()
  expect(f.get('panel').hidden).toBe(false)
  expect([...storage.items]).toEqual([['h4a-setup-secret', 'synthetic']])
})

test('a page opened with a kept secret unlocks with it, without typing', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'kept']]))
  const f = fixture(false, { storage })
  await flush()
  expect(f.secretsSent).toEqual(['kept'])
  expect(f.get('unlock').hidden).toBe(true)
  expect(f.get('panel').hidden).toBe(false)
})

test('a kept secret the site refuses is dropped and the page asks for one', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'old']]))
  const f = fixture(false, { storage, refuse: true })
  await flush()
  expect(f.get('panel').hidden).toBe(true)
  expect(f.get('unlock').hidden).toBe(false)
  expect(f.get('unlock-error').textContent).toBe('Wrong setup secret')
  expect(storage.items.size).toBe(0)
})

test('Lock forgets the secret and reloads the page', async () => {
  const storage = tabStorage()
  const f = fixture(false, { storage })
  await f.get('unlock-btn').onclick!()
  await f.get('lock-btn').onclick!()
  expect(storage.items.size).toBe(0)
  expect(f.reloads()).toBe(1)
})

test('without sessionStorage the page unlocks as before and keeps nothing', async () => {
  const f = fixture()
  await flush()
  expect(f.secretsSent).toEqual([])
  await f.get('unlock-btn').onclick!()
  expect(f.get('panel').hidden).toBe(false)
})

test('a kept secret is never put in the secret field, so a refused one is not typed over', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'old']]))
  const f = fixture(false, { storage, refuse: true })
  await flush()
  expect(f.get('secret').value).toBe('synthetic')
})

test('a network error keeps the secret for the next try; only a refusal drops it', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'kept']]))
  const f = fixture(false, { storage, offline: true })
  await flush()
  expect(f.get('panel').hidden).toBe(true)
  expect([...storage.items]).toEqual([['h4a-setup-secret', 'kept']])
})

test('Lock asks first while a new key is on screen, and does nothing if the answer is no', async () => {
  const storage = tabStorage()
  const f = fixture(false, { storage, confirmLock: false })
  await f.get('unlock-btn').onclick!()
  await f.get('issue-btn').onclick!()
  expect(f.get('new-key').hidden).toBe(false)
  await f.get('lock-btn').onclick!()
  expect(f.confirms.some((c) => c.includes('Lock'))).toBe(true)
  expect(f.reloads()).toBe(0)
  expect(storage.items.size).toBe(1)
})

test('a page brought back by Back after Lock on another page locks itself', async () => {
  const storage = tabStorage()
  const f = fixture(false, { storage })
  await f.get('unlock-btn').onclick!()
  storage.items.clear() // Lock on the CPAP page
  f.showPage(true)
  expect(f.reloads()).toBe(1)
})

test('a page brought back by Back with the secret still kept stays open', async () => {
  const storage = tabStorage()
  const f = fixture(false, { storage })
  await f.get('unlock-btn').onclick!()
  f.showPage(true)
  expect(f.reloads()).toBe(0)
})

test('where storage is refused, Back discards the cached secret', async () => {
  const deny = () => { throw new DOMException('denied', 'SecurityError') }
  const refused = { items: new Map<string, string>(), getItem: deny, setItem: deny, removeItem: deny }
  const f = fixture(false, { storage: refused })
  await f.get('unlock-btn').onclick!()
  expect(f.get('panel').hidden).toBe(false)
  f.showPage(true)
  expect(f.reloads()).toBe(1)
})

test('Lock clears a saved secret even if removal throws', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage })
  await f.get('unlock-btn').onclick!()
  storage.removeItem = () => { throw new DOMException('denied', 'SecurityError') }
  await f.get('lock-btn').onclick!()
  expect(storage.getItem('h4a-setup-secret')).toBeFalsy()
  expect(f.reloads()).toBe(1)
})

test('Lock hides the panel and stops reload if storage cannot be cleared', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage })
  await f.get('unlock-btn').onclick!()
  storage.removeItem = storage.setItem = () => { throw new DOMException('denied', 'SecurityError') }
  await f.get('lock-btn').onclick!()
  expect(f.get('panel').hidden).toBe(true)
  expect(f.get('unlock-error').textContent).toContain('Clear site data')
  expect(f.reloads()).toBe(0)
})
