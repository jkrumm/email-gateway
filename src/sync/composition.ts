import { accountsRepo as defaultAccounts, messagesRepo as defaultMessages } from '../db/mail-index'
import type { AccountsRepo } from '../db/accounts'
import type { MessagesRepo } from '../db/messages'
import { configuredProviders as defaultConfiguredProviders } from '../providers/from-env'
import { gmailImapConfigsFromEnv, imapConfigsFromEnv } from '../providers/imap/config'
import { env } from '../env'
import { accountIdFor, ingestMailbox } from './ingest'
import { resolveMailboxes } from './mailboxes'
import type { MailProvider } from '../providers/port'
import type { JobHandler } from '../jobs/runner'
import { log } from '../telemetry/log'
import { errorName } from '../telemetry/otel-format'

// The mailbox list each provider kind is configured with — one provider's list
// must never be applied to the other. Proton accounts share IMAP_MAILBOXES
// (env.ts default "*"), Gmail accounts GMAIL_IMAP_MAILBOXES. "*" stays
// unexpanded here; mailboxesFor expands it against the server. Exported as an
// injectable default so tests can supply a fixed list per provider without
// depending on real IMAP env.
export function defaultMailboxesFor(
  provider: MailProvider,
  configs: { proton?: string[]; gmail?: string[] } = {
    proton: imapConfigsFromEnv()[0]?.mailboxes,
    gmail: gmailImapConfigsFromEnv()[0]?.mailboxes,
  },
): string[] {
  if (provider.id === 'proton') return configs.proton ?? []
  if (provider.id === 'gmail') return configs.gmail ?? []
  return []
}

// What one account actually syncs this tick: its configured list with "*"
// discovered from the server (a new Bridge folder joins on the next tick).
export function mailboxesToIngest(provider: MailProvider): Promise<string[]> {
  return resolveMailboxes(provider, defaultMailboxesFor(provider))
}

export interface SyncTickResult {
  new: number
  errors: string[]
}

// Composition root for one sync tick, replacing src/sync/index.ts's
// createSyncRunner: envelope-only ingest of every configured provider's
// mailboxes through the port (docs/architecture.md §Provider port). One
// provider's or mailbox's failure never aborts another's — ingestMailbox
// already isolates per-mailbox failures; the loop here isolates per-provider.
export async function runSyncTick({
  accounts = defaultAccounts,
  messages = defaultMessages,
  providers = defaultConfiguredProviders(),
  mailboxesFor = mailboxesToIngest,
  enqueueClassify = () => {},
  backfillSince,
}: {
  accounts?: AccountsRepo
  messages?: MessagesRepo
  providers?: MailProvider[]
  mailboxesFor?: (provider: MailProvider) => string[] | Promise<string[]>
  enqueueClassify?: (key: string) => void
  // Oldest mail a mailbox's backfill still ingests (src/sync/ingest.ts).
  backfillSince?: Date
} = {}): Promise<SyncTickResult> {
  let newCount = 0
  const errors: string[] = []

  for (const provider of providers) {
    // Own try/catch per provider: ingestMailbox only isolates failures
    // INSIDE its own try block, which starts after accountIdFor/
    // accounts.upsertAccount already ran. A throw from mailboxesFor(provider)
    // (this loop's own header) or from ingestMailbox's pre-try setup would
    // otherwise escape both loops and abort the whole tick, silently
    // skipping every remaining provider/mailbox — the opposite of this
    // function's documented per-provider/per-mailbox isolation guarantee.
    try {
      for (const mailbox of await mailboxesFor(provider)) {
        const result = await ingestMailbox({
          provider,
          mailbox,
          accounts,
          messages,
          enqueueClassify,
          backfillSince,
        })
        newCount += result.new
        errors.push(...result.errors)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`${accountIdFor(provider)}: ${message}`)
      // Mailbox discovery failed before any ingest ran, so the account may
      // have no row yet: make the failure visible on /api/stats.
      const accountId = accountIdFor(provider)
      accounts.upsertAccount({ id: accountId, provider: provider.id, address: provider.account })
      accounts.recordError(accountId, message, new Date().toISOString())
      log.error('[sync] provider failed', {
        provider: provider.id,
        error: errorName(error),
      })
    }
  }

  return { new: newCount, errors }
}

// The `sync_tick` job handler (docs/architecture.md §Jobs): the job's own
// claim is the "two containers never sync at once" lease, replacing
// src/sync/index.ts's in-memory `syncing` flag. A fixed subjectKey ("tick")
// at the enqueue site (src/jobs/register.ts) is the intended one-at-a-time
// marker; nothing here enforces it beyond that the runner only ever claims
// (and thus runs) one pending job at a time.
export function createSyncTickHandler({
  enqueueClassify,
}: {
  enqueueClassify?: (key: string) => void
} = {}): JobHandler {
  return async () => {
    const backfillSince = new Date(Date.now() - env.IMAP_BACKFILL_DAYS * 24 * 60 * 60 * 1000)
    const result = await runSyncTick({ enqueueClassify, backfillSince })
    // Count only: the error strings embed folder paths and account ids. The
    // per-mailbox detail is the role-based imap.sync span / sync.tick event.
    if (result.errors.length > 0) {
      log.error(`sync_tick completed with ${result.errors.length} error(s)`)
    }
  }
}
