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

/** The messages a mailbox decision is about: not in the account's Trash, and in a real folder (not only a label). */
export function liveSql(sql: Sql) {
  return sql`(m.gone_at IS NULL AND EXISTS (
    SELECT 1 FROM locations lo JOIN mailboxes bx ON bx.account_id = lo.account_id AND bx.path = lo.mailbox
    WHERE lo.message_id = m.id AND bx.special_use IS DISTINCT FROM ${'\\Trash'} AND lo.mailbox NOT LIKE 'Labels/%'
  ))`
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
