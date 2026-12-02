/**
 * The IMAP leg of drafts, labels and flags, on connections of their own (the sync stays read-only). What each call does
 * on Proton Bridge was measured in docs/spikes/mail-writes.md: APPEND with \Draft makes a draft, an expunge in Drafts
 * leaves nothing in Trash, COPY into `Labels/gw-<name>` adds a label, an expunge in the label folder removes it. Kept
 * apart from the port (`provider.ts`) because the adapter is exercised against the providers, not in tests.
 */
import type { ImapFlow } from 'imapflow'
import type { AccountConfig } from '../env.ts'
import { openClient } from '../sync/imap.ts'
import type { FlagChange, ImapEdits, ImapTarget, SaveStatus } from './provider.ts'

type Client = ImapFlow

const refused = (code: string): never => {
  throw Object.assign(new Error(code), { code })
}

async function withClient<T>(
  account: AccountConfig,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = await openClient(account)
  try {
    return await work(client)
  } finally {
    await client.logout().catch(() => client.close())
  }
}

/** Runs `work` with the folder open and its lock held. */
async function inFolder<T>(client: Client, path: string, work: () => Promise<T>): Promise<T> {
  const lock = await client.getMailboxLock(path)
  try {
    return await work()
  } finally {
    lock.release()
  }
}

async function draftsPath(client: Client): Promise<string> {
  const entries = await client.list()
  return (
    entries.find((entry) => entry.specialUse === '\\Drafts')?.path ??
    entries.find((entry) => entry.path === 'Drafts')?.path ??
    refused('no_drafts_folder')
  )
}

/** The UIDs in the open folder whose Message-ID header is this one. */
async function uidsOf(client: Client, messageId: string): Promise<number[]> {
  const found = await client.search({ header: { 'message-id': messageId } }, { uid: true })
  return Array.isArray(found) ? found : []
}

async function expunge(client: Client, uids: readonly number[]): Promise<void> {
  if (uids.length === 0) return
  const done = await client.messageDelete(uids.join(','), { uid: true })
  if (!done) refused('delete_refused')
}

async function openTarget(client: Client, target: ImapTarget): Promise<void> {
  const mailbox = await client.mailboxOpen(target.mailbox)
  if (target.uidValidity !== null && Number(mailbox.uidValidity) !== target.uidValidity) {
    refused('uidvalidity_changed')
  }
}

export const imapEdits: ImapEdits = {
  saveDraft: (account, { raw, previous }): Promise<SaveStatus> =>
    withClient(account, async (client) => {
      const path = await draftsPath(client)
      const old =
        previous === null ? [] : await inFolder(client, path, () => uidsOf(client, previous))
      if (previous !== null && old.length === 0) return 'missing'
      const appended = await client.append(path, raw, ['\\Draft'])
      if (!appended) return refused('append_refused')
      if (old.length === 0) return 'saved'
      try {
        await inFolder(client, path, () => expunge(client, old))
      } catch {
        return 'previous_remains'
      }
      return 'saved'
    }),

  discardDraft: (account, messageId) =>
    withClient(account, async (client) => {
      const path = await draftsPath(client)
      return inFolder(client, path, async () => {
        const uids = await uidsOf(client, messageId)
        await expunge(client, uids)
        return uids.length > 0
      })
    }),

  addLabel: (account, target, folder) =>
    withClient(account, async (client) => {
      if (!(await client.list()).some((entry) => entry.path === folder)) {
        await client.mailboxCreate(folder).catch(async (error: unknown) => {
          // Made in between by another connection.
          if (!(await client.list()).some((entry) => entry.path === folder)) throw error
        })
      }
      await openTarget(client, target)
      const copied = await client.messageCopy(String(target.uid), folder, { uid: true })
      if (!copied) refused('copy_refused')
    }),

  removeLabel: (account, target, folder) =>
    withClient(account, async (client) => {
      if (!(await client.list()).some((entry) => entry.path === folder)) return false
      return inFolder(client, folder, async () => {
        const known = target.labelUids[folder] ?? []
        const uids =
          known.length > 0
            ? [...known]
            : target.messageId === null
              ? refused('no_message_id')
              : await uidsOf(client, target.messageId)
        await expunge(client, uids)
        return uids.length > 0
      })
    }),

  setFlags: (account, target, change: FlagChange) =>
    withClient(account, async (client) => {
      await openTarget(client, target)
      const set = (flag: string, on: boolean | undefined) =>
        on === undefined
          ? Promise.resolve(true)
          : on
            ? client.messageFlagsAdd(String(target.uid), [flag], { uid: true })
            : client.messageFlagsRemove(String(target.uid), [flag], { uid: true })
      await set('\\Seen', change.seen)
      await set('\\Flagged', change.starred)
    }),
}
