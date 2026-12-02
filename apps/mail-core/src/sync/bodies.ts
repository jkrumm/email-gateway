/**
 * Bodies, after headers: the full source of each message is fetched once (BODY.PEEK[]), parsed, and its text and HTML
 * stored, so search covers the body and a read needs no provider round trip. Newest first; a message the server no
 * longer has is tried again on a later pass, at most five times.
 */
import PostalMime, { type Email } from 'postal-mime'
import type { Sql } from '../db/client.ts'
import type { ImapSession } from './imap.ts'

/** A source larger than this is not fetched: its headers stay searchable, its body is marked too large. */
export const MAX_SOURCE_BYTES = 25 * 1024 * 1024
const MAX_ATTEMPTS = 5
const PICK = 40

export type BodyOptions = {
  /** Stop starting new batches after this instant (epoch ms). */
  readonly deadline: number
  /** Only messages dated at or after this, or every message when undefined. */
  readonly since: Date | undefined
  readonly now: () => number
  /** True once the process drains: no new batch starts. */
  readonly stopping: () => boolean
}

type Pending = { id: number; size: number | null; mailbox: string; uid: number }

const clean = (value: string | null | undefined) => (value ? value.replaceAll('\u0000', '') : null)

export function bodyOf(email: Email): { text: string | null; html: string | null } {
  const html = clean(email.html)
  const text = clean(email.text) ?? (html ? htmlToText(html) : null)
  return { text, html }
}

export async function parseBody(
  source: Uint8Array,
): Promise<{ text: string | null; html: string | null }> {
  return bodyOf(await PostalMime.parse(source))
}

function htmlToText(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim()
}

async function pending(sql: Sql, accountId: string, since: Date | undefined): Promise<Pending[]> {
  const rows = await sql<Pending[]>`
    SELECT m.id, m.size, l.mailbox, l.uid
    FROM messages m
    JOIN LATERAL (
      SELECT mailbox, uid FROM locations WHERE message_id = m.id ORDER BY (mailbox = 'INBOX') DESC, mailbox LIMIT 1
    ) l ON true
    WHERE m.account_id = ${accountId} AND m.body_fetched_at IS NULL AND m.gone_at IS NULL
      AND m.body_attempts < ${MAX_ATTEMPTS}
      AND (${since ?? null}::timestamptz IS NULL OR m.date >= ${since ?? null})
    ORDER BY m.date DESC NULLS LAST, m.id DESC
    LIMIT ${PICK}
  `
  return rows
}

/** Fetches bodies until none is pending or the deadline passed; returns how many were stored. */
export async function fetchBodies(
  sql: Sql,
  session: ImapSession,
  accountId: string,
  options: BodyOptions,
): Promise<number> {
  let stored = 0
  while (options.now() < options.deadline && !options.stopping()) {
    const batch = await pending(sql, accountId, options.since)
    if (batch.length === 0) break
    const tooLarge = batch.filter((row) => (row.size ?? 0) > MAX_SOURCE_BYTES).map((row) => row.id)
    if (tooLarge.length > 0) {
      await sql`
        UPDATE messages SET body_fetched_at = now(), body_error = 'too_large'
        WHERE id = ANY(${sql.array(tooLarge)}::int[])
      `
    }
    const byMailbox = Map.groupBy(
      batch.filter((row) => (row.size ?? 0) <= MAX_SOURCE_BYTES),
      (row) => row.mailbox,
    )
    for (const [mailbox, rows] of byMailbox) {
      await session.open(mailbox)
      const sources = await session.sources(rows.map((row) => row.uid))
      for (const row of rows) {
        const source = sources.get(row.uid)
        if (!source) {
          await sql`UPDATE messages SET body_attempts = body_attempts + 1, body_error = 'missing' WHERE id = ${row.id}`
          continue
        }
        try {
          const body = await parseBody(source)
          await sql`
            UPDATE messages SET body_text = ${body.text}, body_html = ${body.html}, body_fetched_at = now(),
              body_error = NULL, updated_at = now()
            WHERE id = ${row.id}
          `
          stored += 1
        } catch {
          await sql`UPDATE messages SET body_attempts = body_attempts + 1, body_error = 'unparsable' WHERE id = ${row.id}`
        }
      }
    }
  }
  return stored
}

export async function bodiesPending(sql: Sql, accountId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*) AS count FROM messages
    WHERE account_id = ${accountId} AND body_fetched_at IS NULL AND gone_at IS NULL AND body_attempts < ${MAX_ATTEMPTS}
  `
  return row?.count ?? 0
}
