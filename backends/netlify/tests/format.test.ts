// The dashboard's display rules. Calendar facts come from `cal` (2026-10-23 is a Friday).

import { expect, test } from 'vitest'
import { addDays, dateLabel, extremes, periodFromQuery, periodLabel, periodQuery, rangeProblem, todayIn, trendFromHash } from '../app/format.ts'

test('date labels', () => {
  expect(dateLabel('2026-10-23')).toBe('Fri Oct 23')
})

test('the trend route, and a trend\'s lowest, highest and latest points', () => {
  expect(trendFromHash('#trend/resting_hr')).toBe('resting_hr')
  expect(trendFromHash('#trend/')).toBeNull()
  expect(trendFromHash('#trend/steps/2')).toBeNull()
  expect(extremes([])).toBeNull()
  // 72.4 is lowest twice: the earlier counts. The latest is the last by date.
  expect(extremes([['2026-10-01', 72.6], ['2026-10-05', 72.4], ['2026-10-09', 73.1], ['2026-10-12', 72.4], ['2026-10-20', 72.9]])).toEqual({
    lowest: ['2026-10-05', 72.4], highest: ['2026-10-09', 73.1], latest: ['2026-10-20', 72.9],
  })
})


test('the period shown', () => {
  expect(periodLabel({ days: 7 })).toBe('Last 7 days')
  expect(periodLabel({ from: '2022-02-01', to: '2022-02-28' })).toBe('Feb 1 – Feb 28, 2022')
  expect(periodLabel({ from: '2021-12-01', to: '2022-02-28' })).toBe('Dec 1, 2021 – Feb 28, 2022')
  expect(periodLabel({ from: '2022-02-14', to: '2022-02-14' })).toBe('Feb 14, 2022')

  // Remembered as the API's query, and read back the same.
  expect(periodQuery({ days: 90 })).toBe('days=90')
  expect(periodQuery({ from: '2022-02-01', to: '2022-02-28' })).toBe('from=2022-02-01&to=2022-02-28')
  const today = '2026-10-25'
  const restore = (query: string | null) => periodFromQuery(query, [7, 30, 90, 365], today)
  expect(restore('days=90')).toEqual({ days: 90 })
  expect(restore('from=2022-02-01&to=2022-02-28')).toEqual({ from: '2022-02-01', to: '2022-02-28' })
  // Nothing remembered, or something the API would refuse: 7 days.
  expect(restore(null)).toEqual({ days: 7 })
  expect(restore('days=14')).toEqual({ days: 7 })
  expect(restore('from=2022-02-01')).toEqual({ days: 7 })
  expect(restore('from=Feb&to=Mar')).toEqual({ days: 7 })
  expect(restore('from=2026-02-30&to=2026-03-02')).toEqual({ days: 7 })
  expect(restore('from=2026-10-20&to=2026-10-10')).toEqual({ days: 7 })
  expect(restore('from=2024-01-01&to=2026-10-25')).toEqual({ days: 7 })

  expect(rangeProblem('2022-02-01', '2022-02-28', today)).toBeNull()
  expect(rangeProblem('', '2022-02-28', today)).toBe('Choose both dates.')
  expect(rangeProblem('2022-03-01', '2022-02-28', today)).toBe('The first date must not be after the last.')
  expect(rangeProblem('2026-10-01', '2026-10-26', today)).toBe('The last date must not be after today.')
  // 2025-10-25 to 2026-10-25 is 366 dates (2026 is not a leap year); one more is too many.
  expect(rangeProblem('2025-10-25', today, today)).toBeNull()
  expect(rangeProblem('2025-10-24', today, today)).toBe('Choose at most 366 days.')
  // No start before the data does.
  expect(rangeProblem('2021-10-24', '2021-11-30', today, '2021-10-25')).toBe('There is no data before Oct 25, 2021.')
  expect(rangeProblem('2021-10-25', '2021-11-30', today, '2021-10-25')).toBeNull()
})


test('dates in the site\'s zone', () => {
  expect(addDays('2026-10-01', -1)).toBe('2026-09-30')
  expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
  // 02:00 UTC on Oct 24 is still Oct 23 in Toronto.
  expect(todayIn('America/Toronto', new Date('2026-10-24T02:00:00Z'))).toBe('2026-10-23')
  expect(todayIn('UTC', new Date('2026-10-24T02:00:00Z'))).toBe('2026-10-24')
})

