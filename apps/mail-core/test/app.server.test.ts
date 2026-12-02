/** The read API through `handle`, on a real Postgres filled by the sync from a fake IMAP server. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.ts'
import { createBlobStore } from '../src/attachments/blobs.ts'
import { createAttachmentFiles } from '../src/attachments/files.ts'
import type { AccountConfig } from '../src/env.ts'
import { createLiveMail } from '../src/read/live.ts'
import { registerAccounts, runPass } from '../src/sync/scheduler.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, type TestDb } from './support/database.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

const token = 'r'.repeat(40)
const byNumber = (a: number, b: number) => a - b
const account: AccountConfig = {
  provider: 'proton',
  address: 'owner@example.com',
  password: 'x',
  host: 'localhost',
  port: 1143,
  tls: 'starttls',
  tlsInsecure: true,
  tlsCert: undefined,
}

const blobDir = mkdtempSync(join(tmpdir(), 'mail-core-app-'))
let db: TestDb
let call: (path: string, as?: string | null) => Promise<Response>
let app: ReturnType<typeof createApp>
let ids: { statement: number; reply: number }

beforeAll(async () => {
  db = await migratedDatabase()
  const imap = new FakeImap().folder('INBOX').folder('Labels/Bank')
  const statement = fakeMessage({
    messageId: 'statement@example.com',
    subject: 'Your statement',
    fromAddr: 'bank@example.com',
    attachments: [
      {
        ordinal: 1,
        part: '2',
        filename: 'statement.pdf',
        contentType: 'application/pdf',
        size: 1200,
        inline: false,
      },
    ],
    source:
      'From: bank@example.com\r\nSubject: Your statement\r\nContent-Type: text/plain\r\n\r\nThe quokka ledger is attached.\r\n',
  })
  imap.add('INBOX', statement)
  imap.add('Labels/Bank', statement)
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'reply@example.com',
      inReplyTo: 'statement@example.com',
      subject: 'Re: Your statement',
    }),
  )
  await registerAccounts(db.sql, [account])
  await runPass(
    {
      sql: db.sql,
      accounts: [account],
      connect: imap.connect,
      intervalMs: 60_000,
      classifyWindowDays: 30,
      log: () => {},
      onHealth: () => {},
      now: () => new Date('2026-12-02T12:00:00Z').getTime(),
    },
    account,
  )
  const rows = await db.sql<
    { id: number; message_id: string }[]
  >`SELECT id, message_id FROM messages`
  const byMid = Object.fromEntries(rows.map((row) => [row.message_id, row.id]))
  ids = { statement: byMid['statement@example.com']!, reply: byMid['reply@example.com']! }
  app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${token}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: {
      sql: db.sql,
      live: createLiveMail([account], imap.connect),
      files: createAttachmentFiles({
        sql: db.sql,
        live: createLiveMail([account], imap.connect),
        blobs: createBlobStore(blobDir),
      }),
      exportOne: undefined,
    },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap }),
  })
  call = (path, as = token) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: as === null ? {} : { authorization: `Bearer ${as}` },
      }),
    )
}, 60_000)
afterAll(async () => db.stop())

test.each(['/accounts', '/search?q=quokka', `/messages/1`, '/topics', '/openapi.json'])(
  '%s needs a token',
  async (path) => {
    const response = await call(path, null)
    expect(response.status).toBe(401)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
  },
)

test('no route answers anything but GET, except the export of one attachment to the documents inbox', async () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    for (const path of ['/accounts', `/messages/${ids.statement}`, '/search']) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: { authorization: `Bearer ${token}` },
        }),
      )
      expect(response.status).toBe(404)
    }
  }
})

test('accounts report the stored count per mailbox', async () => {
  const body = (await (await call('/accounts')).json()) as {
    accounts: {
      address: string
      messages: number
      mailboxes: { path: string; stored: number; providerCount: number }[]
    }[]
  }
  expect(body.accounts[0]?.messages).toBe(2)
  expect(body.accounts[0]?.mailboxes).toEqual([
    expect.objectContaining({ path: 'INBOX', stored: 2, providerCount: 2 }),
    expect.objectContaining({ path: 'Labels/Bank', stored: 1, providerCount: 1 }),
  ])
})

test('search finds a body word and filters by label, sender and attachment', async () => {
  const found = (await (await call('/search?q=quokka')).json()) as {
    total: number
    messages: { id: number; labels: string[] }[]
  }
  expect(found.total).toBe(1)
  expect(found.messages[0]?.id).toBe(ids.statement)
  expect(found.messages[0]?.labels).toEqual(['INBOX', 'Labels/Bank'])
  const byLabel = (await (await call('/search?label=labels/bank')).json()) as { total: number }
  expect(byLabel.total).toBe(1)
  const withFile = (await (await call('/search?hasAttachment=true&from=bank')).json()) as {
    total: number
  }
  expect(withFile.total).toBe(1)
  const dated = (await (await call('/search?after=2026-12-01&before=2026-12-03')).json()) as {
    total: number
  }
  expect(dated.total).toBe(0)
  expect((await call('/search?after=yesterday')).status).toBe(422)
})

test('a message carries its body as untrusted, its attachments and its thread', async () => {
  const message = (await (await call(`/messages/${ids.statement}`)).json()) as {
    body: { untrusted: boolean; text: string; html: string | null }
    attachments: { filename: string }[]
    threadId: number
  }
  expect(message.body.untrusted).toBe(true)
  expect(message.body.text).toContain('quokka ledger')
  expect(message.attachments.map((attachment) => attachment.filename)).toEqual(['statement.pdf'])
  const thread = (await (await call(`/threads/${message.threadId}`)).json()) as {
    messages: { id: number }[]
  }
  expect(thread.messages.map((entry) => entry.id).toSorted(byNumber)).toEqual(
    [ids.statement, ids.reply].toSorted(byNumber),
  )
  expect((await call('/messages/999999')).status).toBe(404)
  expect((await call('/threads/999999')).status).toBe(404)
  expect((await call('/messages/abc')).status).toBe(422)
})

test('raw source and an attachment come from the provider on demand', async () => {
  const raw = await call(`/messages/${ids.statement}/raw`)
  expect(raw.status).toBe(200)
  expect(raw.headers.get('content-type')).toBe('message/rfc822')
  expect(await raw.text()).toContain('quokka ledger')
  const list = (await (await call(`/messages/${ids.statement}/attachments`)).json()) as {
    attachments: unknown[]
  }
  expect(list.attachments).toHaveLength(1)
  const file = await call(`/messages/${ids.statement}/attachments/1`)
  expect(file.status).toBe(200)
  expect(file.headers.get('content-disposition')).toBe('attachment; filename="statement.pdf"')
  expect(await file.text()).toBe('part 2')
  expect((await call(`/messages/${ids.statement}/attachments/9`)).status).toBe(404)
})

test('topics list and a missing topic', async () => {
  const topics = (await (await call('/topics')).json()) as { topics: unknown[] }
  expect(topics.topics).toEqual([])
  expect((await call('/topics/1')).status).toBe(404)
})
