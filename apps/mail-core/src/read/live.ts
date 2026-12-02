/**
 * What the API reads from the provider at request time: a message's full source and one attachment. Nothing of either
 * is stored. An IMAP fetch opens its own connection with EXAMINE, so it never races the sync's; a Gmail API fetch is
 * one messages.get in the raw format.
 */
import PostalMime from 'postal-mime'
import type { AccountConfig } from '../env.ts'
import { accountId } from '../env.ts'
import type { GmailApi } from '../sync/gmail/api.ts'
import { contentBytes } from '../sync/gmail/message.ts'
import type { Download, ImapConnect } from '../sync/imap.ts'
import type { Location } from './queries.ts'

/** The attachment as the database knows it: the IMAP body part, and the ordinal the Gmail path counts by. */
export type AttachmentRef = { readonly part: string; readonly ordinal: number }

export interface LiveMail {
  source(location: Location): Promise<Uint8Array | null>
  attachment(location: Location, ref: AttachmentRef): Promise<Download | null>
}

export type LiveGmail = { readonly accountId: string; readonly api: GmailApi }

export function createLiveMail(
  accounts: readonly AccountConfig[],
  connect: ImapConnect,
  gmail?: LiveGmail,
): LiveMail {
  const byId = new Map(accounts.map((account) => [accountId(account), account]))
  const withMailbox = async <T>(
    location: Extract<Location, { kind: 'imap' }>,
    work: (session: Awaited<ReturnType<ImapConnect>>) => Promise<T>,
  ) => {
    const account = byId.get(location.accountId)
    if (!account) return null
    const session = await connect(account)
    try {
      await session.open(location.mailbox)
      return await work(session)
    } finally {
      await session.close()
    }
  }
  const apiSource = async (location: Extract<Location, { kind: 'gmail' }>) => {
    if (gmail?.accountId !== location.accountId) return null
    return (await gmail.api.raw(location.providerId))?.raw ?? null
  }
  return {
    async source(location) {
      if (location.kind === 'gmail') return apiSource(location)
      return withMailbox(
        location,
        async (session) => (await session.sources([location.uid])).get(location.uid) ?? null,
      )
    },
    async attachment(location, ref) {
      if (location.kind === 'imap') {
        return withMailbox(location, (session) => session.download(location.uid, ref.part))
      }
      const source = await apiSource(location)
      if (!source) return null
      const email = await PostalMime.parse(source)
      // The same filter that numbered the attachments at ingest.
      const parts = email.attachments.filter(
        (part) => part.filename || part.disposition === 'attachment',
      )
      const part = parts[ref.ordinal - 1]
      if (!part) return null
      return {
        content: contentBytes(part.content),
        contentType: part.mimeType,
        filename: part.filename ?? null,
      }
    },
  }
}
