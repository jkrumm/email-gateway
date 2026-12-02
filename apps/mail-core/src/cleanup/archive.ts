/**
 * The per-rule archive switch (off by default): mail from a sender or list whose rule has archive on leaves the inbox
 * after the pass that ingested it. Proton moves it to Archive, Gmail drops the Inbox label. Each message once: the audit
 * row is the mark.
 */
import type { Sql } from '../db/client.ts'
import { accountId, type AccountConfig } from '../env.ts'
import { refreshLabels } from '../sync/ingest.ts'
import type { MailWriter } from '../write/mail-writer.ts'
import { listKeySql, liveSql } from './keys.ts'

const SWEEP_LIMIT = 500

type Candidate = { message_id: number; mailbox: string; uid: number; uid_validity: number | null }

export async function archiveSweep(
  sql: Sql,
  writer: MailWriter,
  account: AccountConfig,
): Promise<number> {
  const id = accountId(account)
  const m = sql`m`
  const inbox =
    account.provider === 'gmail'
      ? sql`(${'\\Inbox'} = ANY(m.provider_labels) AND bx.special_use = ${'\\All'})`
      : sql`lo.mailbox = 'INBOX'`
  const candidates = await sql<Candidate[]>`
    SELECT DISTINCT ON (m.id) m.id AS message_id, lo.mailbox, lo.uid, bx.uid_validity
    FROM messages ${m}
    JOIN locations lo ON lo.message_id = m.id
    JOIN mailboxes bx ON bx.account_id = lo.account_id AND bx.path = lo.mailbox
    JOIN cleanup_rules r ON r.account_id = m.account_id AND r.archive AND r.action <> 'keep'
      AND ((r.kind = 'sender' AND r.key = m.from_addr) OR (r.kind = 'list' AND r.key = ${listKeySql(sql)}))
    WHERE m.account_id = ${id} AND ${liveSql(sql)} AND ${inbox}
      AND NOT EXISTS (SELECT 1 FROM audit a WHERE a.message_id = m.id AND a.action = 'archive')
    ORDER BY m.id
    LIMIT ${SWEEP_LIMIT}
  `
  if (candidates.length === 0) return 0
  let archived = 0
  for (const [mailbox, entries] of Map.groupBy(candidates, (entry) => entry.mailbox)) {
    const outcome = await writer.archive(account, {
      mailbox,
      uidValidity: entries[0]?.uid_validity ?? null,
      uids: entries.map((entry) => entry.uid),
    })
    const moved = entries
      .filter((entry) => outcome.moved.includes(entry.uid))
      .map((entry) => entry.message_id)
    if (moved.length === 0) continue
    if (account.provider === 'gmail') {
      await sql`
        UPDATE messages SET provider_labels = array_remove(provider_labels, ${'\\Inbox'})
        WHERE id = ANY(${sql.array(moved)}::int[])
      `
    } else {
      await sql`
        DELETE FROM locations WHERE account_id = ${id} AND mailbox = ${mailbox}
          AND uid = ANY(${sql.array(entries.filter((entry) => moved.includes(entry.message_id)).map((entry) => entry.uid))}::bigint[])
      `
    }
    await refreshLabels(sql, moved)
    await sql`
      INSERT INTO audit (actor, action, account_id, message_id, detail)
      SELECT 'rule', 'archive', ${id}, mid, '{}'::jsonb FROM unnest(${sql.array(moved)}::int[]) AS mid
    `
    archived += moved.length
  }
  return archived
}
