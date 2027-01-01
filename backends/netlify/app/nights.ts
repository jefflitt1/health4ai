// The dashboard's sleep section and the Night view (#night/<date>): what loads when, and what a newer
// choice or a Lock throws away. Drawing is sleep.ts's and night.ts's. main.ts owns the read key and
// the period, and calls this; the sleep section loads after the charts, so neither waits for the other.

import type { NightResponse, NightsResponse } from '../src/nights.ts'
import { addDays, type Period, periodQuery, todayIn } from './format.ts'
import { nightSubtitle, renderNight, renderNightHead } from './night.ts'
import { missingNight, nightNav } from './nights-format.ts'
import { renderLatestNight, renderSleep, retitleLatestNight } from './sleep.ts'

const $ = (id: string) => document.getElementById(id)!

/** Reads the site's API with the read key. An error with a `status` is the server's answer; main.ts's Unauthorized locks the page. */
type Get = (path: string, what: string) => Promise<unknown>
const statusOf = (err: unknown) => (err as { status?: number }).status

let latestSleep = 0
let freeSleep = () => {}
/** The period the sleep section shows: coming back from a Night or a trend reuses it. */
let loadedFor = ''

/** Empties and hides the sleep section, and drops a load still on its way. */
export function clearSleep() {
  latestSleep++
  loadedFor = ''
  freeSleep()
  freeSleep = () => {}
  for (const id of ['latest-night', 'sleep-summary', 'sleep-nights']) $(id).replaceChildren()
  $('sleep').hidden = true
}

/** Shows the sleep section for `period`. Rejects only when the read key was refused. */
export async function loadSleep(get: Get, period: Period) {
  const asked = periodQuery(period)
  if (loadedFor === asked) {
    retitleLatestNight($('latest-night'))
    return
  }
  clearSleep()
  const request = latestSleep
  $('latest-night').hidden = $('per-night').hidden = true
  $('sleep-title').textContent = 'Sleep'
  $('sleep-status').textContent = 'Loading…'
  $('sleep-status').hidden = false
  $('sleep').hidden = false
  let data: NightsResponse
  try {
    data = await get(`/api/nights?${asked}`, 'your Nights') as NightsResponse
  } catch (err) {
    if (request !== latestSleep) return
    if (statusOf(err) === 401) throw err
    // The charts are still good: say what failed here, in its own place.
    $('sleep-status').textContent = (err as Error).message
    return
  }
  if (request !== latestSleep) return
  loadedFor = asked
  $('sleep-status').hidden = true
  $('sleep-title').textContent = data.latest_cpap_night ? 'Sleep & CPAP' : 'Sleep'
  // The Latest Night belongs to a period that runs to last night, not to a range further back.
  $('latest-night').hidden = !data.nights.length || data.to < addDays(todayIn(data.time_zone), -1)
  $('per-night').hidden = !data.nights.length
  renderLatestNight($('latest-night'), data)
  freeSleep = renderSleep($('sleep-summary'), $('sleep-nights'), data)
}

let latestNight = 0
let freeNight = () => {}
let stepSide: string | undefined

/** Empties the Night view, and drops a Night still loading. */
export function closeNight() {
  latestNight++
  freeNight()
  freeNight = () => {}
  $('night-head').replaceChildren()
  $('night').replaceChildren()
}

/** Shows one Night. `zone` is the site's time zone. Rejects only when the read key was refused. */
export async function openNight(get: Get, date: string, zone: string) {
  const head = $('night-head')
  const status = $('night-status')
  // The stepper side just used, so focus can return to it once the Night loads. Focus waits on the
  // title meanwhile; a step taken from there before the last load finished keeps that load's side.
  const active = head.contains(document.activeElement) ? document.activeElement as HTMLElement : null
  const side = active?.dataset.step ?? (active?.tagName === 'H2' ? stepSide : undefined)
  stepSide = side
  closeNight()
  const request = latestNight
  // The header stays while the Night loads, with both sides waiting.
  renderNightHead(head, date, { loading: true })
  if (side) head.querySelector<HTMLElement>('h2')?.focus()
  status.hidden = true
  let night: NightResponse
  try {
    night = await get(`/api/nights/${date}`, 'this Night') as NightResponse
  } catch (err) {
    if (request !== latestNight) return
    if (statusOf(err) === 401) throw err
    renderNightHead(head, date, { failed: true })
    status.textContent = statusOf(err) === 404 ? missingNight(date, todayIn(zone)) : (err as Error).message
    status.hidden = false
    return
  }
  if (request !== latestNight) return
  renderNightHead(head, date, { nav: nightNav(date, night.prev, night.next), subtitle: nightSubtitle(night) })
  if (side) (head.querySelector<HTMLElement>(`a[data-step="${side}"]`) ?? head.querySelector<HTMLElement>('h2'))?.focus()
  freeNight = renderNight($('night'), night)
}

// On the Night view, the left and right arrow keys step to the Nights either side. Not while typing,
// in a table that scrolls sideways, or with a modifier held (Alt or Cmd with an arrow is the
// browser's Back and Forward).
addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
  if (e.defaultPrevented || e.isComposing || $('home').hidden || $('night-view').hidden) return
  if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return
  if ((e.target as HTMLElement).closest?.('input, select, textarea, [contenteditable], .table-wrap')) return
  const link = $('night-head').querySelector<HTMLAnchorElement>(`a[data-step="${e.key === 'ArrowLeft' ? 'prev' : 'next'}"]`)
  if (!link) return
  e.preventDefault()
  link.click()
})
