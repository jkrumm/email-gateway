/**
 * The provider side of drafts, labels and flags: one port, two legs. Proton goes over IMAP on a connection of its own
 * (APPEND and UID STORE, COPY into a label folder, removal of its own draft), a Gmail account through the API. Never a
 * send: neither leg has a call that transmits mail. The mirror is not touched here; the next sync shows the result.
 */
import { accountId, type AccountConfig } from '../env.ts'
import type { GmailApi } from '../sync/gmail/api.ts'
import { gmailLabelName, protonLabelFolder } from './names.ts'

/** Where a message sits on the provider, as far as the write needs. */
export type ImapTarget = {
  readonly kind: 'imap'
  /** The Message-ID header with its brackets; null when the message has none. */
  readonly messageId: string | null
  readonly mailbox: string
  readonly uid: number
  readonly uidValidity: number | null
  /** The UIDs the mirror holds in each label folder, so a removal can name them without a search. */
  readonly labelUids: Readonly<Record<string, readonly number[]>>
}
export type GmailTarget = { readonly kind: 'gmail'; readonly providerId: string }
export type MessageTarget = ImapTarget | GmailTarget

export type FlagChange = {
  readonly seen?: boolean | undefined
  readonly starred?: boolean | undefined
}

/** What saving a draft did: `missing` means the draft being replaced is gone (sent or deleted by the owner). */
export type SaveStatus = 'saved' | 'missing' | 'previous_remains'

/** The IMAP leg; its adapter (`imap-edits.ts`) is exercised against the providers, tests use an in-memory one. */
export interface ImapEdits {
  /**
   * APPENDs the source to Drafts with the Draft flag. With `previous`, the draft carrying that Message-ID must still be
   * there (else 'missing', nothing appended); it is removed after the append, which leaves no copy in Trash on Bridge.
   */
  saveDraft(
    account: AccountConfig,
    input: { readonly raw: string; readonly previous: string | null },
  ): Promise<SaveStatus>
  /** Removes the draft with this Message-ID from Drafts; false when there is none. */
  discardDraft(account: AccountConfig, messageId: string): Promise<boolean>
  /** COPYs the message into the label folder, creating the folder on first use. The message stays where it is. */
  addLabel(account: AccountConfig, target: ImapTarget, folder: string): Promise<void>
  /** Removes the message's copy in the label folder only; false when it has none there. */
  removeLabel(account: AccountConfig, target: ImapTarget, folder: string): Promise<boolean>
  setFlags(account: AccountConfig, target: ImapTarget, change: FlagChange): Promise<void>
}

export type GmailEdits = {
  /** The account id the Google credential belongs to. */
  readonly accountId: string
  readonly api: Pick<
    GmailApi,
    'createDraft' | 'updateDraft' | 'deleteDraft' | 'ensureLabel' | 'batchModify' | 'labels'
  >
}

export interface ProviderEdits {
  /** Saves a draft; `previous` is the ref of the version it replaces. Returns the ref of the saved draft. */
  saveDraft(
    account: AccountConfig,
    input: {
      readonly raw: string
      /** the Message-ID the source carries, with brackets */
      readonly messageId: string
      readonly previous: string | null
      readonly threadId?: string | undefined
    },
  ): Promise<{ readonly ref: string; readonly status: SaveStatus }>
  discardDraft(account: AccountConfig, ref: string): Promise<boolean>
  addLabel(account: AccountConfig, target: MessageTarget, name: string): Promise<void>
  /** False when the message did not carry the label. */
  removeLabel(account: AccountConfig, target: MessageTarget, name: string): Promise<boolean>
  setFlags(account: AccountConfig, target: MessageTarget, change: FlagChange): Promise<void>
}

const refused = (code: string): never => {
  throw Object.assign(new Error(code), { code })
}

const imapTarget = (target: MessageTarget): ImapTarget =>
  target.kind === 'imap' ? target : refused('target_mismatch')
const gmailTarget = (target: MessageTarget): GmailTarget =>
  target.kind === 'gmail' ? target : refused('target_mismatch')

export function createProviderEdits(input: {
  readonly imap: ImapEdits
  readonly gmail?: GmailEdits | undefined
}): ProviderEdits {
  const gmailFor = (account: AccountConfig): GmailEdits => {
    const { gmail } = input
    if (account.provider !== 'gmail' || !gmail || gmail.accountId !== accountId(account)) {
      return refused('gmail_api_not_configured')
    }
    return gmail
  }
  return {
    async saveDraft(account, { raw, messageId, previous, threadId }) {
      if (account.provider === 'proton') {
        const status = await input.imap.saveDraft(account, { raw, previous })
        return { ref: status === 'missing' ? (previous ?? messageId) : messageId, status }
      }
      const { api } = gmailFor(account)
      if (previous === null) {
        return { ref: await api.createDraft({ raw, threadId }), status: 'saved' }
      }
      const updated = await api.updateDraft(previous, { raw, threadId })
      return { ref: previous, status: updated ? 'saved' : 'missing' }
    },
    async discardDraft(account, ref) {
      if (account.provider === 'proton') return input.imap.discardDraft(account, ref)
      return gmailFor(account).api.deleteDraft(ref)
    },
    async addLabel(account, target, name) {
      if (account.provider === 'proton') {
        return input.imap.addLabel(account, imapTarget(target), protonLabelFolder(name))
      }
      const { api } = gmailFor(account)
      const labelId = await api.ensureLabel(gmailLabelName(name))
      await api.batchModify({ ids: [gmailTarget(target).providerId], addLabelIds: [labelId] })
    },
    async removeLabel(account, target, name) {
      if (account.provider === 'proton') {
        return input.imap.removeLabel(account, imapTarget(target), protonLabelFolder(name))
      }
      const { api } = gmailFor(account)
      const wanted = gmailLabelName(name)
      const labelId = [...(await api.labels())].find(([, label]) => label === wanted)?.[0]
      if (labelId === undefined) return false
      await api.batchModify({ ids: [gmailTarget(target).providerId], removeLabelIds: [labelId] })
      return true
    },
    async setFlags(account, target, change) {
      if (account.provider === 'proton') {
        return input.imap.setFlags(account, imapTarget(target), change)
      }
      const add: string[] = []
      const remove: string[] = []
      if (change.seen !== undefined) (change.seen ? remove : add).push('UNREAD')
      if (change.starred !== undefined) (change.starred ? add : remove).push('STARRED')
      if (add.length + remove.length === 0) return
      await gmailFor(account).api.batchModify({
        ids: [gmailTarget(target).providerId],
        addLabelIds: add,
        removeLabelIds: remove,
      })
    },
  }
}
