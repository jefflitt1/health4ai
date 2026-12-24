// A throwaway real Postgres 18 cluster with this Deployment's migrations applied, for the opt-in
// parity suite. Real Postgres rather than the PGlite dev database: psycopg2 cannot talk to
// PGlite's server.
// Needs `mise exec postgres@18`.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'

const PG = ['exec', 'postgres@18', '--']

export interface ThrowawayPostgres {
  pool: pg.Pool
  /** libpq form, for psycopg2. */
  connectionString: string
  stop(): Promise<void>
}

export async function startThrowawayPostgres(): Promise<ThrowawayPostgres> {
  const dir = mkdtempSync(join(tmpdir(), 'h4a-pg-'))
  const port = 50000 + Math.floor(Math.random() * 10000)
  execFileSync('mise', [...PG, 'initdb', '-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore' })
  // UTC, like Netlify Database, so timestamps print with +00 offsets as in production.
  execFileSync('mise', [...PG, 'pg_ctl', '-D', join(dir, 'data'), '-l', join(dir, 'log'), '-w', 'start',
    '-o', `-p ${port} -k ${dir} -c listen_addresses= -c TimeZone=UTC`], { stdio: 'ignore' })
  const pool = new pg.Pool({ host: dir, port, user: 'postgres', database: 'postgres', max: 4 })
  const stop = async () => {
    await pool.end()
    execFileSync('mise', [...PG, 'pg_ctl', '-D', join(dir, 'data'), '-w', 'stop'], { stdio: 'ignore' })
    rmSync(dir, { recursive: true, force: true })
  }
  try {
    const migrations = './netlify/database/migrations'
    for (const f of readdirSync(migrations).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(readFileSync(join(migrations, f), 'utf8'))
    }
  } catch (err) {
    // The caller never gets `stop`, so don't leave the server running.
    await stop()
    throw err
  }
  return {
    pool,
    connectionString: `postgresql://postgres@/postgres?host=${encodeURIComponent(dir)}&port=${port}`,
    stop,
  }
}
