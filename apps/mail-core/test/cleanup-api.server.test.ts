/** The cleanup on a Gmail account read only through the API (no app password): the writer answers with labels, on a fake Google. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { until } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createApp } from '../src/app.ts'
import type { AttachmentFiles } from '../src/attachments/files.ts'
import type { AccountConfig, GoogleConfig } from '../src/env.ts'
import { createGoogleAuth } from '../src/google/auth.ts'
import { createLiveMail } from '../src/read/live.ts'
import { createGmailApi } from '../src/sync/gmail/api.ts'
import { createGmailTransport } from '../src/sync/gmail/transport.ts'
import { registerAccounts, runPass, type SyncDeps } from '../src/sync/scheduler.ts'
import { createMailWriter } from '../src/write/mail-writer.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, type TestDb } from './support/database.ts'
import { FakeGoogle, rawMail, type FakeMail } from './support/fake-google.ts'
import { FakeImap } from './support/fake-imap.ts'

const agent = 'a'.repeat(40)
const session = 's'.repeat(40)
const NOW = new Date('2026-12-02T12:00:00Z').getTime()
const config: GoogleConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUrl: 'https://mail.example.test/oauth/google/callback',
  tokenKey: Buffer.alloc(32, 7),
  account: 'owner@example.org',
}
const ACCOUNT_ID = 'gmail:owner@example.org'
const account: AccountConfig = {
  provider: 'gmail',
  address: 'owner@example.org',
  password: undefined,
  host: 'imap.example.org',
  port: 993,
  tls: 'implicit',
  tlsInsecure: false,
  tlsCert: undefined,
}
const NEWS = 'news@newsletter.example'
const OTHER = 'other@shop.example'
const noFiles: AttachmentFiles = { fetch: async () => ({ kind: 'not_found' }), pathOf: () => '' }

let db: TestDb
let google: FakeGoogle
let app: ReturnType<typeof createApp>
let deps: SyncDeps
let counter = 0

function add(from: string, labels: string[], subject: string): FakeMail {
  counter += 1
  const mail: FakeMail = {
    id: (0x1000 + counter).toString(16),
    threadId: (0x1000 + counter).toString(16),
    labelIds: labels,
    internalDate: Date.parse('2026-11-30T10:00:00Z'),
    raw: rawMail({ subject, messageId: `m${counter}@example.com`, from }),
  }
  google.add(mail)
  return mail
}

const call = (path: string, as: string = agent, method?: string, body?: unknown) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        authorization: `Bearer ${as}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
const json = async <T>(response: Response) => (await response.json()) as T

type Batch = {
  id: number
  status: string
  count: number
  trashed: number
  failed: number
  error: string | null
}
const propose = async (key: string) =>
  json<Batch>(
    await call('/cleanup/proposals', agent, 'POST', {
      account: account.address,
      kind: 'sender',
      key,
      action: 'trash',
    }),
  )
const execute = async (id: number) => {
  expect((await call(`/cleanup/batches/${id}/execute`, session, 'POST')).status).toBe(202)
  return until(async () => {
    const batch = await json<Batch>(await call(`/cleanup/batches/${id}`))
    return batch.status === 'running' ? undefined : batch
  }, `batch ${id} to finish`)
}
const pass = () => runPass(deps, account)
const labelsOf = (mail: FakeMail) => mail.labelIds.toSorted()
const fromSender = (sender: string) =>
  [...google.mails.values()].filter((mail) => mail.raw.includes(`<${sender}>`))

beforeAll(async () => {
  db = await migratedDatabase()
  google = new FakeGoogle()
  const auth = createGoogleAuth({
    sql: db.sql,
    config,
    accountId: ACCOUNT_ID,
    fetch: google.fetch,
    now: () => NOW,
  })
  const api = createGmailApi({
    accessToken: (fresh) => auth.accessToken(fresh),
    fetch: google.fetch,
  })
  const imap = new FakeImap()
  const gmail = { accountId: ACCOUNT_ID, api }
  deps = {
    sql: db.sql,
    accounts: [account],
    connect: imap.connect,
    gmail: createGmailTransport({ sql: db.sql, auth, api }),
    writer: createMailWriter({ imap: imap.writer, gmail }),
    intervalMs: 60_000,
    classifyWindowDays: 30,
    log: () => {},
    onHealth: () => {},
    now: () => NOW,
  }
  for (let n = 1; n <= 4; n += 1) add(NEWS, ['INBOX', 'UNREAD'], `Issue ${n}`)
  add(NEWS, ['TRASH'], 'Old trash issue')
  add(OTHER, ['INBOX'], 'Sale 1')
  add(OTHER, ['INBOX', 'Label_1'], 'Sale 2')
  await registerAccounts(db.sql, [account])
  const state = new URL(auth.authorizeUrl()).searchParams.get('state')!
  expect(await auth.complete({ code: 'abc', state, error: undefined })).toEqual({ ok: true })
  await pass()
  app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${agent},session:${session}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: {
      sql: db.sql,
      live: createLiveMail([account], imap.connect, { accountId: ACCOUNT_ID, api }),
      files: noFiles,
      exportOne: undefined,
    },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap, gmail }),
  })
}, 60_000)
afterAll(async () => db.stop())

type ReportRows = { rows: { key: string; messages: number }[] }
const report = async () =>
  json<ReportRows>(await call(`/cleanup/report?account=${account.address}`))

test('the report lists API rows and leaves out what is labelled TRASH', async () => {
  const { rows } = await report()
  expect(rows.map((row) => [row.key, row.messages])).toEqual([
    [NEWS, 4],
    [OTHER, 2],
  ])
})

test('a batch for an API-only account moves exactly the previewed messages to TRASH, one audit row each', async () => {
  const batch = await propose(NEWS)
  expect(batch).toMatchObject({ status: 'proposed', count: 4 })
  const [stored] = await db.sql<{ ids: number[] }[]>`
    SELECT message_ids AS ids FROM cleanup_batches WHERE id = ${batch.id}
  `
  const previewed = fromSender(NEWS).filter((mail) => mail.labelIds.includes('INBOX'))
  expect(previewed).toHaveLength(4)
  // Mail that arrives after the preview is not part of it.
  const late = add(NEWS, ['INBOX', 'UNREAD'], 'Issue 5 (after the preview)')
  await pass()

  expect(await execute(batch.id)).toMatchObject({
    status: 'executed',
    trashed: 4,
    failed: 0,
    error: null,
  })
  expect(google.modifications).toHaveLength(1)
  expect(google.modifications[0]!.ids.toSorted()).toEqual(
    previewed.map((mail) => mail.id).toSorted(),
  )
  expect(google.modifications[0]).toMatchObject({ addLabelIds: ['TRASH'], removeLabelIds: [] })
  expect(previewed.every((mail) => mail.labelIds.includes('TRASH'))).toBe(true)
  expect(labelsOf(late)).toEqual(['INBOX', 'UNREAD'])

  const audits = await db.sql<{ message_id: number; actor: string }[]>`
    SELECT message_id, actor FROM audit WHERE action = 'trash' ORDER BY message_id
  `
  expect(audits.map((row) => row.message_id)).toEqual(stored!.ids.toSorted((a, b) => a - b))
  expect(new Set(audits.map((row) => row.actor))).toEqual(new Set(['owner']))
  const [mirrored] = await db.sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM message_labels
    WHERE label = 'TRASH' AND message_id = ANY(${db.sql.array(stored!.ids)}::int[])
  `
  expect(mirrored!.n).toBe(4)

  // The next pass reads the same labels back, and the report counts only the late issue.
  await pass()
  const { rows } = await report()
  expect(rows.find((row) => row.key === NEWS)?.messages).toBe(1)
})

test('a refused call leaves the labels alone, audits each message as failed, and the sender can be proposed again', async () => {
  google.failModify = 403
  const refused = await propose(OTHER)
  expect(await execute(refused.id)).toMatchObject({
    status: 'failed',
    trashed: 0,
    failed: 2,
    error: 'forbidden',
  })
  expect(await db.sql`SELECT 1 FROM audit WHERE action = 'trash_failed'`).toHaveLength(2)
  expect(fromSender(OTHER).some((mail) => mail.labelIds.includes('TRASH'))).toBe(false)
  google.failModify = null
  const again = await propose(OTHER)
  expect(await execute(again.id)).toMatchObject({ status: 'executed', trashed: 2, failed: 0 })
})

test('the archive rule takes the INBOX label off an API row, once', async () => {
  const { rules } = await json<{ rules: { id: number; key: string }[] }>(
    await call('/cleanup/rules'),
  )
  const rule = rules.find((entry) => entry.key === NEWS)!
  const patched = await call(`/cleanup/rules/${rule.id}`, session, 'PATCH', { archive: true })
  expect(patched.status).toBe(200)
  const before = google.modifications.length
  await pass()
  expect(google.modifications).toHaveLength(before + 1)
  expect(google.modifications.at(-1)).toMatchObject({ addLabelIds: [], removeLabelIds: ['INBOX'] })
  const late = fromSender(NEWS).find((mail) => mail.raw.includes('after the preview'))!
  expect(labelsOf(late)).toEqual(['UNREAD'])
  expect(await db.sql`SELECT 1 FROM audit WHERE action = 'archive'`).toHaveLength(1)
  await pass()
  expect(google.modifications).toHaveLength(before + 1)
})

test('without a Gmail credential for the account the writer fails every id and sends nothing', async () => {
  const writer = createMailWriter({ imap: new FakeImap().writer })
  expect(await writer.trashByApi(account, ['1a'])).toEqual({
    moved: [],
    failed: ['1a'],
    reason: 'gmail_api_not_configured',
  })
})
