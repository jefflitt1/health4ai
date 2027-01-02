// Who may read: the dashboard's and the Nights API's requests open with a read Device key. One place,
// so every route that shows a Person's data on the page refuses the same credentials.

import { json } from './http.ts'
import { Days } from './mcp/days.ts'
import type { ToolContext } from './mcp/tools.ts'
import { personForDeviceKey, type Queryable } from './store.ts'

/**
 * Whose data this GET may read, with the site's days (`tz` is HEALTH4AI_TZ), or the response that
 * refuses it. Only an active read Device key opens it: a write key, a revoked key and the setup
 * secret are all refused with 401, and a request with no key before `getDb` is called.
 */
export async function openForReading(req: Request, getDb: () => Queryable, tz: string): Promise<ToolContext | Response> {
  if (req.method !== 'GET') return json({ error: 'Method not allowed' }, 405)
  const auth = req.headers.get('Authorization')
  if (!auth?.startsWith('Bearer ')) return json({ error: 'Missing Authorization header' }, 401)
  const db = getDb()
  const userId = await personForDeviceKey(db, auth.slice(7), 'read')
  if (!userId) return json({ error: 'This is not an active read key for this site' }, 401)
  try {
    return { db, userId, days: new Days(tz) }
  } catch (err) {
    // A configuration mistake, not a secret: say which variable is wrong instead of a bare 500.
    return json({ error: (err as Error).message }, 500)
  }
}

/** A 200 with health data, which no browser or proxy may keep a copy of. */
export function privateJson(body: unknown): Response {
  const response = json(body)
  response.headers.set('Cache-Control', 'private, no-store')
  return response
}
