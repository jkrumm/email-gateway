/**
 * What a cleanup decision is keyed on: a sender's address, or a mailing list's List-Id. The TypeScript form (arrival)
 * and the SQL form (reports, batches) must give one answer; a test holds them together.
 */
import type { Sql } from '../db/client.ts'

export type Kind = 'sender' | 'list'
export type Action = 'trash' | 'unsubscribe' | 'trash_unsubscribe' | 'keep'
export type BatchAction = Exclude<Action, 'keep'>

/** A List-Id is `"Name" <id.example.com>`: the id between the brackets, lower-cased. */
export function listKey(raw: string | null | undefined): string | null {
  if (!raw) return null
  const inner = /<([^>]+)>/.exec(raw)?.[1] ?? raw
  const key = inner.trim().toLowerCase()
  return key === '' ? null : key
}

export function senderKey(address: string): string {
  return address.trim().toLowerCase()
}

/** The same key in SQL, over a `messages` row aliased `m`. */
export function listKeySql(sql: Sql) {
  return sql`nullif(lower(btrim(coalesce(substring(m.list_id from '<([^>]+)>'), m.list_id))), '')`
}

/**
 * A Gmail message only the API has seen: no location, never seen over IMAP (a move over IMAP also leaves a row without
 * a location, but that row was seen), and not labelled TRASH. Its place is its labels.
 */
export function apiRowSql(sql: Sql) {
  return sql`(m.identity LIKE 'gm:%' AND NOT m.imap_seen
    AND NOT EXISTS (SELECT 1 FROM locations lo WHERE lo.message_id = m.id)
    AND NOT coalesce(${'TRASH'} = ANY(m.provider_labels), false))`
}

/**
 * The messages a mailbox decision is about: not in the account's Trash, and in a real folder (not only a label), or an
 * API row that is not labelled TRASH.
 */
export function liveSql(sql: Sql) {
  return sql`(m.gone_at IS NULL AND (EXISTS (
    SELECT 1 FROM locations lo JOIN mailboxes bx ON bx.account_id = lo.account_id AND bx.path = lo.mailbox
    WHERE lo.message_id = m.id AND bx.special_use IS DISTINCT FROM ${'\\Trash'} AND lo.mailbox NOT LIKE 'Labels/%'
  ) OR ${apiRowSql(sql)}))`
}

type Fragment = ReturnType<typeof listKeySql>

/**
 * The mailbox an address names: one consumer Gmail mailbox answers to gmail.com and googlemail.com, with dots and a +tag
 * in the local part. The SQL form of what `sameGoogleAccount` compares (google/auth.ts); a test holds them together.
 */
export function mailboxSql(sql: Sql, address: Fragment) {
  return sql`(CASE WHEN lower(${address}) ~ '@(gmail|googlemail)[.]com$'
    THEN replace(regexp_replace(regexp_replace(lower(${address}), '@[^@]*$', ''), '[+].*', ''), '.', '') || '@gmail.com'
    ELSE lower(${address}) END)`
}

/** True when the address is any spelling of one of the owner's accounts: never a cleanup sender, always the owner's own. */
export function ownAddressSql(sql: Sql, address: Fragment) {
  return sql`${mailboxSql(sql, address)} IN (SELECT ${mailboxSql(sql, sql`own.address`)} FROM accounts own)`
}

/** What an action does to the sender's later mail. keep leaves it alone. */
export const includesTrash = (action: Action) =>
  action === 'trash' || action === 'trash_unsubscribe'
export const includesUnsubscribe = (action: Action) =>
  action === 'unsubscribe' || action === 'trash_unsubscribe'

/** An earlier decision and a new one together: trash and unsubscribe add up. */
export function mergeAction(previous: Action | undefined, next: BatchAction): BatchAction {
  if (previous === undefined || previous === 'keep') return next
  const trash = includesTrash(previous) || includesTrash(next)
  const unsubscribe = includesUnsubscribe(previous) || includesUnsubscribe(next)
  if (trash && unsubscribe) return 'trash_unsubscribe'
  return trash ? 'trash' : 'unsubscribe'
}
