/**
 * The per-rule archive switch (off by default): mail from a sender or list whose rule has archive on leaves the inbox
 * after the pass that ingested it. Proton moves it to Archive, Gmail drops the Inbox label (over IMAP, or through the API for a
 * message that has no folder location). Each message once: the audit row is the mark.
 */
import type { Sql } from '../db/client.ts'
import { accountId, type AccountConfig } from '../env.ts'
import { refreshLabels } from '../sync/ingest.ts'
import type { MailWriter } from '../write/mail-writer.ts'
import { hexId } from '../sync/gmail/message.ts'
import { apiRowSql, listKeySql, liveSql } from './keys.ts'

const SWEEP_LIMIT = 500

type Candidate = { message_id: number; mailbox: string; uid: number; uid_validity: number | null }

export async function archiveSweep(
  sql: Sql,
  writer: MailWriter,
  account: AccountConfig,
): Promise<number> {
  return (await archiveLocated(sql, writer, account)) + (await archiveApiRows(sql, writer, account))
}

/** Gmail messages only the API knows: the INBOX label comes off by API id. */
async function archiveApiRows(
  sql: Sql,
  writer: MailWriter,
  account: AccountConfig,
): Promise<number> {
  if (account.provider !== 'gmail') return 0
  const id = accountId(account)
  const m = sql`m`
  const candidates = await sql<{ message_id: number; identity: string }[]>`
    SELECT m.id AS message_id, m.identity FROM messages ${m}
    JOIN cleanup_rules r ON r.account_id = m.account_id AND r.archive AND r.action <> 'keep'
      AND ((r.kind = 'sender' AND r.key = m.from_addr) OR (r.kind = 'list' AND r.key = ${listKeySql(sql)}))
    WHERE m.account_id = ${id} AND m.gone_at IS NULL AND ${apiRowSql(sql)} AND ${'INBOX'} = ANY(m.provider_labels)
      AND NOT EXISTS (SELECT 1 FROM audit a WHERE a.message_id = m.id AND a.action = 'archive')
    ORDER BY m.id
    LIMIT ${SWEEP_LIMIT}
  `
  if (candidates.length === 0) return 0
  const named = candidates.map((row) => ({
    message_id: row.message_id,
    id: hexId(row.identity.slice(3)),
  }))
  const outcome = await writer.archiveByApi(
    account,
    named.map((row) => row.id),
  )
  const moved = named.filter((row) => outcome.moved.includes(row.id)).map((row) => row.message_id)
  if (moved.length === 0) return 0
  await sql`
    UPDATE messages SET provider_labels = array_remove(provider_labels, ${'INBOX'}), updated_at = now()
    WHERE id = ANY(${sql.array(moved)}::int[])
  `
  await refreshLabels(sql, moved)
  await sql`
    INSERT INTO audit (actor, action, account_id, message_id, detail)
    SELECT 'rule', 'archive', ${id}, mid, '{}'::jsonb FROM unnest(${sql.array(moved)}::int[]) AS mid
  `
  return moved.length
}

async function archiveLocated(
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
