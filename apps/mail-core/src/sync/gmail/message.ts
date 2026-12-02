/**
 * A Gmail API message turned into what the core stores: the same record the IMAP sync builds, so one ingest serves
 * both. Gmail's ids are hex; X-GM-MSGID and X-GM-THRID are the same numbers in decimal, which keeps one identity per
 * message whichever transport saw it first.
 */
import PostalMime, { type Address, type Email } from 'postal-mime'
import { messageIds } from '../../../../../src/providers/imap/message-ids.ts'
import { bodyOf } from '../bodies.ts'
import { tokenOf, type AttachmentMeta } from '../imap.ts'
import type { ApiBody, MessageRecord } from '../ingest.ts'
import type { RawMessage } from './api.ts'

/** Gmail's hex id as X-GM-MSGID / X-GM-THRID print it. */
export const decimalId = (hex: string): string => BigInt(`0x${hex}`).toString()
/** The reverse: the API id of an identity `gm:<decimal>`. */
export const hexId = (decimal: string): string => BigInt(decimal).toString(16)

/** Names a Gmail label id by what the owner sees: a user label by its name, a system label by its id. */
export function labelNames(
  ids: readonly string[],
  userLabels: ReadonlyMap<string, string>,
): string[] {
  return [...new Set(ids.map((id) => userLabels.get(id) ?? id))].toSorted()
}

/** IMAP flags from Gmail's labels: read unless UNREAD, \\Flagged for STARRED, \\Draft for DRAFT. */
export function flagsOf(ids: readonly string[]): string[] {
  const flags: string[] = []
  if (!ids.includes('UNREAD')) flags.push('\\Seen')
  if (ids.includes('STARRED')) flags.push('\\Flagged')
  if (ids.includes('DRAFT')) flags.push('\\Draft')
  return flags.toSorted()
}

/** Postgres text holds no NUL; a header that carries one would fail the whole insert. */
const clean = (value: string): string => value.replaceAll('\u0000', '')
const cleanOrUndefined = (value: string | undefined): string | undefined =>
  value === undefined ? undefined : clean(value)

const addresses = (list: readonly Address[] | undefined): string[] =>
  (list ?? [])
    .flatMap((entry) =>
      entry.group ? entry.group.map((member) => member.address) : [entry.address],
    )
    .filter((address): address is string => typeof address === 'string' && address !== '')
    .map((address) => clean(address).toLowerCase())

const headerOf = (email: Email, name: string) =>
  email.headers.find((header) => header.key === name)?.value

/** An attachment's content as bytes, whichever form the parser gave it. */
export function contentBytes(content: string | ArrayBuffer | Uint8Array): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content)
  return content instanceof Uint8Array ? content : new Uint8Array(content)
}

/** Attachments as the IMAP walk counts them: a part with a filename or an attachment disposition. */
export function attachmentsOf(email: Email): AttachmentMeta[] {
  const found: AttachmentMeta[] = []
  for (const part of email.attachments) {
    if (!part.filename && part.disposition !== 'attachment') continue
    const ordinal = found.length + 1
    found.push({
      ordinal,
      part: String(ordinal),
      filename: part.filename ? clean(part.filename) : null,
      contentType: clean(part.mimeType).toLowerCase(),
      size: contentBytes(part.content).byteLength,
      inline: part.disposition === 'inline',
    })
  }
  return found
}

export type ParsedApiMessage = {
  readonly record: MessageRecord
  readonly body: ApiBody
  readonly email: Email
}

export async function parseApiMessage(
  message: RawMessage,
  userLabels: ReadonlyMap<string, string>,
): Promise<ParsedApiMessage> {
  const email = await PostalMime.parse(message.raw)
  const parsedDate = email.date ? new Date(email.date) : null
  const date =
    parsedDate && !Number.isNaN(parsedDate.getTime())
      ? parsedDate
      : message.internalDate === null
        ? null
        : new Date(message.internalDate)
  const record: MessageRecord = {
    size: message.raw.byteLength,
    date,
    flags: flagsOf(message.labelIds),
    subject: clean(email.subject ?? ''),
    fromAddr: clean(email.from?.address ?? '').toLowerCase(),
    fromName: email.from?.name ? clean(email.from.name) : null,
    to: addresses(email.to),
    cc: addresses(email.cc),
    messageId: messageIds(cleanOrUndefined(email.messageId))[0],
    inReplyTo: messageIds(cleanOrUndefined(email.inReplyTo))[0],
    references: messageIds(cleanOrUndefined(email.references)),
    listId: cleanOrUndefined(headerOf(email, 'list-id')),
    listUnsubscribe: cleanOrUndefined(headerOf(email, 'list-unsubscribe')),
    listUnsubscribePost: headerOf(email, 'list-unsubscribe-post') !== undefined,
    precedence: tokenOf(headerOf(email, 'precedence')),
    autoSubmitted: tokenOf(headerOf(email, 'auto-submitted')),
    gmailMessageId: decimalId(message.id),
    gmailThreadId: decimalId(message.threadId),
    gmailLabels: labelNames(message.labelIds, userLabels),
    attachments: attachmentsOf(email),
  }
  return { record, body: bodyOf(email), email }
}
