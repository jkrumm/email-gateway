/**
 * The write path to a provider, on connections of its own: the sync stays read-only (EXAMINE and PEEK). Today it
 * moves messages: to Trash (cleanup) and out of the inbox (an archive rule). A message with a folder location moves
 * over IMAP; a Gmail message the API alone knows (no location) moves by label through messages.batchModify. Never a
 * delete, never a send.
 */
import { accountId, type AccountConfig } from '../env.ts'
import { errorCode } from '../sync/scheduler.ts'
import { BATCH_MODIFY_LIMIT, type GmailApi } from '../sync/gmail/api.ts'

export type MoveRequest = {
  readonly mailbox: string
  /** the UIDVALIDITY the stored UIDs belong to; a different one on the server fails the whole request */
  readonly uidValidity: number | null
  readonly uids: readonly number[]
}

export type MoveOutcome = {
  readonly moved: readonly number[]
  readonly failed: readonly number[]
  /** an error class or a named reason, never a server message */
  readonly reason: string | undefined
}

/** The same outcome for messages named by their Gmail API id (hex). */
export type ApiMoveOutcome = {
  readonly moved: readonly string[]
  readonly failed: readonly string[]
  readonly reason: string | undefined
}

/** The IMAP leg: messages by folder and UID. */
export interface ImapWriter {
  /** Moves the messages to the account's Trash. */
  trash(account: AccountConfig, request: MoveRequest): Promise<MoveOutcome>
  /** Takes the messages out of the inbox: Proton moves them to Archive, Gmail drops the Inbox label. */
  archive(account: AccountConfig, request: MoveRequest): Promise<MoveOutcome>
}

export interface MailWriter extends ImapWriter {
  /** Adds the TRASH label to Gmail messages that have no folder location, by API id. */
  trashByApi(account: AccountConfig, ids: readonly string[]): Promise<ApiMoveOutcome>
  /** Removes the INBOX label from such messages. */
  archiveByApi(account: AccountConfig, ids: readonly string[]): Promise<ApiMoveOutcome>
}

export type GmailWrites = {
  /** The account id the Google credential belongs to. */
  readonly accountId: string
  readonly api: Pick<GmailApi, 'batchModify'>
}

async function modifyAll(
  gmail: GmailWrites | undefined,
  account: AccountConfig,
  ids: readonly string[],
  change: { addLabelIds?: readonly string[]; removeLabelIds?: readonly string[] },
): Promise<ApiMoveOutcome> {
  if (ids.length === 0) return { moved: [], failed: [], reason: undefined }
  if (!gmail || gmail.accountId !== accountId(account)) {
    return { moved: [], failed: [...ids], reason: 'gmail_api_not_configured' }
  }
  const moved: string[] = []
  for (let at = 0; at < ids.length; at += BATCH_MODIFY_LIMIT) {
    const chunk = ids.slice(at, at + BATCH_MODIFY_LIMIT)
    try {
      await gmail.api.batchModify({ ids: chunk, ...change })
    } catch (error) {
      // A refused call is the credential's or the provider's: the rest would fail the same way.
      return { moved, failed: ids.filter((id) => !moved.includes(id)), reason: errorCode(error) }
    }
    moved.push(...chunk)
  }
  return { moved, failed: [], reason: undefined }
}

/** The IMAP leg plus, for Gmail messages the API alone knows, the label route through `gmail`. */
export function createMailWriter(input: {
  readonly imap: ImapWriter
  readonly gmail?: GmailWrites | undefined
}): MailWriter {
  return {
    trash: (account, request) => input.imap.trash(account, request),
    archive: (account, request) => input.imap.archive(account, request),
    trashByApi: (account, ids) => modifyAll(input.gmail, account, ids, { addLabelIds: ['TRASH'] }),
    archiveByApi: (account, ids) =>
      modifyAll(input.gmail, account, ids, { removeLabelIds: ['INBOX'] }),
  }
}
