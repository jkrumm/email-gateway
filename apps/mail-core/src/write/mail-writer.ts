/**
 * The write path to a provider, on connections of its own: the sync stays read-only (EXAMINE and PEEK). Today it
 * moves messages: to Trash (cleanup) and out of the inbox (an archive rule). Never a delete, never a send.
 */
import type { AccountConfig } from '../env.ts'
import { errorCode } from '../sync/scheduler.ts'
import { openClient } from '../sync/imap.ts'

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

export interface MailWriter {
  /** Moves the messages to the account's Trash. */
  trash(account: AccountConfig, request: MoveRequest): Promise<MoveOutcome>
  /** Takes the messages out of the inbox: Proton moves them to Archive, Gmail drops the Inbox label. */
  archive(account: AccountConfig, request: MoveRequest): Promise<MoveOutcome>
}

const CHUNK = 500

function failedAll(request: MoveRequest, reason: string): MoveOutcome {
  return { moved: [], failed: [...request.uids], reason }
}

async function destinationOf(
  list: () => Promise<{ path: string; specialUse?: string | undefined }[]>,
  specialUse: string,
  fallbacks: readonly string[],
): Promise<string | undefined> {
  const entries = await list()
  return (
    entries.find((entry) => entry.specialUse === specialUse)?.path ??
    entries.find((entry) => fallbacks.includes(entry.path))?.path
  )
}

async function withMailbox(
  account: AccountConfig,
  request: MoveRequest,
  work: (
    client: Awaited<ReturnType<typeof openClient>>,
    chunk: readonly number[],
    destinations: () => Promise<{ path: string; specialUse?: string | undefined }[]>,
  ) => Promise<readonly number[]>,
): Promise<MoveOutcome> {
  if (request.uids.length === 0) return { moved: [], failed: [], reason: undefined }
  let client: Awaited<ReturnType<typeof openClient>>
  try {
    client = await openClient(account)
  } catch (error) {
    return failedAll(request, errorCode(error))
  }
  const moved: number[] = []
  try {
    const mailbox = await client.mailboxOpen(request.mailbox)
    if (request.uidValidity !== null && Number(mailbox.uidValidity) !== request.uidValidity) {
      return failedAll(request, 'uidvalidity_changed')
    }
    let listed: { path: string; specialUse?: string | undefined }[] | undefined
    const destinations = async () => (listed ??= await client.list())
    for (let at = 0; at < request.uids.length; at += CHUNK) {
      const chunk = request.uids.slice(at, at + CHUNK)
      try {
        moved.push(...(await work(client, chunk, destinations)))
      } catch (error) {
        const failed = request.uids.filter((uid) => !moved.includes(uid))
        return { moved, failed, reason: errorCode(error) }
      }
    }
    return { moved, failed: request.uids.filter((uid) => !moved.includes(uid)), reason: undefined }
  } catch (error) {
    return {
      moved,
      failed: request.uids.filter((uid) => !moved.includes(uid)),
      reason: errorCode(error),
    }
  } finally {
    await client.logout().catch(() => client.close())
  }
}

async function moveTo(
  client: Awaited<ReturnType<typeof openClient>>,
  chunk: readonly number[],
  destination: string | undefined,
): Promise<readonly number[]> {
  if (destination === undefined)
    throw Object.assign(new Error('no destination'), { code: 'no_destination_folder' })
  const result = await client.messageMove(chunk.join(','), destination, { uid: true })
  if (result === false) throw Object.assign(new Error('move refused'), { code: 'move_refused' })
  return result.uidMap ? chunk.filter((uid) => result.uidMap?.has(uid)) : chunk
}

export const imapWriter: MailWriter = {
  trash: (account, request) =>
    withMailbox(account, request, async (client, chunk, destinations) =>
      moveTo(
        client,
        chunk,
        await destinationOf(destinations, '\\Trash', ['Trash', '[Gmail]/Trash']),
      ),
    ),
  archive: (account, request) =>
    withMailbox(account, request, async (client, chunk, destinations) => {
      if (account.provider === 'gmail') {
        await client.messageFlagsRemove(chunk.join(','), ['\\Inbox'], {
          uid: true,
          useLabels: true,
        })
        return chunk
      }
      return moveTo(client, chunk, await destinationOf(destinations, '\\Archive', ['Archive']))
    }),
}
