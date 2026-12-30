// Test double for the Supabase client, swapped in for the esm.sh import by test_import_map.json.
// It records what index.ts would have sent to the database. Never deployed: index.ts does not
// import it.

export const USER_ID = '11111111-1111-4111-8111-111111111111'

export type Row = Record<string, unknown>
type DbError = { code: string } | null
type UpsertOptions = { onConflict: string; ignoreDuplicates?: boolean; count?: string }

/** What reached the database, in call order. */
export const calls = {
  upserts: [] as { table: string; rows: Row[]; onConflict: string }[],
  rpcs: [] as { name: string; args: { p_user_id: string; p_rows: Row[] } }[],
  reset() {
    this.upserts.length = 0
    this.rpcs.length = 0
  },
}

export function createClient(_url: string, _key: string, _options?: unknown) {
  return {
    auth: {
      getUser: () => Promise.resolve({ data: { user: { id: USER_ID } }, error: null }),
    },
    from: (table: string) => ({
      upsert: (rows: Row[], options: UpsertOptions): Promise<{ error: DbError; count: number | null }> => {
        calls.upserts.push({ table, rows, onConflict: options.onConflict })
        return Promise.resolve({ error: null, count: rows.length })
      },
    }),
    rpc: (name: string, args: { p_user_id: string; p_rows: Row[] }): Promise<{ data: Row[] | null; error: DbError }> => {
      calls.rpcs.push({ name, args })
      return Promise.resolve({
        data: [{ deleted_count: 0, written_count: args.p_rows.length }],
        error: null,
      })
    },
  }
}
