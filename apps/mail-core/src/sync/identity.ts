import { createHash } from 'node:crypto'
import type { HeaderRecord } from './imap.ts'

/**
 * A message's key inside its account. Gmail gives every message one id across all its labels (X-GM-MSGID). Proton
 * has none, so the RFC Message-ID is the key: the copies Bridge shows in a folder and in each Labels/* folder are one
 * message. Without a Message-ID, the date, size, sender and subject stand in, which are equal for the copies too.
 */
export function identityOf(record: Omit<HeaderRecord, 'uid'> & { readonly uid?: number }): string {
  if (record.gmailMessageId) return `gm:${record.gmailMessageId}`
  if (record.messageId) return `mid:${record.messageId}`
  const basis = [
    record.date?.toISOString() ?? '',
    record.size ?? '',
    record.fromAddr,
    record.subject,
  ].join('\n')
  return `hash:${createHash('sha256').update(basis).digest('hex')}`
}
