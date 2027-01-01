// The dashboard page (/dashboard/): unlocked with a read Device key, it shows the Person's daily
// trends from /api/dashboard over a chosen period, and one trend in full at #trend/<key>. Sleep by
// Night, and one Night in full at #night/<date>, are nights.ts's. The key
// stays in this tab's sessionStorage (key-store.ts) until the tab closes or Lock is pressed.

import { renderSeries, type Series } from './charts.ts'
import { addDays, type Period, periodFromQuery, periodLabel, periodQuery, rangeProblem, todayIn, trendFromHash } from './format.ts'
import { renderTrend } from './trend.ts'
import { viewHead } from './dom.ts'
import { clearSleep, closeNight, loadSleep, openNight } from './nights.ts'
import { nightFromHash } from './nights-format.ts'
import { forgetKey, saveKey, savedKey, tabStorage } from './key-store.ts'

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T
const RANGES = [7, 30, 90, 365]

let key = ''

function showError(err: unknown) {
  $('error').textContent = err instanceof Error ? err.message : String(err)
  $('error').hidden = false
}

/** Clears the error when the reader moves on; emptied too, so the same error again is announced again. */
function clearError() {
  $('error').hidden = true
  $('error').textContent = ''
}

class Unauthorized extends Error { readonly status = 401 }

/** JSON from the site's API, or an Error carrying the server's message and status. `what` names it when there is none. */
async function get(path: string, what: string): Promise<unknown> {
  const res = await fetch(path, { headers: { Authorization: `Bearer ${key}` } })
  const body = await res.json().catch(() => ({}))
  if (res.status === 401) throw new Unauthorized(body.error ?? 'This read key was not accepted.')
  if (!res.ok) {
    throw Object.assign(new Error(res.status === 429 ? 'Too many requests. Wait a minute and try again.'
      : body.error ?? `Could not load ${what} (${res.status})`), { status: res.status })
  }
  return body
}

const fetchDashboard = (p: Period) => get(`/api/dashboard?${periodQuery(p)}`, 'the charts') as
  Promise<{ series: Series[]; first_date: string | null; time_zone: string }>

// --- Unlock and lock -------------------------------------------------------

/** Opens the dashboard with `typed`, typed now or saved by an earlier page in this tab. */
async function unlock(typed: string) {
  key = typed
  $('unlock-btn').setAttribute('disabled', '')
  try {
    if (!await loadCharts()) return
    saveKey(tabStorage(), key)
    $<HTMLInputElement>('key').value = ''
    $('unlock-error').hidden = true
    $('unlock').hidden = true
    $('home').hidden = false
    $('lock').hidden = false
    // The page is open now, so an error belongs on it; a key refused here locks it again.
    await route().catch(failed)
  } catch (err) {
    key = ''
    // A refused key is dropped; after any other error a reload tries the saved key again.
    if (err instanceof Unauthorized) forgetKey(tabStorage())
    $('unlock-error').textContent = err instanceof Error ? err.message : String(err)
    $('unlock-error').hidden = false
  } finally {
    $('unlock-btn').removeAttribute('disabled')
  }
}

$('unlock-form').onsubmit = async (e) => {
  e.preventDefault()
  const typed = $<HTMLInputElement>('key').value.trim()
  if (typed) await unlock(typed)
}

function lock(message?: string) {
  key = ''
  if (!forgetKey(tabStorage())) {
    message = 'Could not confirm the saved key was cleared. Clear site data before leaving this device.'
  }
  clearError()
  $('trend').replaceChildren()
  $<HTMLInputElement>('key').value = ''
  // A load still on its way must not refill the page after it is locked.
  latestRequest++
  freeCharts()
  freeTrend()
  clearSleep()
  closeNight()
  lastSeries = null
  loadedFor = ''
  $('home').hidden = true
  $('lock').hidden = true
  $('unlock').hidden = false
  $('unlock-error').textContent = message ?? ''
  $('unlock-error').hidden = !message
  $('key').focus()
}
$('lock').onclick = () => lock()
addEventListener('pageshow', e => {
  if (e.persisted && key && savedKey(tabStorage()) !== key) lock()
})

// --- Period ----------------------------------------------------------------

/** The site's time zone, from the last dashboard loaded; the browser's until then. */
let siteZone = Intl.DateTimeFormat().resolvedOptions().timeZone
// A period chosen lasts while this tab stays open; storage may be unavailable (private windows).
let period: Period = (() => {
  try { return periodFromQuery(sessionStorage.getItem('h4a-period'), RANGES, todayIn(siteZone)) } catch { return { days: 7 } }
})()
/** The date the data starts, from the last dashboard loaded: a custom range starts no earlier. */
let firstDate: string | null = null

function choosePeriod(p: Period) {
  period = p
  try { sessionStorage.setItem('h4a-period', periodQuery(p)) } catch { /* not remembered, still shown */ }
  clearError()
  route().catch(failed)
}

function showPeriod() {
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-days]')) {
    b.setAttribute('aria-pressed', String('days' in period && Number(b.dataset.days) === period.days))
  }
  $('custom-button').setAttribute('aria-pressed', String(!('days' in period)))
}

/** Opens the From and To fields, filled with the dates shown now. */
function openRange() {
  const today = todayIn(siteZone)
  const [from, to] = 'days' in period ? [addDays(today, -period.days), today] : [period.from, period.to]
  $<HTMLInputElement>('range-from').value = 'days' in period && firstDate !== null && from < firstDate ? firstDate : from
  $<HTMLInputElement>('range-to').value = to
  limitRange()
  $('range-error').hidden = true
  $('custom-range').hidden = false
  $('custom-button').setAttribute('aria-expanded', 'true')
}

/** The From and To fields' limits: from the day the data starts to today. */
function limitRange() {
  for (const id of ['range-from', 'range-to']) {
    $<HTMLInputElement>(id).min = firstDate ?? ''
    $<HTMLInputElement>(id).max = todayIn(siteZone)
  }
}

function closeRange() {
  $('custom-range').hidden = true
  $('custom-button').setAttribute('aria-expanded', 'false')
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-days]')) {
  button.onclick = () => {
    closeRange()
    choosePeriod({ days: Number(button.dataset.days) })
  }
}
$('custom-button').onclick = () => {
  if ($('custom-range').hidden) openRange()
  else if ('days' in period) closeRange()
}
if (!('days' in period)) openRange()
$('custom-range').onsubmit = (e) => {
  e.preventDefault()
  const from = $<HTMLInputElement>('range-from').value, to = $<HTMLInputElement>('range-to').value
  const problem = rangeProblem(from, to, todayIn(siteZone), firstDate)
  $('range-error').textContent = problem ?? ''
  $('range-error').hidden = problem === null
  if (problem === null) choosePeriod({ from, to })
}

// --- Charts and routes -----------------------------------------------------

let chartFrees: (() => void)[] = []
let freeTrendChart = () => {}
/** The series last loaded for the chosen period; a trend's view reads them. */
let lastSeries: Series[] | null = null
/** The period the dashboard last loaded: coming back from a trend reuses it. */
let loadedFor = ''
let latestRequest = 0

function freeCharts() {
  for (const free of chartFrees) free()
  chartFrees = []
  $('charts').replaceChildren()
}

function freeTrend() {
  freeTrendChart()
  freeTrendChart = () => {}
}

/**
 * Loads the charts for the period shown, unless they are loaded already. False when a newer load or
 * a Lock replaced this one while it waited: its answer, or its error, is then thrown away.
 */
async function loadCharts(): Promise<boolean> {
  const asked = periodQuery(period)
  // Only the newest request may render: a slow 365-day answer must not replace a newer 30-day one.
  const request = ++latestRequest
  const status = $('charts-status')
  const cached = loadedFor === asked && lastSeries !== null
  // Never show the previous period under a new selection, even on a failed fetch.
  $('charts').hidden = !cached
  $('first-run').hidden = !cached || firstDate !== null
  if (cached) {
    status.hidden = true
    return true
  }
  clearSleep()
  status.textContent = 'Loading…'
  status.hidden = false
  let data: Awaited<ReturnType<typeof fetchDashboard>>
  try {
    data = await fetchDashboard(period)
  } catch (err) {
    if (request !== latestRequest) return false
    throw err
  }
  if (request !== latestRequest) return false
  freeCharts()
  status.hidden = true
  siteZone = data.time_zone
  firstDate = data.first_date
  lastSeries = data.series
  loadedFor = asked
  $('charts').hidden = false
  limitRange()
  // Nothing synced at all: one card says what to do, in place of a grid of empty charts.
  $('first-run').hidden = firstDate !== null
  if (firstDate !== null) for (const s of lastSeries) chartFrees.push(renderSeries($('charts'), s))
  return true
}

/** The dashboard, one trend (#trend/<key>) or one Night (#night/<date>), by the location hash. */
async function route() {
  showPeriod()
  const trend = trendFromHash(location.hash)
  const night = nightFromHash(location.hash)
  $('dashboard-view').hidden = trend !== null || night !== null
  $('trend-view').hidden = trend === null
  $('night-view').hidden = night === null
  // A Night is one date: the period has nothing to change there.
  $('controls').hidden = night !== null
  freeTrend()
  if (night !== null) {
    // Charts still loading belong to a view that is gone; coming back loads them again.
    latestRequest++
    return openNight(get, night, siteZone)
  }
  closeNight()
  if (trend !== null) {
    $('trend').replaceChildren(viewHead({ title: 'Trend', subtitle: '' }))
    $('trend-status').textContent = 'Loading…'
    $('trend-status').hidden = false
  }
  if (!await loadCharts()) return
  if (trend === null) {
    // Not waited for: the charts are ready, and the sleep section says when it is loading.
    if (firstDate !== null) loadSleep(get, period).catch(failed)
    return
  }
  freeTrend()
  const s = lastSeries?.find((x) => x.key === trend)
  $('trend-status').hidden = Boolean(s)
  if (!s) $('trend-status').textContent = 'There is no such chart.'
  else freeTrendChart = renderTrend($('trend'), s, periodLabel(period))
}

/** A failed load: a key revoked since the page opened locks it; anything else is shown. */
function failed(err: unknown) {
  if (err instanceof Unauthorized) lock(err.message)
  else {
    $('charts-status').hidden = true
    $('trend-status').hidden = true
    showError(err)
  }
}

addEventListener('hashchange', () => {
  if ($('home').hidden) return
  clearError()
  route().then(() => scrollTo(0, 0)).catch(failed)
})

// The title and each view's "Dashboard" link go back to the dashboard.
addEventListener('click', (e) => {
  if (!(e.target as HTMLElement).closest?.('a[data-home]')) return
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return
  e.preventDefault()
  if (location.hash) location.hash = ''
  else scrollTo(0, 0)
})

// A key saved by an earlier page in this tab opens the dashboard without asking again.
const saved = savedKey(tabStorage())
if (saved) void unlock(saved)
