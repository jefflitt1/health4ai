import type { Config } from '@netlify/functions'
import { guarded, sharedPool } from '../../src/db.ts'
import { handleNights } from '../../src/nights.ts'

export default (req: Request) =>
  guarded('nights', () => handleNights(req, sharedPool, Netlify.env.get('HEALTH4AI_TZ') || 'UTC'))

export const config: Config = {
  path: ['/api/nights', '/api/nights/:date'],
  // As on /api/dashboard: this keeps one open page from flooding the database, not guessing.
  rateLimit: { windowLimit: 60, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
