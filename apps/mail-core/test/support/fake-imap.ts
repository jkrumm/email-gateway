/** An in-memory IMAP server for the sync: folders of messages by UID, each with its header record and source. */
import type { AccountConfig } from '../../src/env.ts'
import type { ImapWriter, MoveOutcome, MoveRequest } from '../../src/write/mail-writer.ts'
import type {
  FlagUpdate,
  FolderInfo,
  HeaderRecord,
  ImapConnect,
  ImapSession,
} from '../../src/sync/imap.ts'

export type FakeMessage = Omit<HeaderRecord, 'uid'> & {
  readonly source: string
  /** attachment bytes by body part; a part not listed downloads as the text `part <n>` */
  readonly parts?: Readonly<Record<string, Uint8Array>>
}

type Folder = {
  specialUse: string | undefined
  uidValidity: number
  nextUid: number
  modseq: number
  messages: Map<number, FakeMessage & { modseq: number }>
}

export function fakeMessage(overrides: Partial<FakeMessage> = {}): FakeMessage {
  const subject = overrides.subject ?? 'Hello'
  const body = 'Plain body text.'
  return {
    size: 100,
    date: new Date('2026-11-30T10:00:00Z'),
    flags: [],
    subject,
    fromAddr: 'sender@example.com',
    fromName: 'Sender',
    to: ['owner@example.com'],
    cc: [],
    messageId: undefined,
    inReplyTo: undefined,
    references: [],
    listId: undefined,
    listUnsubscribe: undefined,
    listUnsubscribePost: false,
    precedence: undefined,
    autoSubmitted: undefined,
    gmailMessageId: undefined,
    gmailThreadId: undefined,
    gmailLabels: undefined,
    attachments: [],
    source: [
      'From: Sender <sender@example.com>',
      'To: owner@example.com',
      `Subject: ${subject}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
      '',
    ].join('\r\n'),
    ...overrides,
  }
}

function record(uid: number, message: FakeMessage): HeaderRecord {
  const { source: _source, parts: _parts, ...rest } = message
  return { ...rest, uid }
}

export class FakeImap {
  readonly folders = new Map<string, Folder>()
  gmail = false
  connects = 0
  /** every write the provider received, in order */
  readonly writes: { op: 'trash' | 'archive'; mailbox: string; uids: number[] }[] = []

  /** The write path over this server: a move is a move, a refusal is `failUids`. */
  readonly failUids = new Set<number>()
  readonly writer: ImapWriter = {
    trash: async (_account, request) =>
      this.moveAll('trash', request, this.pathOf('\\Trash') ?? 'Trash'),
    archive: async (_account, request) => {
      if (this.gmail) {
        for (const uid of request.uids) {
          const message = this.get(request.mailbox).messages.get(uid)
          this.relabel(
            request.mailbox,
            uid,
            (message?.gmailLabels ?? []).filter((label) => label !== '\\Inbox'),
          )
        }
        this.writes.push({ op: 'archive', mailbox: request.mailbox, uids: [...request.uids] })
        return { moved: [...request.uids], failed: [], reason: undefined }
      }
      return this.moveAll('archive', request, this.pathOf('\\Archive') ?? 'Archive')
    },
  }

  private pathOf(specialUse: string): string | undefined {
    return [...this.folders.entries()].find(([, folder]) => folder.specialUse === specialUse)?.[0]
  }

  private moveAll(op: 'trash' | 'archive', request: MoveRequest, destination: string): MoveOutcome {
    this.writes.push({ op, mailbox: request.mailbox, uids: [...request.uids] })
    const folder = this.get(request.mailbox)
    if (request.uidValidity !== null && request.uidValidity !== folder.uidValidity) {
      return { moved: [], failed: [...request.uids], reason: 'uidvalidity_changed' }
    }
    const moved: number[] = []
    for (const uid of request.uids) {
      if (this.failUids.has(uid) || !folder.messages.has(uid)) continue
      this.move(request.mailbox, uid, destination)
      moved.push(uid)
    }
    return {
      moved,
      failed: request.uids.filter((uid) => !moved.includes(uid)),
      reason: moved.length < request.uids.length ? 'move_refused' : undefined,
    }
  }

  folder(path: string, specialUse?: string): this {
    this.folders.set(path, {
      specialUse,
      uidValidity: 1,
      nextUid: 1,
      modseq: 1,
      messages: new Map(),
    })
    return this
  }

  /** Puts a message into a folder under the next UID and returns that UID. */
  add(path: string, message: FakeMessage): number {
    const folder = this.get(path)
    const uid = folder.nextUid++
    folder.modseq += 1
    folder.messages.set(uid, { ...message, modseq: folder.modseq })
    return uid
  }

  remove(path: string, uid: number): void {
    this.get(path).messages.delete(uid)
  }

  /** A move: gone from one folder, a new UID in the other. */
  move(from: string, uid: number, to: string): number {
    const message = this.get(from).messages.get(uid)
    if (!message) throw new Error('no such message')
    this.remove(from, uid)
    return this.add(to, message)
  }

  relabel(path: string, uid: number, labels: string[]): void {
    const folder = this.get(path)
    const message = folder.messages.get(uid)
    if (!message) throw new Error('no such message')
    folder.modseq += 1
    folder.messages.set(uid, { ...message, gmailLabels: labels, modseq: folder.modseq })
  }

  resetUidValidity(path: string): void {
    const folder = this.get(path)
    const messages = [...folder.messages.values()]
    folder.uidValidity += 1
    folder.messages = new Map()
    folder.nextUid = 1
    for (const message of messages) this.add(path, message)
  }

  /** The message under a UID, for a test that checks what a write left on the provider. */
  messageAt(path: string, uid: number): FakeMessage | undefined {
    return this.folders.get(path)?.messages.get(uid)
  }

  /** The UIDs and messages of a folder, oldest first. */
  entries(path: string): [number, FakeMessage][] {
    return [...(this.folders.get(path)?.messages.entries() ?? [])]
  }

  setFlags(path: string, uid: number, flags: string[]): void {
    const folder = this.get(path)
    const message = folder.messages.get(uid)
    if (!message) throw new Error('no such message')
    folder.modseq += 1
    folder.messages.set(uid, { ...message, flags, modseq: folder.modseq })
  }

  private get(path: string): Folder {
    const folder = this.folders.get(path)
    if (!folder) throw new Error(`no folder ${path}`)
    return folder
  }

  connect: ImapConnect = async (_account: AccountConfig) => {
    this.connects += 1
    return this.session()
  }

  session(): ImapSession {
    let open: Folder | undefined
    const opened = () => {
      if (!open) throw new Error('no folder open')
      return open
    }
    return {
      gmail: this.gmail,
      condstore: this.gmail,
      folders: async (): Promise<FolderInfo[]> =>
        [...this.folders.entries()].map(([path, folder]) => ({
          path,
          specialUse: folder.specialUse,
          noSelect: false,
        })),
      open: async (path) => {
        open = this.get(path)
        return {
          uidValidity: open.uidValidity,
          exists: open.messages.size,
          highestModseq: this.gmail ? String(open.modseq) : undefined,
        }
      },
      uids: async () => [...opened().messages.keys()],
      headers: async (uids) =>
        uids.flatMap((uid) => {
          const message = opened().messages.get(uid)
          return message ? [record(uid, message)] : []
        }),
      changes: async (since): Promise<FlagUpdate[]> =>
        [...opened().messages.entries()]
          .filter(([, message]) => message.modseq > Number(since))
          .map(([uid, message]) => ({
            uid,
            flags: message.flags,
            gmailLabels: message.gmailLabels,
          })),
      sources: async (uids) => {
        const found = new Map<number, Uint8Array>()
        for (const uid of uids) {
          const message = opened().messages.get(uid)
          if (message) found.set(uid, new TextEncoder().encode(message.source))
        }
        return found
      },
      download: async (uid, part) => {
        const message = opened().messages.get(uid)
        if (!message) return null
        return {
          content: message.parts?.[part ?? ''] ?? new TextEncoder().encode(`part ${part ?? 'all'}`),
          contentType: 'application/pdf',
          filename: 'x.pdf',
        }
      },
      close: async () => {},
    }
  }
}
