import type { Mailbox, MailProvider, ProviderId } from '../providers/port'

// The value that asks a provider's mailbox list to be discovered (IMAP_MAILBOXES=*).
export const DISCOVER_MAILBOXES = '*'

// Proton (Bridge) lists Labels/* and All Mail next to the real folders. Both
// repeat messages that also live in a folder, and a message key is per
// mailbox, so ingesting them would store every labelled message twice. Starred
// is a flag view of the same kind. Drafts and Trash are not mail to read.
const PROTON_EXCLUDED_SPECIAL_USE = new Set(['\\All', '\\Flagged', '\\Drafts', '\\Trash'])
const PROTON_EXCLUDED_NAMES = new Set(['all mail', 'starred', 'drafts', 'trash'])

function isProtonFolder(mailbox: Mailbox): boolean {
  if (mailbox.noSelect) return false
  const path = mailbox.path
  if (path === 'Folders' || path === 'Labels' || path.startsWith('Labels/')) return false
  if (mailbox.specialUse && PROTON_EXCLUDED_SPECIAL_USE.has(mailbox.specialUse)) return false
  // Bridge names these even when it sends no special-use attribute.
  return !PROTON_EXCLUDED_NAMES.has(path.toLowerCase())
}

// Which mailboxes a "*" expands to, from what the server lists.
//   proton: every folder Bridge lists (INBOX first) except the ones above.
//   gmail:  the \All mailbox alone, found by its special-use flag: its path is
//           localized ("[Gmail]/All Mail", "[Gmail]/Alle Nachrichten", ...) and
//           it holds every message, so any other folder would only repeat rows.
export function discoverMailboxes(providerId: ProviderId, listed: Mailbox[]): string[] {
  if (providerId === 'gmail') {
    const all = listed.find((mailbox) => mailbox.specialUse === '\\All' && !mailbox.noSelect)
    if (!all) throw new Error('gmail lists no \\All mailbox to ingest')
    return [all.path]
  }

  const paths = listed.filter(isProtonFolder).map((mailbox) => mailbox.path)
  return paths.toSorted(
    (a, b) => Number(b === 'INBOX') - Number(a === 'INBOX') || a.localeCompare(b),
  )
}

// A configured list with "*" expanded; explicit names pass through as given
// (and are kept after the discovered ones when both are mixed).
export async function resolveMailboxes(
  provider: Pick<MailProvider, 'id' | 'listMailboxes'>,
  configured: string[],
): Promise<string[]> {
  if (!configured.includes(DISCOVER_MAILBOXES)) return configured
  const discovered = discoverMailboxes(provider.id, await provider.listMailboxes())
  const explicit = configured.filter((mailbox) => mailbox !== DISCOVER_MAILBOXES)
  return [...new Set([...discovered, ...explicit])]
}
