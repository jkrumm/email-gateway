/**
 * The IMAP port the sync needs, and its imapflow adapter. Every mailbox is opened with EXAMINE and every fetch is a
 * PEEK, so a sync never changes a flag on the provider. One session is one connection and one open mailbox at a time.
 */
import { isIP } from 'node:net'
import { X509Certificate } from 'node:crypto'
import { ImapFlow, type FetchMessageObject, type MessageStructureObject } from 'imapflow'
import { addressList } from '../../../../src/providers/imap/address.ts'
import { messageIds } from '../../../../src/providers/imap/message-ids.ts'
import { normalizePem } from '../../../../src/utils/pem.ts'
import type { AccountConfig } from '../env.ts'

export type FolderInfo = {
  readonly path: string
  readonly specialUse: string | undefined
  readonly noSelect: boolean
}

export type FolderState = {
  readonly uidValidity: number
  readonly exists: number
  readonly highestModseq: string | undefined
}

export type AttachmentMeta = {
  readonly ordinal: number
  readonly part: string
  readonly filename: string | null
  readonly contentType: string
  readonly size: number | null
  readonly inline: boolean
}

export type HeaderRecord = {
  readonly uid: number
  readonly size: number | null
  readonly date: Date | null
  readonly flags: readonly string[]
  readonly subject: string
  readonly fromAddr: string
  readonly fromName: string | null
  readonly to: readonly string[]
  readonly cc: readonly string[]
  readonly messageId: string | undefined
  readonly inReplyTo: string | undefined
  readonly references: readonly string[]
  readonly listId: string | undefined
  readonly listUnsubscribe: string | undefined
  readonly listUnsubscribePost: boolean
  /** The Precedence header (bulk, list, junk), lower-cased and trimmed. */
  readonly precedence: string | undefined
  /** The Auto-Submitted header (auto-generated, auto-replied, no), lower-cased and trimmed. */
  readonly autoSubmitted: string | undefined
  readonly gmailMessageId: string | undefined
  readonly gmailThreadId: string | undefined
  readonly gmailLabels: readonly string[] | undefined
  readonly attachments: readonly AttachmentMeta[]
}

export type FlagUpdate = {
  readonly uid: number
  readonly flags: readonly string[]
  readonly gmailLabels: readonly string[] | undefined
}

export type Download = {
  readonly content: Uint8Array
  readonly contentType: string
  readonly filename: string | null
}

export interface ImapSession {
  /** The server speaks Gmail's X-GM-EXT-1: message ids, thread ids and labels. */
  readonly gmail: boolean
  /** CONDSTORE: `changes` can ask for what changed since a modseq. */
  readonly condstore: boolean
  folders(): Promise<FolderInfo[]>
  /** EXAMINE: read-only. */
  open(path: string): Promise<FolderState>
  /** Every UID in the open folder. */
  uids(): Promise<number[]>
  headers(uids: readonly number[]): Promise<HeaderRecord[]>
  /** Flags and labels changed since the modseq (CONDSTORE only). */
  changes(sinceModseq: string): Promise<FlagUpdate[]>
  /** Full sources by UID (BODY.PEEK[]); a UID the server no longer has is missing from the map. */
  sources(uids: readonly number[]): Promise<Map<number, Uint8Array>>
  /** One body part, decoded; null when the message or the part is gone. */
  download(uid: number, part: string | undefined): Promise<Download | null>
  close(): Promise<void>
}

export type ImapConnect = (account: AccountConfig) => Promise<ImapSession>

const CONNECTION_TIMEOUT_MS = 30_000
const GREETING_TIMEOUT_MS = 15_000
const SOCKET_TIMEOUT_MS = 120_000

/** The header lines the sync reads beyond the envelope. */
const EXTRA_HEADERS = [
  'references',
  'list-id',
  'list-unsubscribe',
  'list-unsubscribe-post',
  'precedence',
  'auto-submitted',
]

function tlsOptions(account: AccountConfig) {
  if (account.tlsCert) {
    const pem = normalizePem(account.tlsCert)
    const pinned = new X509Certificate(pem).fingerprint256
    return {
      ca: [pem],
      checkServerIdentity: (_host: string, cert: { fingerprint256?: string }) =>
        cert.fingerprint256 === pinned
          ? undefined
          : new Error('IMAP server certificate does not match the pinned one'),
    }
  }
  return account.tlsInsecure ? { rejectUnauthorized: false } : {}
}

/** One header's value out of a raw header block, unfolded; undefined when absent. */
/** A header whose value is one token (Precedence, Auto-Submitted): lower-cased, without parameters. */
export function tokenOf(value: string | undefined): string | undefined {
  const token = value?.split(';')[0]?.trim().toLowerCase()
  return token ? token : undefined
}

export function headerValue(block: Uint8Array | undefined, name: string): string | undefined {
  if (!block) return undefined
  const unfolded = Buffer.from(block)
    .toString('utf-8')
    .replace(/\r?\n[ \t]+/g, ' ')
  const line = new RegExp(`^${name}:(.*)$`, 'im').exec(unfolded)
  const value = line?.[1]?.trim()
  return value ? value : undefined
}

function filenameOf(node: MessageStructureObject): string | null {
  return node.dispositionParameters?.['filename'] ?? node.parameters?.['name'] ?? null
}

/** Attachments out of a body structure: parts with a filename or an attachment disposition. An embedded message counts as one. */
export function attachmentsOf(structure: MessageStructureObject | undefined): AttachmentMeta[] {
  const found: AttachmentMeta[] = []
  const walk = (node: MessageStructureObject) => {
    const type = node.type.toLowerCase()
    if (node.childNodes && !type.startsWith('message/')) {
      for (const child of node.childNodes) walk(child)
      return
    }
    const filename = filenameOf(node)
    const disposition = node.disposition?.toLowerCase()
    const isBodyText =
      (type === 'text/plain' || type === 'text/html') && !filename && disposition !== 'attachment'
    if (isBodyText || (!filename && disposition !== 'attachment' && !type.startsWith('message/')))
      return
    found.push({
      ordinal: found.length + 1,
      part: node.part ?? '1',
      filename,
      contentType: type,
      size: node.size ?? null,
      inline: disposition === 'inline',
    })
  }
  if (structure) walk(structure)
  return found
}

function flagsOf(message: FetchMessageObject): string[] {
  return [...(message.flags ?? [])].filter((flag) => flag !== '\\Recent').toSorted()
}

function dateOf(value: Date | string | undefined): Date | null {
  if (value === undefined) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function toHeaderRecord(message: FetchMessageObject): HeaderRecord {
  const envelope = message.envelope
  const from = envelope?.from?.[0]
  const listUnsubscribePost = headerValue(message.headers, 'list-unsubscribe-post')
  return {
    uid: message.uid,
    size: message.size ?? null,
    date: dateOf(envelope?.date) ?? dateOf(message.internalDate),
    flags: flagsOf(message),
    subject: (envelope?.subject ?? '').replaceAll('\u0000', ''),
    fromAddr: (from?.address ?? '').toLowerCase(),
    fromName: from?.name ? from.name : null,
    to: addressList(envelope?.to).map((address) => address.toLowerCase()),
    cc: addressList(envelope?.cc).map((address) => address.toLowerCase()),
    messageId: messageIds(envelope?.messageId)[0],
    inReplyTo: messageIds(envelope?.inReplyTo)[0],
    references: messageIds(headerValue(message.headers, 'references')),
    listId: headerValue(message.headers, 'list-id'),
    listUnsubscribe: headerValue(message.headers, 'list-unsubscribe'),
    listUnsubscribePost: listUnsubscribePost !== undefined,
    precedence: tokenOf(headerValue(message.headers, 'precedence')),
    autoSubmitted: tokenOf(headerValue(message.headers, 'auto-submitted')),
    gmailMessageId: message.emailId,
    gmailThreadId: message.threadId,
    gmailLabels: message.labels ? [...message.labels].toSorted() : undefined,
    attachments: attachmentsOf(message.bodyStructure),
  }
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks)
}

/** The account has no IMAP credential (a Gmail account read through the API only). */
export class ImapNotConfigured extends Error {
  readonly code = 'imap_not_configured'
  constructor() {
    super('imap: no credential configured')
    this.name = 'ImapNotConfigured'
  }
}

/** One connected, authenticated client; the caller owns it and closes it. Shared by the sync and the write path. */
export async function openClient(account: AccountConfig): Promise<ImapFlow> {
  if (account.password === undefined) throw new ImapNotConfigured()
  const implicit = account.tls === 'implicit'
  const client = new ImapFlow({
    host: account.host,
    port: account.port,
    ...(isIP(account.host) ? { servername: 'localhost' } : {}),
    secure: implicit,
    ...(implicit ? {} : { doSTARTTLS: true }),
    auth: { user: account.address, pass: account.password },
    tls: tlsOptions(account),
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    socketTimeout: SOCKET_TIMEOUT_MS,
  })
  // Without a listener an emitted socket error would end the process; the failed command rejects on its own.
  client.on('error', () => {})
  await client.connect()
  return client
}

export const connectImap: ImapConnect = async (account) => {
  const client = await openClient(account)
  const gmail = client.capabilities.has('X-GM-EXT-1')
  const condstore = client.capabilities.has('CONDSTORE')
  const extra = gmail ? { emailId: true, threadId: true, labels: true } : {}

  return {
    gmail,
    condstore,
    async folders() {
      const entries = await client.list()
      return entries.map((entry) => ({
        path: entry.path,
        specialUse: entry.specialUse,
        noSelect: entry.flags.has('\\Noselect') || entry.flags.has('\\NonExistent'),
      }))
    },
    async open(path) {
      const mailbox = await client.mailboxOpen(path, { readOnly: true })
      return {
        uidValidity: Number(mailbox.uidValidity),
        exists: mailbox.exists,
        highestModseq:
          mailbox.highestModseq === undefined ? undefined : String(mailbox.highestModseq),
      }
    },
    async uids() {
      const found = await client.search({ all: true }, { uid: true })
      return Array.isArray(found) ? found : []
    },
    async headers(uids) {
      if (uids.length === 0) return []
      const messages = await client.fetchAll(
        uids.join(','),
        {
          uid: true,
          flags: true,
          envelope: true,
          size: true,
          internalDate: true,
          bodyStructure: true,
          headers: EXTRA_HEADERS,
          ...extra,
        },
        { uid: true },
      )
      return messages.map(toHeaderRecord)
    },
    async changes(sinceModseq) {
      const messages = await client.fetchAll(
        '1:*',
        { uid: true, flags: true, ...(gmail ? { labels: true } : {}) },
        { uid: true, changedSince: BigInt(sinceModseq) },
      )
      return messages.map((message) => ({
        uid: message.uid,
        flags: flagsOf(message),
        gmailLabels: message.labels ? [...message.labels].toSorted() : undefined,
      }))
    },
    async sources(uids) {
      const found = new Map<number, Uint8Array>()
      if (uids.length === 0) return found
      for await (const message of client.fetch(
        uids.join(','),
        { uid: true, source: true },
        { uid: true },
      )) {
        if (message.source) found.set(message.uid, message.source)
      }
      return found
    },
    async download(uid, part) {
      const result = await client.download(String(uid), part, { uid: true })
      if (!result.content) return null
      return {
        content: await readAll(result.content),
        contentType: result.meta.contentType ?? 'application/octet-stream',
        filename: result.meta.filename ?? null,
      }
    },
    async close() {
      try {
        await client.logout()
      } catch {
        client.close()
      }
    },
  }
}
