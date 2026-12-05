/** The sync against a real Postgres and a fake IMAP server: identity, labels as a set, moves, bodies, search. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { proposeBatch } from '../src/cleanup/batches.ts'
import { buildReport } from '../src/cleanup/report.ts'
import type { AccountConfig } from '../src/env.ts'
import { searchMessages } from '../src/read/queries.ts'
import { registerAccounts, runPass, type SyncDeps } from '../src/sync/scheduler.ts'
import { migratedDatabase, truncate, type TestDb } from './support/database.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

let db: TestDb
beforeAll(async () => {
  db = await migratedDatabase()
}, 60_000)
afterAll(async () => db.stop())
beforeEach(async () => truncate(db.sql))

const proton: AccountConfig = {
  provider: 'proton',
  address: 'owner@example.com',
  password: 'x',
  host: 'localhost',
  port: 1143,
  tls: 'starttls',
  tlsInsecure: true,
  tlsCert: undefined,
}
const gmail: AccountConfig = {
  ...proton,
  provider: 'gmail',
  address: 'owner@example.org',
  tls: 'implicit',
}

function deps(imap: FakeImap, accounts: AccountConfig[] = [proton]): SyncDeps {
  return {
    sql: db.sql,
    accounts,
    connect: imap.connect,
    intervalMs: 60_000,
    classifyWindowDays: 30,
    log: () => {},
    onHealth: () => {},
    now: () => new Date('2026-12-02T12:00:00Z').getTime(),
  }
}

async function pass(imap: FakeImap, account: AccountConfig = proton) {
  await registerAccounts(db.sql, [account])
  return runPass(deps(imap, [account]), account)
}

async function rows() {
  return db.sql<{ id: number; identity: string; labels: string[]; gone: boolean }[]>`
    SELECT m.id, m.identity, m.gone_at IS NOT NULL AS gone,
      ARRAY(SELECT label FROM message_labels l WHERE l.message_id = m.id ORDER BY label) AS labels
    FROM messages m ORDER BY m.identity
  `
}

test('future dates are bounded at sync and in cleanup reports for existing rows', async () => {
  const [clock] = await db.sql<{ now: Date }[]>`SELECT now() AS now`
  const day = 24 * 60 * 60 * 1000
  const normal = new Date(clock!.now.getTime() - 5 * day)
  const legacy = new Date(clock!.now.getTime() - 90 * day)
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'future@example.com',
      fromAddr: 'future@example.com',
      date: new Date('9599-03-25T00:00:00Z'),
      listId: '<future.example.com>',
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'legacy@example.com',
      fromAddr: 'legacy@example.com',
      date: legacy,
      listId: '<legacy.example.com>',
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'normal@example.com',
      fromAddr: 'normal@example.com',
      date: normal,
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'undated@example.com',
      fromAddr: 'undated@example.com',
      date: null,
    }),
  )
  await pass(imap)
  const [future] = await db.sql<{ date: Date; first_seen_at: Date }[]>`
    SELECT date, first_seen_at FROM messages WHERE from_addr = 'future@example.com'
  `
  expect(future?.date.toISOString()).toBe(future?.first_seen_at.toISOString())
  await db.sql`
    UPDATE messages SET date = '5077-03-12', first_seen_at = ${legacy}
    WHERE from_addr = 'legacy@example.com'
  `
  const report = await buildReport(db.sql, { kind: 'sender', order: 'last', limit: 20 })
  expect(report.map((row) => row.key)).toEqual([
    'future@example.com',
    'normal@example.com',
    'legacy@example.com',
    'undated@example.com',
  ])
  expect(report.find((row) => row.key === 'legacy@example.com')).toMatchObject({
    firstDate: legacy.toISOString(),
    lastDate: legacy.toISOString(),
  })
  expect(report.find((row) => row.key === 'normal@example.com')?.lastDate).toBe(
    normal.toISOString(),
  )
  expect(report.find((row) => row.key === 'undated@example.com')?.lastDate).toBeNull()
  const recent = await buildReport(db.sql, {
    kind: 'sender',
    order: 'last',
    limit: 20,
    newSince: new Date(clock!.now.getTime() - 30 * day),
  })
  expect(recent.map((row) => row.key)).toEqual(['future@example.com'])
})

test('a forged legacy date cannot pick an older unsubscribe link for a cleanup batch', async () => {
  const [clock] = await db.sql<{ now: Date }[]>`SELECT now() AS now`
  const day = 24 * 60 * 60 * 1000
  const imap = new FakeImap().folder('INBOX')
  for (const [id, age] of [
    ['old', 10],
    ['new', 2],
  ] as const) {
    imap.add(
      'INBOX',
      fakeMessage({
        messageId: `${id}@list.example`,
        fromAddr: 'list@example.com',
        subject: id,
        date: new Date(clock!.now.getTime() - age * day),
        listUnsubscribe: `<https://list.example/${id}>`,
        listUnsubscribePost: true,
      }),
    )
  }
  await pass(imap)
  await db.sql`UPDATE messages SET date = '5077-03-12', first_seen_at = ${new Date(clock!.now.getTime() - 9 * day)} WHERE subject = 'old'`
  const [report] = await buildReport(db.sql, { kind: 'sender', order: 'last', limit: 20 })
  expect(report?.sampleSubjects[0]).toBe('new')
  const result = await proposeBatch(db.sql, {
    account: proton.address,
    kind: 'sender',
    key: 'list@example.com',
    action: 'unsubscribe',
    actor: 'agent',
  })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error('batch proposal failed')
  const [chosen] = await db.sql<{ subject: string }[]>`
    SELECT m.subject FROM cleanup_batches b JOIN messages m ON m.id = b.unsubscribe_message WHERE b.id = ${result.batch.id}
  `
  expect(chosen?.subject).toBe('new')
  await db.sql`UPDATE messages SET list_unsubscribe = '<mailto:old@list.example>', list_unsubscribe_post = false WHERE subject = 'old'`
  const [offer] = await buildReport(db.sql, { kind: 'sender', order: 'last', limit: 20 })
  expect(offer?.unsubscribe).toBe('one_click')
})

test('a Proton message in two label folders is one row with both labels; a move changes the set, not the row', async () => {
  const imap = new FakeImap()
    .folder('INBOX')
    .folder('Archive', '\\Archive')
    .folder('Labels/Bank')
    .folder('Labels/Tax')
  const message = fakeMessage({ messageId: 'one@example.com' })
  const inboxUid = imap.add('INBOX', message)
  imap.add('Labels/Bank', message)
  imap.add('Labels/Tax', message)
  await pass(imap)
  const [first, ...rest] = await rows()
  expect(rest).toEqual([])
  expect(first?.labels).toEqual(['INBOX', 'Labels/Bank', 'Labels/Tax'])

  imap.move('INBOX', inboxUid, 'Archive')
  await pass(imap)
  const after = await rows()
  expect(after).toHaveLength(1)
  expect(after[0]?.id).toBe(first!.id)
  expect(after[0]?.labels).toEqual(['Archive', 'Labels/Bank', 'Labels/Tax'])
  expect(after[0]?.gone).toBe(false)
})

test('All Mail and Starred are not synced; mailbox counts match the server', async () => {
  const imap = new FakeImap()
    .folder('INBOX')
    .folder('All Mail', '\\All')
    .folder('Starred', '\\Flagged')
    .folder('Sent', '\\Sent')
  imap.add('INBOX', fakeMessage({ messageId: 'a@example.com' }))
  imap.add('INBOX', fakeMessage({ messageId: 'b@example.com' }))
  imap.add('Sent', fakeMessage({ messageId: 'c@example.com' }))
  imap.add('All Mail', fakeMessage({ messageId: 'a@example.com' }))
  await pass(imap)
  const boxes = await db.sql<{ path: string; provider_count: number; stored: number }[]>`
    SELECT b.path, b.provider_count, (SELECT count(*) FROM locations l WHERE l.mailbox = b.path) AS stored
    FROM mailboxes b ORDER BY b.path
  `
  expect([...boxes]).toEqual([
    { path: 'INBOX', provider_count: 2, stored: 2 },
    { path: 'Sent', provider_count: 1, stored: 1 },
  ])
})

test('a word that occurs only in a body finds the message once bodies are fetched', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'body@example.com',
      subject: 'Monthly statement',
      source:
        'From: bank@example.com\r\nSubject: Monthly statement\r\nContent-Type: text/plain\r\n\r\nYour zebrafinch balance is ready.\r\n',
    }),
  )
  imap.add('INBOX', fakeMessage({ messageId: 'other@example.com', subject: 'Other' }))
  await pass(imap)
  const found = await searchMessages(db.sql, { q: 'zebrafinch', limit: 10, offset: 0 })
  expect(found.total).toBe(1)
  expect(found.messages[0]?.subject).toBe('Monthly statement')
  expect(found.messages[0]?.snippet).toContain('«zebrafinch»')
  expect(
    (await searchMessages(db.sql, { q: 'statement', from: 'sender@', limit: 10, offset: 0 })).total,
  ).toBe(1)
})

test('a message deleted on the provider is hidden; a changed UIDVALIDITY keeps the rows', async () => {
  const imap = new FakeImap().folder('INBOX')
  const uid = imap.add('INBOX', fakeMessage({ messageId: 'gone@example.com' }))
  imap.add('INBOX', fakeMessage({ messageId: 'stays@example.com' }))
  await pass(imap)
  const before = await rows()

  imap.resetUidValidity('INBOX')
  await pass(imap)
  expect((await rows()).map((row) => row.id)).toEqual(before.map((row) => row.id))
  expect(await db.sql`SELECT 1 FROM locations`).toHaveLength(2)

  imap.remove('INBOX', [...imap.folders.get('INBOX')!.messages.keys()][0] ?? uid)
  await pass(imap)
  expect((await rows()).map((row) => row.gone)).toEqual([true, false])
  expect((await searchMessages(db.sql, { limit: 10, offset: 0 })).total).toBe(1)
})

test('without a query the snippet is the body start with whitespace collapsed', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'snip@example.com',
      source:
        'Subject: s\r\nContent-Type: text/plain\r\n\r\nthis is   a\r\n\r\ntest of snippets\r\n',
    }),
  )
  await pass(imap)
  const found = await searchMessages(db.sql, { limit: 10, offset: 0 })
  expect(found.messages[0]?.snippet).toBe('this is a test of snippets ')
})

test('a message whose location went in a failed pass is marked gone by the next one', async () => {
  const imap = new FakeImap().folder('INBOX').folder('Archive')
  const uid = imap.add('INBOX', fakeMessage({ messageId: 'lost@example.com' }))
  await pass(imap)
  imap.remove('INBOX', uid)
  // The next folder fails after INBOX's location was deleted.
  const failing = new FakeImap().folder('INBOX').folder('Archive')
  const session = failing.session()
  const broken: FakeImap['connect'] = async () => ({
    ...session,
    open: async (path) => {
      if (path === 'Archive') throw new Error('connection lost')
      return session.open(path)
    },
  })
  const failed = await runPass({ ...deps(imap), connect: broken }, proton).then(
    () => null,
    (error: unknown) => error,
  )
  expect(failed).toBeInstanceOf(Error)
  // The pass records its own failure: whatever ran it, the account never keeps reading ok.
  const [account] = await db.sql<{ status: string; last_error: string }[]>`
    SELECT status, last_error FROM accounts WHERE id = 'proton:owner@example.com'
  `
  expect(account).toEqual({ status: 'error', last_error: 'Error' })
  expect((await rows())[0]?.gone).toBe(false)
  await pass(imap)
  expect([...(await rows())]).toEqual([expect.objectContaining({ gone: true, labels: [] })])
})

test('Gmail: one row per X-GM-MSGID, labels from X-GM-LABELS, threads from X-GM-THRID, label changes by CONDSTORE', async () => {
  const imap = new FakeImap()
    .folder('[Gmail]/All Mail', '\\All')
    .folder('[Gmail]/Spam', '\\Junk')
    .folder('INBOX')
  imap.gmail = true
  const uid = imap.add(
    '[Gmail]/All Mail',
    fakeMessage({ gmailMessageId: '111', gmailThreadId: '900', gmailLabels: ['\\Inbox', 'Bank'] }),
  )
  imap.add(
    '[Gmail]/All Mail',
    fakeMessage({ gmailMessageId: '112', gmailThreadId: '900', gmailLabels: ['\\Sent'] }),
  )
  await pass(imap, gmail)
  const first = await rows()
  expect(first.map((row) => row.labels)).toEqual([['Bank', '\\Inbox'], ['\\Sent']])
  const threads = await db.sql<{ thread_id: number }[]>`SELECT DISTINCT thread_id FROM messages`
  expect(threads).toHaveLength(1)

  imap.relabel('[Gmail]/All Mail', uid, ['Bank', 'Tax'])
  await pass(imap, gmail)
  const after = await rows()
  expect(after[0]?.labels).toEqual(['Bank', 'Tax'])
  expect(after[0]?.id).toBe(first[0]!.id)
  expect((await searchMessages(db.sql, { label: 'tax', limit: 10, offset: 0 })).total).toBe(1)
})

test('Proton threads join on References even when the reply arrives first', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'reply@example.com',
      inReplyTo: 'root@example.com',
      references: ['root@example.com'],
    }),
  )
  imap.add('INBOX', fakeMessage({ messageId: 'other@example.com' }))
  imap.add('INBOX', fakeMessage({ messageId: 'root@example.com' }))
  await pass(imap)
  const threads = await db.sql<{ message_id: string; thread_id: number }[]>`
    SELECT message_id, thread_id FROM messages ORDER BY message_id
  `
  const byId = Object.fromEntries(threads.map((row) => [row.message_id, row.thread_id]))
  expect(byId['reply@example.com']).toBe(byId['root@example.com'])
  expect(byId['other@example.com']).not.toBe(byId['root@example.com'])
})

test('only mail of the classification window is queued; headers past the budget wait for the next pass', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({ messageId: 'old@example.com', date: new Date('2024-01-01T00:00:00Z') }),
  )
  imap.add(
    'INBOX',
    fakeMessage({ messageId: 'new@example.com', date: new Date('2026-11-30T00:00:00Z') }),
  )
  await pass(imap)
  const queued = await db.sql<{ message_id: string }[]>`
    SELECT m.message_id FROM classifications c JOIN messages m ON m.id = c.message_id
  `
  expect(queued.map((row) => row.message_id)).toEqual(['new@example.com'])
  const [account] = await db.sql<
    { status: string; headers_complete_at: Date | null; bodies_complete_at: Date | null }[]
  >`
    SELECT status, headers_complete_at, bodies_complete_at FROM accounts
  `
  expect(account?.status).toBe('ok')
  expect(account?.headers_complete_at).not.toBeNull()
  expect(account?.bodies_complete_at).not.toBeNull()
})
