// The CPAP import page's script, run against stand-in elements and a stand-in card reader. Expected
// behaviour: only the current card and clock may fill the preview, show errors, or be uploaded,
// regardless of when earlier reads and clock checks finish.

import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { sameClock } from '../public/cpap.js'

class Element {
  hidden = false; disabled = false; value = 'UTC'; textContent = ''
  files: unknown[] = []
  children: Element[] = []
  onclick?: () => Promise<void>; onchange?: () => Promise<void>; oninput?: () => void
  append(child: Element) { this.children.push(child) }
  replaceChildren() { this.children = [] }
  addEventListener() {}
  setAttribute() {}
  removeAttribute() {}
}

/** A card file whose bytes arrive when `release` is called, or at once. */
function file(path: string, text: string, held = false) {
  let release = () => {}
  const bytes = new TextEncoder().encode(text).buffer
  return {
    webkitRelativePath: path, name: 'STR.edf',
    arrayBuffer: () => (held ? new Promise<ArrayBuffer>((r) => { release = () => r(bytes) }) : Promise.resolve(bytes)),
    release: () => release(),
  }
}

type StoredClocks = { clocks: string[]; unrecorded: boolean }
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

/** This tab's sessionStorage, as a Map. */
function tabStorage(items = new Map<string, string>()) {
  return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => { items.set(k, v) }, removeItem: (k: string) => { items.delete(k) } }
}

function fixture(stored: StoredClocks | null | (() => Promise<StoredClocks | null>) = { clocks: [], unrecorded: false },
  tab: { storage?: ReturnType<typeof tabStorage>; refuse?: boolean; offline?: boolean; confirmLock?: boolean; holdUpload?: boolean } = {}) {
  const elements = new Map<string, Element>()
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element())
    return elements.get(id)!
  }
  const uploaded: unknown[][] = []
  const secretsSent: string[] = []
  let reloads = 0
  const confirms: string[] = []
  const pageshow: ((e: { persisted: boolean }) => void)[] = []
  let finishUpload = () => {}
  // As in the page's HTML, the panel starts hidden.
  get('panel').hidden = true
  const script = readFileSync('public/cpap.html', 'utf8').split('<script type="module">')[1].split('</script>')[0]
    .replace(/^\s*import .* from '\.\/cpap\.js'\s*$/m, '')
  vm.runInNewContext(script, {
    document: { getElementById: get, createElement: () => new Element() },
    setTimeout, Uint8Array, TextDecoder, AbortSignal,
    // This computer's zone, whatever the machine running the tests is set to.
    Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: 'America/Toronto' }) }) },
    // GET /api/setup/cpap-clock answers with the clocks earlier imports used.
    location: { reload: () => { reloads++ } },
    confirm: (text: string) => { confirms.push(text); return tab.confirmLock ?? true },
    addEventListener: (type: string, f: (e: { persisted: boolean }) => void) => { if (type === 'pageshow') pageshow.push(f) },
    ...(tab.storage ? { sessionStorage: tab.storage } : {}),
    fetch: async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url === '/api/setup') {
        secretsSent.push(init?.headers?.['X-Setup-Secret'] ?? '')
        if (tab.offline) throw new TypeError('Failed to fetch')
        return tab.refuse ? { ok: false, status: 403, json: async () => ({ error: 'Wrong setup secret' }) } : { ok: true, status: 200, json: async () => ({ person_id: 'fixture' }) }
      }
      const response = typeof stored === 'function' ? await stored() : stored
      return { ok: url === '/api/setup/cpap-clock' && response !== null, json: async () => response }
    },
    STUB_MINUTES: 5,
    pickCardFiles: (paths: string[]) => ({ str: paths.find((p) => p.endsWith('STR.edf')) ?? null,
      settings: paths.find((p) => p.endsWith('CurrentSettings.json')) ?? null, events: [], leaks: [] }),
    // The settings file's text is the clock it records; "bad" is unreadable, "" records none.
    readCardClock: (bytes: Uint8Array) => {
      const text = new TextDecoder().decode(bytes)
      if (text === 'bad') throw new Error('The card\'s TimeZoneOffset is not ±HH:MM ("bad")')
      return text || null
    },
    wallToInstant: (_wall: number, clock: string) => { if (!clock || clock === 'Nowhere') throw new RangeError('Invalid time zone'); return 0 },
    readLeakFile: () => { throw new Error('no leak files here') },
    // The card's "STR.edf" text names it; each card reads as one Sample carrying that name.
    readCard: (card: { str: Uint8Array }) => {
      const name = new TextDecoder().decode(card.str)
      if (name === 'bad') throw new Error('Not an EDF file')
      return { nights: [{ date: name, usageHours: 1, sessions: 1, events: 0 }], samples: [{ name }],
        stats: { nights: 1, events: 0, leakMinutes: 0, stubSessions: 0, droppedEvents: 0, droppedLeakFiles: 0, unreadable: [], skippedSummaries: [] } }
    },
    sameClock,
    uploadSamples: async (samples: unknown[]) => {
      if (tab.holdUpload) await new Promise<void>((r) => { finishUpload = r })
      uploaded.push(samples); return { inserted: samples.length, batches: 1 }
    },
  })
  const pick = (...files: ReturnType<typeof file>[]) => { get('folder').files = files; return get('folder').onchange!() }
  const typeClock = (clock: string) => {
    get('zone').value = clock
    get('zone').oninput!()
  }
  const changeClock = (clock: string) => {
    typeClock(clock)
    return get('zone').onchange!()
  }
  return { get, uploaded, pick, typeClock, changeClock, secretsSent, confirms, reloads: () => reloads,
    showPage: (persisted: boolean) => pageshow.forEach((f) => f({ persisted })), finishUpload: () => finishUpload() }
}

test('a folder picked while an earlier one is still being read is the one previewed and uploaded', async () => {
  const f = fixture()
  const a = file('A/STR.edf', 'card A', true)
  const first = f.pick(a)
  await f.pick(file('B/STR.edf', 'card B'))
  expect(f.get('summary').textContent).toContain('card B')
  a.release(); await first
  expect(f.get('summary').textContent).toContain('card B')
  expect(f.get('result').hidden).toBe(false)
  expect(f.get('reading').hidden).toBe(true)
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([[{ name: 'card B' }]])
})

test('an earlier folder that fails late shows no error over the later one', async () => {
  const f = fixture()
  const a = file('A/STR.edf', 'bad', true)
  const first = f.pick(a)
  await f.pick(file('B/STR.edf', 'card B'))
  a.release(); await first
  expect(f.get('panel-error').hidden).toBe(true)
  expect(f.get('summary').textContent).toContain('card B')
})

test('while a later folder is being read, nothing from the earlier one can be uploaded', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'))
  const b = file('B/STR.edf', 'card B', true)
  const second = f.pick(b)
  expect(f.get('result').hidden).toBe(true)
  expect(f.get('reading').hidden).toBe(false)
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([])
  b.release(); await second
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([[{ name: 'card B' }]])
})

test('a folder without STR.edf picked while another is being read clears the reading status', async () => {
  const f = fixture()
  const a = file('A/STR.edf', 'card A', true)
  const first = f.pick(a)
  expect(f.get('reading').hidden).toBe(false)
  await f.pick(file('B/notes.txt', 'not a card'))
  expect(f.get('reading').hidden).toBe(true)
  expect(f.get('panel-error').hidden).toBe(false)
  a.release(); await first
  expect(f.get('reading').hidden).toBe(true)
  expect(f.get('panel-error').textContent).toContain('No STR.edf')
  expect(f.get('result').hidden).toBe(true)
})

test('the clock on the card fills the clock field and says so', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('zone').value).toBe('-05:00')
  expect(f.get('zone-note').textContent).toContain('UTC-05:00, from the card')
  expect(f.get('summary').textContent).toContain('card A')
})

test('a card without a clock keeps the computer\'s zone and says the card has none', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', ''))
  expect(f.get('zone').value).toBe('America/Toronto')
  expect(f.get('zone-note').textContent).toContain('does not record')
})

test('a clock typed before picking is kept, whatever the card says', async () => {
  const f = fixture()
  f.get('zone').value = '+01:00'; f.get('zone').oninput!()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('zone').value).toBe('+01:00')
  expect(f.get('zone-note').textContent).toContain('the card says UTC-05:00')
})

test('an unreadable clock on the card is said, and the card waits for a typed clock', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', 'bad'))
  expect(f.get('zone-note').textContent).toContain('TimeZoneOffset')
  expect(f.get('panel-error').textContent).toContain('Type the machine\'s clock')
  expect(f.get('result').hidden).toBe(true)
  f.get('zone').value = '-05:00'; f.get('zone').oninput!()
  await f.get('zone').onchange!()
  expect(f.get('summary').textContent).toContain('card A')
  expect(f.get('result').hidden).toBe(false)
})

test('clearing a typed clock hands the field back to the card', async () => {
  const f = fixture()
  f.get('zone').value = '+01:00'; f.get('zone').oninput!()
  f.get('zone').value = ''; f.get('zone').oninput!()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('zone').value).toBe('-05:00')
})

test('the note follows the clock field before any card is read', async () => {
  const f = fixture()
  f.get('zone').value = '-05:00'; f.get('zone').oninput!()
  await f.get('zone').onchange!()
  expect(f.get('zone-note').textContent).toContain('Using the clock you typed (-05:00)')
})

test('an unknown clock is refused by name', async () => {
  const f = fixture()
  f.get('zone').value = 'Nowhere'; f.get('zone').oninput!()
  await f.pick(file('A/STR.edf', 'card A'))
  expect(f.get('panel-error').textContent).toContain('Unknown clock "Nowhere"')
  expect(f.get('result').hidden).toBe(true)
})

test.each([
  ['another clock', { clocks: ['America/Toronto'], unrecorded: false }, 'America/Toronto'],
  ['an unrecorded clock', { clocks: [], unrecorded: true }, 'unrecorded'],
])('earlier imports on %s are warned about before Upload', async (_name, stored, named) => {
  const f = fixture(stored)
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('clock-warning').hidden).toBe(false)
  expect(f.get('clock-warning').textContent).toContain(named)
})

test('earlier imports on the same clock bring no warning', async () => {
  const f = fixture({ clocks: ['-05:00'], unrecorded: false })
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('clock-warning').hidden).toBe(true)
})

test('typing the computer\'s own zone still counts as typed', async () => {
  const f = fixture()
  f.get('zone').value = 'America/Toronto'; f.get('zone').oninput!()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('zone').value).toBe('America/Toronto')
})

test('the note follows a clock typed after picking', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', 'bad'))
  f.get('zone').value = '-05:00'; f.get('zone').oninput!()
  await f.get('zone').onchange!()
  expect(f.get('zone-note').textContent).toContain('Using the clock you typed (-05:00)')
})

test('a clock check that fails says so instead of showing nothing', async () => {
  const f = fixture(null)
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('clock-warning').hidden).toBe(false)
  expect(f.get('clock-warning').textContent).toContain('Could not check')
  expect(f.get('upload-btn').disabled).toBe(false)
})

test('the warning says what uploading does, and promises no removal the page cannot do', async () => {
  const f = fixture({ clocks: ['America/Toronto'], unrecorded: false })
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  expect(f.get('clock-warning').textContent).toContain('a second time')
  expect(f.get('clock-warning').textContent).not.toContain('will be removed')
})


test('Upload stays disabled until the clock check warns about earlier imports', async () => {
  const response = deferred<StoredClocks>()
  const started = deferred<void>()
  const f = fixture(() => { started.resolve(); return response.promise })
  const pending = f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  await started.promise
  expect(f.get('result').hidden).toBe(false)
  expect(f.get('clock-check-status').hidden).toBe(false)
  expect(f.get('upload-btn').disabled).toBe(true)
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([])

  response.resolve({ clocks: ['+01:00'], unrecorded: false })
  await pending
  expect(f.get('clock-check-status').hidden).toBe(true)
  expect(f.get('clock-warning').textContent).toContain('this one uses -05:00')
  expect(f.get('upload-btn').disabled).toBe(false)
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([[{ name: 'card A' }]])
})

test.each([false, true])('only the current preview can enable Upload (older check completes first: %s)', async (olderFirst) => {
  const a = deferred<StoredClocks>()
  const b = deferred<StoredClocks>()
  const started = deferred<void>()
  let calls = 0
  const f = fixture(() => {
    if (++calls === 1) { started.resolve(); return a.promise }
    return b.promise
  })
  const first = f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '-05:00'))
  await started.promise
  const second = f.changeClock('+01:00')
  expect(calls).toBe(2)
  if (olderFirst) {
    a.resolve({ clocks: ['-05:00'], unrecorded: false })
    await first
    expect(f.get('clock-check-status').hidden).toBe(false)
    expect(f.get('clock-warning').hidden).toBe(true)
    expect(f.get('upload-btn').disabled).toBe(true)
    await f.get('upload-btn').onclick!()
    expect(f.uploaded).toEqual([])
  }
  b.resolve({ clocks: ['-05:00'], unrecorded: false })
  await second
  if (!olderFirst) {
    a.resolve({ clocks: ['-05:00'], unrecorded: false })
    await first
  }
  expect(f.get('clock-check-status').hidden).toBe(true)
  expect(f.get('clock-warning').hidden).toBe(false)
  expect(f.get('clock-warning').textContent).toContain('this one uses +01:00')
  expect(f.get('upload-btn').disabled).toBe(false)
})

test('editing the clock without committing it prevents uploading the old preview', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'))
  f.typeClock('+01:00')
  expect(f.get('upload-btn').disabled).toBe(true)
  await f.get('upload-btn').onclick!()
  expect(f.uploaded).toEqual([])
  f.typeClock('America/Toronto')
  expect(f.get('upload-btn').disabled).toBe(false)
})

test.each([
  ['-05:00', '-05:00', 'from the card'],
  ['', 'America/Toronto', 'does not record'],
])('clearing a clock after picking the card restores the default (%j)', async (settings, expected, note) => {
  const f = fixture({ clocks: ['+01:00'], unrecorded: false })
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', settings))
  await f.changeClock('+01:00')
  await f.changeClock('')
  expect(f.get('zone').value).toBe(expected)
  expect(f.get('zone-note').textContent).toContain(note)
  expect(f.get('panel-error').hidden).toBe(true)
  expect(f.get('result').hidden).toBe(false)
  expect(f.get('clock-warning').textContent).toContain(`this one uses ${expected}`)
  expect(f.get('upload-btn').disabled).toBe(false)
})

test('clearing an override on an unreadable card requires a clock again', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', 'bad'))
  await f.changeClock('-05:00')
  expect(f.get('upload-btn').disabled).toBe(false)
  await f.changeClock('')
  expect(f.get('zone').value).toBe('')
  expect(f.get('result').hidden).toBe(true)
  expect(f.get('panel-error').textContent).toContain('Type the machine\'s clock')
  expect(f.get('upload-btn').disabled).toBe(true)
})

test('the note follows the field as a clock is typed, before it is committed', () => {
  const f = fixture()
  f.typeClock('-05:00')
  expect(f.get('zone-note').textContent).toContain('Using the clock you typed (-05:00)')
})

test('an earlier import on -00:00 is the same clock as +00:00 and brings no warning', async () => {
  const f = fixture({ clocks: ['-00:00'], unrecorded: false })
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '+00:00'))
  expect(f.get('clock-warning').hidden).toBe(true)
  expect(f.get('upload-btn').disabled).toBe(false)
})

test('a folder without STR.edf takes the last card\'s clock away with it', async () => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', '+09:00'))
  await f.pick(file('B/notes.txt', 'not a card'))
  expect(f.get('zone').value).toBe('America/Toronto')
  expect(f.get('zone-note').textContent).not.toContain('+09:00')
})

test.each([
  ['+09:00', 'the card\'s clock, UTC+09:00'],
  ['', 'this computer\'s time zone (America/Toronto)'],
])('an emptied field, before it is left, says what leaving it empty will use (card clock %j)', async (settings, use) => {
  const f = fixture()
  await f.pick(file('A/STR.edf', 'card A'), file('A/SETTINGS/CurrentSettings.json', settings))
  f.typeClock('-05:00')
  f.typeClock('')
  expect(f.get('zone-note').textContent).toBe(`Leave the field empty to use ${use}.`)
})

// The setup secret in this tab's sessionStorage, shared with the setup page. The Element stand-in's
// value is 'UTC', so a typed secret reads as 'UTC'.
const flush = () => new Promise((r) => setTimeout(r, 0))

test('an unlock keeps the secret for this tab', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage })
  await f.get('unlock-btn').onclick!()
  expect(f.get('panel').hidden).toBe(false)
  expect([...storage.items]).toEqual([['h4a-setup-secret', 'UTC']])
})

test('a secret kept by the setup page unlocks this page without typing', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'kept']]))
  const f = fixture(undefined, { storage })
  await flush()
  expect(f.secretsSent).toEqual(['kept'])
  expect(f.get('panel').hidden).toBe(false)
})

test('a kept secret the site refuses is dropped and the page asks for one', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'old']]))
  const f = fixture(undefined, { storage, refuse: true })
  await flush()
  expect(f.get('panel').hidden).toBe(true)
  expect(f.get('unlock-error').textContent).toBe('Wrong setup secret')
  expect(storage.items.size).toBe(0)
})

test('Lock forgets the secret and reloads the page', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage })
  await f.get('unlock-btn').onclick!()
  await f.get('lock-btn').onclick!()
  expect(storage.items.size).toBe(0)
  expect(f.reloads()).toBe(1)
})

test('a kept secret is never put in the secret field, so a refused one is not typed over', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'old']]))
  const f = fixture(undefined, { storage, refuse: true })
  await flush()
  expect(f.get('secret').value).toBe('UTC')
})

test('a network error keeps the secret for the next try; only a refusal drops it', async () => {
  const storage = tabStorage(new Map([['h4a-setup-secret', 'kept']]))
  const f = fixture(undefined, { storage, offline: true })
  await flush()
  expect(f.get('panel').hidden).toBe(true)
  expect([...storage.items]).toEqual([['h4a-setup-secret', 'kept']])
})

test('Lock asks first during an upload, and does nothing if the answer is no', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage, confirmLock: false, holdUpload: true })
  await f.get('unlock-btn').onclick!()
  await f.pick(file('card/STR.edf', '2026-10-01'))
  const upload = f.get('upload-btn').onclick!()
  await flush()
  await f.get('lock-btn').onclick!()
  expect(f.confirms.length).toBe(1)
  expect(f.reloads()).toBe(0)
  expect(storage.items.size).toBe(1)
  f.finishUpload()
  await upload
})

test('Lock with no upload running locks without asking', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage, confirmLock: false })
  await f.get('unlock-btn').onclick!()
  await f.get('lock-btn').onclick!()
  expect(f.confirms).toEqual([])
  expect(f.reloads()).toBe(1)
})

test('a page brought back by Back after Lock on another page locks itself', async () => {
  const storage = tabStorage()
  const f = fixture(undefined, { storage })
  await f.get('unlock-btn').onclick!()
  storage.items.clear() // Lock on the setup page
  f.showPage(true)
  expect(f.reloads()).toBe(1)
})

test('where storage is refused, Back discards the cached secret', async () => {
  const deny = () => { throw new DOMException('denied', 'SecurityError') }
  const refused = { items: new Map<string, string>(), getItem: deny, setItem: deny, removeItem: deny }
  const f = fixture(undefined, { storage: refused })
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
