/** Where a mirrored message sits on its provider, read from the mirror, for the writes that act on one message. */
import type { Sql } from '../db/client.ts'
import { hexId } from '../sync/gmail/message.ts'
import type { MessageTarget } from './provider.ts'

export type Target = {
  readonly accountId: string
  readonly provider: 'proton' | 'gmail'
  readonly target: MessageTarget
}

/** 'not_found': no live message with this id. 'no_location': the provider place cannot be named (only in Trash, or never synced). */
export async function resolveTarget(
  sql: Sql,
  id: number,
): Promise<Target | 'not_found' | 'no_location'> {
  const [message] = await sql<
    {
      account_id: string
      provider: 'proton' | 'gmail'
      identity: string
      message_id: string | null
    }[]
  >`
    SELECT m.account_id, a.provider, m.identity, m.message_id
    FROM messages m JOIN accounts a ON a.id = m.account_id
    WHERE m.id = ${id} AND m.gone_at IS NULL
  `
  if (!message) return 'not_found'
  if (message.provider === 'gmail') {
    if (!/^gm:\d+$/.test(message.identity)) return 'no_location'
    return {
      accountId: message.account_id,
      provider: 'gmail',
      target: { kind: 'gmail', providerId: hexId(message.identity.slice(3)) },
    }
  }
  const places = await sql<
    { mailbox: string; uid: number; uid_validity: number | null; special_use: string | null }[]
  >`
    SELECT l.mailbox, l.uid, b.uid_validity, b.special_use
    FROM locations l JOIN mailboxes b ON b.account_id = l.account_id AND b.path = l.mailbox
    WHERE l.message_id = ${id}
    ORDER BY (l.mailbox = 'INBOX') DESC, l.mailbox, l.uid
  `
  const primary = places.find(
    (place) => !place.mailbox.startsWith('Labels/') && place.special_use !== '\\Trash',
  )
  if (!primary) return 'no_location'
  const labelUids: Record<string, number[]> = {}
  for (const place of places) {
    if (place.mailbox.startsWith('Labels/')) (labelUids[place.mailbox] ??= []).push(place.uid)
  }
  return {
    accountId: message.account_id,
    provider: 'proton',
    target: {
      kind: 'imap',
      messageId: message.message_id === null ? null : `<${message.message_id}>`,
      mailbox: primary.mailbox,
      uid: primary.uid,
      uidValidity: primary.uid_validity,
      labelUids,
    },
  }
}
