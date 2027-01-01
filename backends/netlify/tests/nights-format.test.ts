// The sleep section's and the Night view's display rules. Expected values: the AASM adult AHI categories (normal under 5,
// mild 5 to under 15, moderate 15 to under 30, severe 30 and over), and calendar facts from `cal`
// (2026-10-01 is a Thursday, 2026-11-01 a Sunday, 2027-02-01 a Monday).

import { expect, test } from 'vitest'
import { ahiBand, CALENDAR_HEADINGS, clock, hm, latestNightTitle, localTicks, missingNight, momentAt, monthCalendars, nightFromHash, nightLabel, nightNav } from '../app/nights-format.ts'

test('AHI bands at their edges', () => {
  expect([0, 4.99, 5, 14.99, 15, 29.99, 30, 80].map(ahiBand))
    .toEqual(['normal', 'normal', 'mild', 'mild', 'moderate', 'moderate', 'severe', 'severe'])
  expect(ahiBand(null)).toBeNull()
})

test('durations', () => {
  expect(hm(428.6)).toBe('7 h 09 m')
  expect(hm(45)).toBe('45 m')
  expect(hm(60)).toBe('1 h 00 m')
  expect(hm(null)).toBe('—')
})

test('Night labels and the Night route', () => {
  expect(nightLabel('2026-10-23')).toBe('Friday, Oct 23')
  expect(nightFromHash('#night/2026-10-23')).toBe('2026-10-23')
  expect(nightFromHash('')).toBeNull()
  expect(nightFromHash('#night/yesterday')).toBeNull()
})

test('the Nights either side of a Night, and the dates they skip', () => {
  // The latest Night has no next; Wed Nov 4 to Fri Nov 6 skips Thu Nov 5.
  expect(nightNav('2026-11-06', '2026-11-04', null)).toEqual({
    prev: { date: '2026-11-04', label: 'Wed Nov 4', name: 'Previous Night, Wed Nov 4', skipped: 'Nothing recorded for Thu Nov 5.' },
    next: null,
  })
  expect(nightNav('2026-11-05', '2026-11-04', '2026-11-06')).toEqual({
    prev: { date: '2026-11-04', label: 'Wed Nov 4', name: 'Previous Night, Wed Nov 4', skipped: null },
    next: { date: '2026-11-06', label: 'Fri Nov 6', name: 'Next Night, Fri Nov 6', skipped: null },
  })
  // Across a month: three empty dates before, one after.
  const nov1 = nightNav('2026-11-01', '2026-10-28', '2026-11-03')
  expect(nov1.prev?.skipped).toBe('Nothing recorded from Thu Oct 29 to Sat Oct 31.')
  expect(nov1.next?.skipped).toBe('Nothing recorded for Mon Nov 2.')
  // Across a year.
  expect(nightNav('2027-01-01', '2026-12-30', null).prev?.skipped).toBe('Nothing recorded for Thu Dec 31.')
  expect(nightNav('2026-11-06', null, null)).toEqual({ prev: null, next: null })
})

test('the latest Night is last night only when it is dated yesterday', () => {
  expect(latestNightTitle('2026-11-06', '2026-11-07')).toBe('Last night')
  expect(latestNightTitle('2026-11-05', '2026-11-07')).toBe('Latest Night')
  expect(latestNightTitle('2026-12-31', '2027-01-01')).toBe('Last night')
})

test('what a Night with nothing to show says, by its date', () => {
  // 2026-11-05 is a Thursday.
  expect(missingNight('2026-11-05', '2026-11-07')).toBe('Nothing was recorded for the Night of Thursday, Nov 5.')
  expect(missingNight('2026-11-07', '2026-11-07')).toBe("Tonight's Night is not over yet. It appears here tomorrow.")
  expect(missingNight('2030-01-01', '2026-11-07')).toBe('That Night has not happened yet.')
})

test('the calendar is a grid per month, Sunday first, padded outside the month', () => {
  const [oct, nov] = monthCalendars('2026-10-20', '2026-11-02')
  expect(monthCalendars('2026-10-20', '2026-11-02')).toHaveLength(2)
  expect(oct.label).toBe('October 2026')
  expect(oct.weeks).toHaveLength(5)
  expect(oct.weeks[0]).toEqual([null, null, null, null, '2026-10-01', '2026-10-02', '2026-10-03'])
  expect(oct.weeks[4]).toEqual(['2026-10-25', '2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-10-31'])
  expect(nov.weeks).toHaveLength(5)
  expect(nov.weeks[0]).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-07'])
  expect(nov.weeks[4]).toEqual(['2026-11-29', '2026-11-30', null, null, null, null, null])
  const [feb] = monthCalendars('2027-02-10', '2027-02-10')
  expect(feb.weeks.map((w) => [w[0], w[6]])).toEqual([[null, '2027-02-06'], ['2027-02-07', '2027-02-13'],
    ['2027-02-14', '2027-02-20'], ['2027-02-21', '2027-02-27'], ['2027-02-28', null]])
  // Each heading names the weekday of the dates in its column (Nov 1 2026 is a Sunday).
  expect(CALENDAR_HEADINGS).toEqual(['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'])
  expect(nov.weeks[0].map((d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }).slice(0, 2)))
    .toEqual(CALENDAR_HEADINGS)
  // A year's period touches 13 months, across the new year.
  expect(monthCalendars('2025-10-24', '2026-10-23').map((m) => m.label)).toHaveLength(13)
  expect(monthCalendars('2025-12-24', '2026-01-02').map((m) => m.label)).toEqual(['December 2025', 'January 2026'])
})

test('clock times are in the site\'s zone', () => {
  expect(clock('2026-10-24T05:12:00Z', 'America/Toronto')).toBe('01:12')
  expect(clock('2026-10-24T05:12:00Z', 'UTC')).toBe('05:12')
})

test('timeline ticks fall on local clock times, half-hour zones too', () => {
  const H = 3_600_000
  // 22:44 in Toronto (EDT): hourly ticks at 23:00, 00:00, 01:00 local.
  expect(localTicks(Date.parse('2026-10-23T02:44:00Z'), Date.parse('2026-10-23T05:10:00Z'), H, 'America/Toronto')
    .map((t) => clock(new Date(t).toISOString(), 'America/Toronto'))).toEqual(['23:00', '00:00', '01:00'])
  // 23:40 in Kolkata (+05:30): the first hourly tick is local midnight, 18:30 UTC.
  expect(localTicks(Date.parse('2026-10-23T18:10:00Z'), Date.parse('2026-10-23T19:40:00Z'), H, 'Asia/Kolkata'))
    .toEqual([Date.parse('2026-10-23T18:30:00Z'), Date.parse('2026-10-23T19:30:00Z')])
})

test('the timeline readout: stage, mask, events near the cursor, the closest readings', () => {
  const at = (hms: string) => `2026-10-24T${hms}.000Z`
  const night = {
    watch: { segments: [
      { stage: 'core' as const, start: at('01:00:00'), end: at('01:30:00') },
      { stage: 'deep' as const, start: at('01:30:00'), end: at('02:00:00') },
    ] },
    cpap: { mask_on: at('00:50:00'), mask_off: at('07:00:00'), events: [
      { type: 'obstructive_apnea', category: 'obstructive' as const, start: at('01:20:00'), end: at('01:20:14'), duration_s: 14 },
      { type: 'hypopnea', category: 'hypopnea' as const, start: at('01:45:00'), end: at('01:45:00'), duration_s: 0 },
      { type: 'arousal', category: null, start: at('03:00:00'), end: at('03:00:05'), duration_s: 5 },
    ] },
    heart_rate: [{ t: at('01:10:00'), bpm: 70 }, { t: at('01:24:00'), bpm: 66 }, { t: at('01:50:00'), bpm: 64 }],
    spo2: [{ t: at('01:00:00'), pct: 96 }, { t: at('02:30:00'), pct: 93 }],
    leak: [{ t: at('01:20:00'), lpm: 12.5 }, { t: at('01:21:00'), lpm: 30 }],
  } as unknown as Parameters<typeof momentAt>[0]
  const S = 1000

  // Inside the apnea's 14 s; 01:24 is the closest heart rate (3 m 53 s); 01:00's SpO2 is over 15 minutes away.
  const a = momentAt(night, Date.parse(at('01:20:07')), 30 * S)
  expect(a).toMatchObject({ stage: 'core', heartRate: { bpm: 66 }, spo2: null, leak: { lpm: 12.5 } })
  // A minute owns its start, not its end; no reading for a minute is no leak.
  expect(momentAt(night, Date.parse(at('01:21:00')), 0).leak).toMatchObject({ lpm: 30 })
  expect(momentAt(night, Date.parse(at('01:22:00')), 0).leak).toBeNull()
  expect(a.events.map((e) => e.type)).toEqual(['obstructive_apnea'])

  // A 0 s hypopnea 20 s away is near within 30 s, not within 10 s.
  expect(momentAt(night, Date.parse(at('01:45:20')), 30 * S).events.map((e) => e.type)).toEqual(['hypopnea'])
  expect(momentAt(night, Date.parse(at('01:45:20')), 10 * S).events).toEqual([])
  expect(momentAt(night, Date.parse(at('01:45:20')), 10 * S)).toMatchObject({ stage: 'deep', heartRate: { bpm: 64 } })

  // A segment owns its start, not its end; no reading within 15 minutes is no reading.
  expect(momentAt(night, Date.parse(at('01:30:00')), 0).stage).toBe('deep')
  expect(momentAt(night, Date.parse(at('00:40:00')), 0)).toMatchObject({ stage: null, heartRate: null, spo2: null })

  // Without CPAP there are no events.
  expect(momentAt({ ...night, cpap: null }, Date.parse(at('01:20:07')), 30 * S).events).toEqual([])
})
