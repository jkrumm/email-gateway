import type { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'

// Threads for a provider without a thread id (Proton): messages that name a
// common id in Message-ID, In-Reply-To or References are one thread. Order does
// not matter — sync ingests newest first, so a reply usually lands before its
// parent — which is why every named id is stored and a message that connects
// two threads merges them.
export interface ThreadingHeaders {
  messageId?: string
  inReplyTo?: string
  references?: string[]
}

// Marks a derived key; anything else in messages.thread_key came from the
// provider (Gmail's X-GM-THRID) and is never rewritten.
const DERIVED_PREFIX = 'mid:'

function derivedKey(account: string, rootId: string): string {
  const hash = createHash('sha256').update(`${account}:${rootId}`).digest('hex')
  return `${DERIVED_PREFIX}${hash.slice(0, 32)}`
}

export function linkThread(db: Database, key: string, headers: ThreadingHeaders): void {
  const references = headers.references ?? []
  const ids = [
    ...new Set(
      [headers.messageId, headers.inReplyTo, ...references].filter((id): id is string =>
        Boolean(id),
      ),
    ),
  ]
  if (ids.length === 0) return

  db.transaction(() => {
    const row = db
      .query<{ account: string; thread_key: string | null; message_id: string | null }, [string]>(
        'SELECT account, thread_key, message_id FROM messages WHERE key = ?',
      )
      .get(key)
    if (!row) return
    // Headers never change, and sync re-sights the newest page on every tick.
    if (row.thread_key && row.message_id === (headers.messageId ?? null)) return
    if (headers.messageId) {
      db.run('UPDATE messages SET message_id = ? WHERE key = ?', [headers.messageId, key])
    }
    if (row.thread_key && !row.thread_key.startsWith(DERIVED_PREFIX)) return

    for (const ref of ids) {
      db.run('INSERT OR IGNORE INTO message_refs (account, ref, key) VALUES (?, ?, ?)', [
        row.account,
        ref,
        key,
      ])
    }

    const linked = db
      .query<{ thread_key: string }, string[]>(
        `SELECT m.thread_key AS thread_key
         FROM message_refs r
         JOIN messages m ON m.key = r.key
         WHERE r.account = ? AND r.ref IN (${ids.map(() => '?').join(', ')})
           AND m.thread_key LIKE '${DERIVED_PREFIX}%'
         GROUP BY m.thread_key
         ORDER BY MIN(m.date), m.thread_key`,
      )
      .all(row.account, ...ids)
      .map((entry) => entry.thread_key)

    const target =
      linked[0] ??
      derivedKey(row.account, references[0] ?? headers.inReplyTo ?? headers.messageId ?? ids[0]!)
    db.run('UPDATE messages SET thread_key = ? WHERE key = ?', [target, key])
    for (const other of linked.slice(1)) {
      db.run('UPDATE messages SET thread_key = ? WHERE thread_key = ?', [target, other])
    }
  })()
}
