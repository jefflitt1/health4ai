import type { Config } from '@netlify/functions'
import { guarded, sharedPool } from '../../src/db.ts'
import { handleMcp } from '../../src/mcp/handler.ts'

export default (req: Request) =>
  guarded('mcp', () => handleMcp(req, sharedPool, Netlify.env.get('HEALTH4AI_TZ') || 'UTC'))

export const config: Config = {
  path: '/mcp',
  // An agent can call tools in a tight loop; this caps it without getting in the way of a
  // conversation that asks for several tools at once.
  rateLimit: { windowLimit: 120, windowSize: 60, aggregateBy: ['ip', 'domain'] },
}
