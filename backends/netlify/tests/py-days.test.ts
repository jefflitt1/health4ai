// Expected values were produced by CPython 3.13 (round, datetime/zoneinfo, repr), the behaviour
// the TypeScript port must reproduce, not by running the helpers under test.

import { describe, expect, test } from 'vitest'
import { pgTimestampMs, pgTimestampUs, pyIsoformatUtc, pyRepr, pyRound, pySum, pyTimestamp } from '../src/mcp/py.ts'
import { Days, addDays, daysBetween, isIsoDate } from '../src/mcp/days.ts'

describe('pyRound matches Python round()', () => {
  test.each([
    [2.5, 0, 2], [3.5, 0, 4], [0.125, 2, 0.12], [0.375, 2, 0.38], [1.005, 2, 1.0],
    [2.675, 2, 2.67], [182.0, 0, 182], [-2.5, 0, -2], [1234.56789, 4, 1234.5679],
    [58.333333333333336, 1, 58.3], [0.1 + 0.2, 1, 0.3], [1e-7, 4, 0], [123456789.125, 2, 123456789.12],
    [64.85, 1, 64.8], [64.95, 1, 65.0],
  ])('round(%s, %s) == %s', (x, n, want) => {
    expect(pyRound(x, n)).toBe(want)
  })
})

describe('pySum matches Python 3.13 sum()', () => {
  test.each([
    [[0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1], 1.0], [[1e100, 1.0, -1e100], 1.0], [[], 0],
    [[0.1, 0.2, 0.3], 0.6], [[-0.0], 0], [[1e308, 1e308, -1e308], Infinity],
    [Array(7).fill(2.675), 18.724999999999998], [Array(720).fill(7.25), 5220.0],
  ])('sum(%j) == %s', (xs, want) => {
    expect(pySum(xs)).toBe(want)
  })
})

describe('timestamps', () => {
  test('datetime.isoformat() of a UTC instant', () => {
    expect(pyIsoformatUtc(1792454400000)).toBe('2026-10-20T00:00:00+00:00')
    expect(pyIsoformatUtc(1792454400123)).toBe('2026-10-20T00:00:00.123000+00:00')
    expect(pyIsoformatUtc(1792454400001)).toBe('2026-10-20T00:00:00.001000+00:00')
  })

  test('str(datetime) form from Postgres text', () => {
    expect(pyTimestamp('2026-10-19 23:00:00+00')).toBe('2026-10-19 23:00:00+00:00')
    expect(pyTimestamp('2026-10-19 23:00:00.1234+00')).toBe('2026-10-19 23:00:00.123400+00:00')
    expect(pyTimestamp('2026-10-19 23:00:00-04')).toBe('2026-10-19 23:00:00-04:00')
    expect(pyTimestamp('2026-10-19 23:00:00+05:30')).toBe('2026-10-19 23:00:00+05:30')
  })

  test('parses to the same instant', () => {
    expect(pgTimestampMs('2026-10-19 23:00:00.1234+00')).toBe(Date.parse('2026-10-19T23:00:00.123Z'))
    expect(pgTimestampMs('2026-10-19 19:00:00-04')).toBe(Date.parse('2026-10-19T23:00:00Z'))
    expect(pgTimestampUs('2026-10-19 23:00:00.000001+00') - pgTimestampUs('2026-10-19 23:00:00+00')).toBe(1)
  })

  test('repr of a unit string', () => {
    expect(pyRepr('count')).toBe("'count'")
    expect(pyRepr("it's")).toBe('"it\'s"')
  })
})

describe('Days in America/Toronto', () => {
  const days = new Days('America/Toronto')

  test.each([
    ['2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
    ['2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'],
    ['2026-10-19', '2026-10-19T04:00:00.000Z', '2026-10-20T04:00:00.000Z'],
  ])('local day bounds of %s, across DST changes', (date, start, end) => {
    expect(days.localDayBoundsUtc(date, date)).toEqual([start, end])
  })

  test.each([
    ['2026-10-20T03:30:00Z', '2026-10-19', '2026-10-19'],
    ['2026-10-20T09:30:00Z', '2026-10-20', '2026-10-19'],
    ['2026-10-20T10:59:00Z', '2026-10-20', '2026-10-19'],
    ['2026-10-20T15:59:00Z', '2026-10-20', '2026-10-19'],
    ['2026-10-20T16:00:00Z', '2026-10-20', '2026-10-20'],
  ])('%s is local date %s and sleep night %s', (iso, local, night) => {
    expect(days.localDate(Date.parse(iso))).toBe(local)
    expect(days.sleepNightKey(Date.parse(iso))).toBe(night)
  })

  test.each(['Mars/Olympus', 'America/NewYork', '+05:30'])('%s is refused, naming HEALTH4AI_TZ', (tz) => {
    expect(() => new Days(tz)).toThrow(/HEALTH4AI_TZ/)
  })

  test.each(['EST5EDT', 'Etc/GMT+5', 'UTC'])('%s is accepted, as ZoneInfo accepts it', (tz) => {
    expect(() => new Days(tz)).not.toThrow()
  })
})

describe('midnight on a DST change, as Python resolves it', () => {
  test.each([
    ['America/Santiago', '2026-09-06', '2026-09-06T04:00:00.000Z', '2026-09-07T03:00:00.000Z'],
    ['America/Santiago', '2026-04-05', '2026-04-05T04:00:00.000Z', '2026-04-06T04:00:00.000Z'],
    ['America/Havana', '2026-03-08', '2026-03-08T05:00:00.000Z', '2026-03-09T04:00:00.000Z'],
    ['America/Havana', '2026-11-01', '2026-11-01T04:00:00.000Z', '2026-11-02T05:00:00.000Z'],
    ['America/Toronto', '2026-03-09', '2026-03-09T04:00:00.000Z', '2026-03-10T04:00:00.000Z'],
  ])('%s %s', (tz, date, start, end) => {
    expect(new Days(tz).localDayBoundsUtc(date, date)).toEqual([start, end])
  })
})

test('date arithmetic', () => {
  expect(addDays('2026-02-28', 1)).toBe('2026-03-01')
  expect(addDays('2026-10-19', -30)).toBe('2026-09-19')
  expect(daysBetween('2026-09-19', '2026-10-19')).toBe(30)
  expect(isIsoDate('2026-02-30')).toBe(false)
  expect(isIsoDate('2026-10-19')).toBe(true)
  expect(isIsoDate('19/10/2026')).toBe(false)
})
