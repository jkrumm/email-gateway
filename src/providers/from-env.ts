import { gmailImapConfigsFromEnv, imapConfigsFromEnv } from './imap/config'
import { createImapProvider } from './imap/provider'
import type { MailProvider } from './port'

let cachedProviders: MailProvider[] | null = null

// Builds (once per process) every MailProvider the env configures — one per
// IMAP account (each Proton address via Bridge, each Gmail account via app
// password), only for the slots whose env vars are set. Shared by the sync tick and every job handler
// that re-fetches a message body, so a provider (and the IMAP session pool it
// owns) is constructed once, not once per job.
export function configuredProviders(): MailProvider[] {
  if (cachedProviders) return cachedProviders

  const providers: MailProvider[] = []

  for (const config of imapConfigsFromEnv()) {
    providers.push(createImapProvider(config, { id: 'proton', account: config.user }))
  }
  for (const config of gmailImapConfigsFromEnv()) {
    providers.push(createImapProvider(config, { id: 'gmail', account: config.user }))
  }

  return (cachedProviders = providers)
}

// Resolves the provider a stored account id ("<providerId>:<account>") names.
// Message locations and account rows only ever carry ids this same accountId
// scheme produced (src/sync/ingest.ts), so a miss here means the env changed
// since that row was written, not a bug in the lookup.
export function providerForAccountId(accountId: string): MailProvider | null {
  return (
    configuredProviders().find((provider) => `${provider.id}:${provider.account}` === accountId) ??
    null
  )
}
