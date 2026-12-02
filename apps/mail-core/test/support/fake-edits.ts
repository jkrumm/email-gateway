/** The IMAP leg of drafts, labels and flags over a FakeImap, so what a write leaves on the provider is what the next sync reads. */
import type { ImapEdits, SaveStatus } from '../../src/write/provider.ts'
import { fakeMessage, type FakeImap } from './fake-imap.ts'

const header = (raw: string, name: string): string | undefined =>
  new RegExp(`^${name}:\\s*(.*)$`, 'im').exec(raw)?.[1]?.trim()

export class FakeEdits implements ImapEdits {
  /** every call, in order, by name */
  readonly calls: string[] = []
  /** an error code every call throws instead, or null */
  failWith: string | null = null
  /** a draft's old version stays after an update (the expunge fails) */
  keepPrevious = false

  constructor(private readonly imap: FakeImap) {
    if (!imap.folders.has('Drafts')) imap.folder('Drafts', '\\Drafts')
  }

  private enter(call: string): void {
    this.calls.push(call)
    if (this.failWith !== null)
      throw Object.assign(new Error(this.failWith), { code: this.failWith })
  }

  /** The Message-IDs of the drafts on the provider, brackets included. */
  drafts(): string[] {
    return this.imap.entries('Drafts').map(([, message]) => `<${message.messageId}>`)
  }

  /** The source of the draft with this Message-ID (brackets included). */
  draftSource(messageId: string): string | undefined {
    return this.imap
      .entries('Drafts')
      .find(([, message]) => `<${message.messageId}>` === messageId)?.[1].source
  }

  private draftUid(messageId: string): number | undefined {
    return this.imap
      .entries('Drafts')
      .find(([, message]) => `<${message.messageId}>` === messageId)?.[0]
  }

  async saveDraft(
    _account: unknown,
    input: { raw: string; previous: string | null },
  ): Promise<SaveStatus> {
    this.enter('saveDraft')
    const old = input.previous === null ? undefined : this.draftUid(input.previous)
    if (input.previous !== null && old === undefined) return 'missing'
    const id = header(input.raw, 'Message-ID')?.replace(/^<|>$/g, '')
    this.imap.add(
      'Drafts',
      fakeMessage({
        messageId: id,
        subject: header(input.raw, 'Subject') ?? '',
        flags: ['\\Draft'],
        source: input.raw,
      }),
    )
    if (old === undefined) return 'saved'
    if (this.keepPrevious) return 'previous_remains'
    this.imap.remove('Drafts', old)
    return 'saved'
  }

  async discardDraft(_account: unknown, messageId: string): Promise<boolean> {
    this.enter('discardDraft')
    const uid = this.draftUid(messageId)
    if (uid === undefined) return false
    this.imap.remove('Drafts', uid)
    return true
  }

  async addLabel(
    _account: unknown,
    target: { mailbox: string; uid: number },
    folder: string,
  ): Promise<void> {
    this.enter('addLabel')
    const message = this.imap.messageAt(target.mailbox, target.uid)
    if (!message) throw Object.assign(new Error('copy_refused'), { code: 'copy_refused' })
    if (!this.imap.folders.has(folder)) this.imap.folder(folder)
    this.imap.add(folder, message)
  }

  async removeLabel(
    _account: unknown,
    target: { messageId: string | null },
    folder: string,
  ): Promise<boolean> {
    this.enter('removeLabel')
    const found = this.imap
      .entries(folder)
      .filter(([, message]) => `<${message.messageId}>` === target.messageId)
    for (const [uid] of found) this.imap.remove(folder, uid)
    return found.length > 0
  }

  async setFlags(
    _account: unknown,
    target: { mailbox: string; uid: number },
    change: { seen?: boolean | undefined; starred?: boolean | undefined },
  ): Promise<void> {
    this.enter('setFlags')
    const flags = new Set(this.imap.messageAt(target.mailbox, target.uid)?.flags ?? [])
    const apply = (flag: string, on: boolean | undefined) => {
      if (on === undefined) return
      if (on) flags.add(flag)
      else flags.delete(flag)
    }
    apply('\\Seen', change.seen)
    apply('\\Flagged', change.starred)
    this.imap.setFlags(target.mailbox, target.uid, [...flags])
  }
}
