// HTTP handling for /mcp: authenticate a read-scoped Device key, then hand the request to a fresh
// stateless MCP server. Separate from the Netlify function so tests can drive it with a local
// database.

import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { json } from '../http.ts'
import { personForDeviceKey, type Queryable } from '../store.ts'
import { Days } from './days.ts'
import { buildServer } from './server.ts'

export async function handleMcp(req: Request, getDb: () => Queryable, tz: string): Promise<Response> {
  const res = await respond(req, getDb, tz)
  // Health data for one key holder: no browser or proxy may keep a copy, as on /api/dashboard.
  res.headers.set('Cache-Control', 'private, no-store')
  return res
}

async function respond(req: Request, getDb: () => Queryable, tz: string): Promise<Response> {
  const bearer = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1]
  if (!bearer) return unauthorized('Missing Authorization header')
  const db = getDb()
  const userId = await personForDeviceKey(db, bearer, 'read')
  if (!userId) return unauthorized('Unknown, revoked or non-read Device key')

  // Stateless JSON server: POST only. A GET would open an SSE stream a function cannot hold.
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 })

  let days: Days
  try {
    days = new Days(tz)
  } catch (err) {
    // A configuration mistake, not a secret: say which variable is wrong instead of a bare 500.
    console.error((err as Error).message)
    return json({ error: (err as Error).message }, 500)
  }
  const server = buildServer({ db, userId, days })
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  })
  await server.connect(transport)
  return transport.handleRequest(req)
}

function unauthorized(error: string): Response {
  const res = json({ error }, 401)
  res.headers.set('WWW-Authenticate', 'Bearer')
  return res
}
