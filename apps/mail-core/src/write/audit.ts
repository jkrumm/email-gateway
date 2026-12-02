/**
 * One audit row per write: the key that asked, the action, the account and message it touched, and the provider's answer
 * as a class name ('ok', or the error's code). Never a subject, an address or a body: the table is not the mailbox.
 */
import type { Sql, Tx } from '../db/client.ts'

export type WriteAudit = {
  readonly actor: string
  readonly action:
    | 'draft.create'
    | 'draft.update'
    | 'draft.discard'
    | 'label.add'
    | 'label.remove'
    | 'flag.set'
    | 'event.create'
    | 'event.update'
    | 'event.delete'
  readonly accountId?: string | undefined
  readonly messageId?: number | undefined
  /** The provider's answer: 'ok' or an error code. */
  readonly result: string
  /** Ids and names only: a draft id, a label name, an event id. */
  readonly detail?: Readonly<Record<string, string | number | boolean>> | undefined
}

export async function recordWrite(sql: Sql | Tx, entry: WriteAudit): Promise<void> {
  await sql`
    INSERT INTO audit (actor, action, account_id, message_id, detail)
    VALUES (${entry.actor}, ${entry.action}, ${entry.accountId ?? null}, ${entry.messageId ?? null},
      ${sql.json({ ...entry.detail, result: entry.result })})
  `
}
