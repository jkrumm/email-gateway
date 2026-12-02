/**
 * What the API reads from the provider at request time: a message's full source and one attachment. Nothing of either
 * is stored. A fetch opens its own connection with EXAMINE, so it never races the sync's.
 */
import type { AccountConfig } from '../env.ts'
import { accountId } from '../env.ts'
import type { Download, ImapConnect } from '../sync/imap.ts'
import type { Location } from './queries.ts'

export interface LiveMail {
  source(location: Location): Promise<Uint8Array | null>
  attachment(location: Location, part: string): Promise<Download | null>
}

export function createLiveMail(accounts: readonly AccountConfig[], connect: ImapConnect): LiveMail {
  const byId = new Map(accounts.map((account) => [accountId(account), account]))
  const withMailbox = async <T>(
    location: Location,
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
  return {
    async source(location) {
      return withMailbox(
        location,
        async (session) => (await session.sources([location.uid])).get(location.uid) ?? null,
      )
    },
    async attachment(location, part) {
      return withMailbox(location, (session) => session.download(location.uid, part))
    },
  }
}
