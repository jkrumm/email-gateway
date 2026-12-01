import type { Database } from 'bun:sqlite'

// The Idempotency-Key store of the send routes (migration 10): one row per
// (route, key), holding the send_log ids the first request with that key
// created. Keys are per route, so one route's caller cannot block another's.
export function createIdempotencyRepo(db: Database) {
  function find(route: string, key: string): string[] | null {
    const row = db
      .query<{ send_ids: string }, [string, string]>(
        'SELECT send_ids FROM idempotency_keys WHERE route = ? AND key = ?',
      )
      .get(route, key)
    return row ? (JSON.parse(row.send_ids) as string[]) : null
  }

  // False when the key is already taken on this route; nothing is written then.
  function claim(route: string, key: string): boolean {
    return (
      db.run(
        `INSERT INTO idempotency_keys (route, key, send_ids, created_at)
         VALUES (?, ?, '[]', ?)
         ON CONFLICT(route, key) DO NOTHING`,
        [route, key, new Date().toISOString()],
      ).changes === 1
    )
  }

  function recordSendIds(route: string, key: string, sendIds: string[]): void {
    db.run('UPDATE idempotency_keys SET send_ids = ? WHERE route = ? AND key = ?', [
      JSON.stringify(sendIds),
      route,
      key,
    ])
  }

  function pruneOlderThan(iso: string): number {
    return db.run('DELETE FROM idempotency_keys WHERE created_at < ?', [iso]).changes
  }

  return { find, claim, recordSendIds, pruneOlderThan }
}

export type IdempotencyRepo = ReturnType<typeof createIdempotencyRepo>
