import { describe, expect, test } from 'bun:test'
import type { Mailbox } from '../providers/port'
import { discoverMailboxes, resolveMailboxes } from './mailboxes'

const mailbox = (path: string, specialUse?: string, noSelect = false): Mailbox => ({
  path,
  name: path.split('/').at(-1) ?? path,
  delimiter: '/',
  specialUse,
  noSelect,
})

// What Bridge lists for one address.
const bridge: Mailbox[] = [
  mailbox('All Mail', '\\All'),
  mailbox('Archive', '\\Archive'),
  mailbox('Drafts', '\\Drafts'),
  mailbox('Folders', undefined, true),
  mailbox('Folders/Clients'),
  mailbox('Folders/Taxes'),
  mailbox('INBOX'),
  mailbox('Labels', undefined, true),
  mailbox('Labels/Important'),
  mailbox('Sent', '\\Sent'),
  mailbox('Spam', '\\Junk'),
  mailbox('Starred', '\\Flagged'),
  mailbox('Trash', '\\Trash'),
]

describe('discoverMailboxes', () => {
  test('proton: the folders Bridge lists, INBOX first, never Labels/*, All Mail or the repeat views', () => {
    expect(discoverMailboxes('proton', bridge)).toEqual([
      'INBOX',
      'Archive',
      'Folders/Clients',
      'Folders/Taxes',
      'Sent',
      'Spam',
    ])
  })

  test('proton: All Mail and Starred are excluded by name when Bridge sends no special-use flag', () => {
    const bare = [mailbox('INBOX'), mailbox('All Mail'), mailbox('Starred'), mailbox('Sent')]
    expect(discoverMailboxes('proton', bare)).toEqual(['INBOX', 'Sent'])
  })

  test('gmail: only the \\All mailbox, picked by special-use whatever its localized name', () => {
    const german = [
      mailbox('INBOX'),
      mailbox('[Gmail]/Gesendet', '\\Sent'),
      mailbox('[Gmail]/Alle Nachrichten', '\\All'),
      mailbox('[Gmail]/Spam', '\\Junk'),
      mailbox('Receipts'),
    ]
    expect(discoverMailboxes('gmail', german)).toEqual(['[Gmail]/Alle Nachrichten'])
    const english = [mailbox('INBOX'), mailbox('[Gmail]/All Mail', '\\All')]
    expect(discoverMailboxes('gmail', english)).toEqual(['[Gmail]/All Mail'])
  })

  test('gmail: no \\All mailbox is an error, not an empty ingest', () => {
    expect(() =>
      discoverMailboxes('gmail', [mailbox('INBOX'), mailbox('[Gmail]/All Mail')]),
    ).toThrow('\\All')
  })
})

describe('resolveMailboxes', () => {
  const provider = (id: 'proton' | 'gmail', listed: Mailbox[]) => ({
    id,
    listMailboxes: async () => listed,
  })

  test('an explicit list is used as given, without listing the server', async () => {
    const failing = {
      id: 'proton' as const,
      listMailboxes: async (): Promise<Mailbox[]> => {
        throw new Error('must not list')
      },
    }
    expect(await resolveMailboxes(failing, ['INBOX', 'Spam'])).toEqual(['INBOX', 'Spam'])
  })

  test('* discovers; named extras join the discovered list once', async () => {
    expect(await resolveMailboxes(provider('proton', bridge), ['*'])).toEqual(
      await Promise.resolve(discoverMailboxes('proton', bridge)),
    )
    expect(
      await resolveMailboxes(provider('proton', bridge), ['*', 'Labels/Important', 'Sent']),
    ).toEqual([
      'INBOX',
      'Archive',
      'Folders/Clients',
      'Folders/Taxes',
      'Sent',
      'Spam',
      'Labels/Important',
    ])
  })
})
