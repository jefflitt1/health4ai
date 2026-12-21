import type { Config } from '@netlify/functions'
import { handleDashboard } from '../../src/dashboard.ts'
import { guarded, sharedPool } from '../../src/db.ts'

export default (req: Request) =>
  guarded('dashboard', () => handleDashboard(req, sharedPool, Netlify.env.get('HEALTH4AI_TZ') || 'UTC'))

export const config: Config = {
  path: '/api/dashboard',
  // A read key is long and random, so this limit is not what stops guessing. It keeps one open
  // page from flooding the database: each request runs at least one query per chart, and every
  // change of period sends one.
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
