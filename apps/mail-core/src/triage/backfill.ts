/**
 * The backfill: every live message that has no classification row gets a pending one, and the loop works it down, the
 * rules first. The queue is the resume state: a restart, a model outage or a stop leaves the rest pending, and a
 * second run queues only what is still missing. Messages in Trash and messages that only carry a label are not live
 * (liveSql), so the history the cleanup removed is not read again.
 */
import { liveSql } from '../cleanup/keys.ts'
import type { Sql } from '../db/client.ts'

/** Rows queued per statement: a serving connection stops a statement at 30 s. */
const CHUNK = 2_000

export type BackfillResult = { readonly queued: number; readonly dryRun: boolean }

export async function backfill(sql: Sql, options: { dryRun: boolean }): Promise<BackfillResult> {
  if (options.dryRun) {
    const [row] = await sql<{ n: number }[]>`
      SELECT count(*) AS n FROM messages m
      WHERE ${liveSql(sql)} AND NOT EXISTS (SELECT 1 FROM classifications c WHERE c.message_id = m.id)
    `
    return { queued: row?.n ?? 0, dryRun: true }
  }
  let queued = 0
  for (;;) {
    const rows = await sql<{ message_id: number }[]>`
      INSERT INTO classifications (message_id)
      SELECT m.id FROM messages m
      WHERE ${liveSql(sql)} AND NOT EXISTS (SELECT 1 FROM classifications c WHERE c.message_id = m.id)
      ORDER BY m.date DESC NULLS LAST, m.id DESC
      LIMIT ${CHUNK}
      ON CONFLICT (message_id) DO NOTHING
      RETURNING message_id
    `
    queued += rows.length
    if (rows.length < CHUNK) return { queued, dryRun: false }
  }
}
