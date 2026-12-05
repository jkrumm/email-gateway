/** The cleanup API on a real Postgres filled by the sync from a fake IMAP server, writes against the fake provider. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { until } from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createApp } from '../src/app.ts'
import { runBatch } from '../src/cleanup/execute.ts'
import { listKey, mailboxSql } from '../src/cleanup/keys.ts'
import type { AttachmentFiles } from '../src/attachments/files.ts'
import { createUnsubscribe } from '../src/cleanup/unsubscribe.ts'
import type { AccountConfig } from '../src/env.ts'
import { sameGoogleAccount } from '../src/google/auth.ts'
import { createLiveMail } from '../src/read/live.ts'
import { registerAccounts, runPass } from '../src/sync/scheduler.ts'
import { createMailWriter } from '../src/write/mail-writer.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, type TestDb } from './support/database.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

const agent = 'a'.repeat(40)
const session = 's'.repeat(40)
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
const noFiles: AttachmentFiles = { fetch: async () => ({ kind: 'not_found' }), pathOf: () => '' }
const mailPorts = () => ({
  sql: db.sql,
  live: createLiveMail([account], imap.connect),
  files: noFiles,
  exportOne: undefined,
})
const NEWS = 'news@newsletter.example'
const NEWS_HEADER = '<https://newsletter.example/u/abc>, <mailto:unsub@newsletter.example>'

let db: TestDb
let imap: FakeImap
let app: ReturnType<typeof createApp>
let unsubscribeCalls: { url: string; body: unknown }[]
let counter = 0

type Call = { as?: string | null; method?: string; body?: unknown }
const call = (path: string, { as = agent, method, body }: Call = {}) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(as === null ? {} : { authorization: `Bearer ${as}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
const json = async <T>(response: Response) => (await response.json()) as T

type Row = {
  key: string
  messages: number
  unread: number
  unreadShare: number
  unsubscribe: string
  lastReplyAt: string | null
  sampleSubjects: string[]
  rule: { action: string; archive: boolean } | null
}
type Batch = {
  id: number
  status: string
  count: number
  trashed: number
  failed: number
  unsubscribe: string
  unsubscribeStatus: string | null
  sample: unknown[]
  error: string | null
}

function newsletter(subject: string, flags: string[] = []) {
  counter += 1
  return fakeMessage({
    messageId: `n${counter}@newsletter.example`,
    subject,
    fromAddr: NEWS,
    flags,
    listId: '"Weekly" <Weekly.Newsletter.example>',
    listUnsubscribe: NEWS_HEADER,
    listUnsubscribePost: true,
    date: new Date(`2026-11-${String(10 + counter).padStart(2, '0')}T10:00:00Z`),
  })
}

const sync = () =>
  runPass(
    {
      sql: db.sql,
      accounts: [account],
      connect: imap.connect,
      writer: createMailWriter({ imap: imap.writer }),
      intervalMs: 60_000,
      classifyWindowDays: 30,
      log: () => {},
      onHealth: () => {},
      now: () => new Date('2026-12-02T12:00:00Z').getTime(),
    },
    account,
  )

const inFolder = (path: string) =>
  [...imap.folders.get(path)!.messages.values()].map((message) => message.subject)

const finished = (id: number) =>
  until(async () => {
    const batch = await json<Batch>(await call(`/cleanup/batches/${id}`))
    return batch.status === 'running' ? undefined : batch
  }, `batch ${id} to finish`)

beforeAll(async () => {
  db = await migratedDatabase()
  imap = new FakeImap()
    .folder('INBOX')
    .folder('Sent', '\\Sent')
    .folder('Trash', '\\Trash')
    .folder('Archive', '\\Archive')
  for (let n = 1; n <= 5; n += 1) {
    imap.add('INBOX', newsletter(`Issue ${n}`, n <= 2 ? ['\\Seen'] : []))
  }
  for (let n = 1; n <= 3; n += 1) {
    imap.add(
      'INBOX',
      fakeMessage({
        messageId: `promo${n}@shop.example`,
        subject: `Sale ${n}`,
        fromAddr: 'promo@shop.example',
        listUnsubscribe: '<mailto:stop@shop.example>',
        date: new Date(`2026-11-0${n}T10:00:00Z`),
      }),
    )
  }
  for (let n = 1; n <= 2; n += 1) {
    imap.add(
      'INBOX',
      fakeMessage({
        messageId: `friend${n}@example.org`,
        subject: `Hi ${n}`,
        fromAddr: 'friend@example.org',
        flags: ['\\Seen'],
      }),
    )
  }
  imap.add(
    'Sent',
    fakeMessage({
      messageId: 'reply@example.com',
      subject: 'Re: Hi 1',
      fromAddr: 'owner@example.com',
      to: ['friend@example.org'],
      date: new Date('2026-11-29T09:00:00Z'),
    }),
  )
  // Already in Trash: never counted.
  imap.add('Trash', newsletter('Old trash issue'))
  await registerAccounts(db.sql, [account])
  await sync()
  unsubscribeCalls = []
  const unsubscribe = createUnsubscribe({
    resolve: async () => ['93.184.216.34'],
    fetch: (async (input: unknown, init?: RequestInit) => {
      unsubscribeCalls.push({ url: String(input), body: init?.body })
      return new Response(null, { status: 200 })
    }) as unknown as typeof fetch,
  })
  app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${agent},session:${session}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: mailPorts(),
    cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap, unsubscribe }),
  })
}, 60_000)
afterAll(async () => db.stop())

test('the report ranks senders with volume, unread share, last reply and unsubscribe offer', async () => {
  const { rows } = await json<{ rows: Row[] }>(
    await call('/cleanup/report?account=owner@example.com'),
  )
  expect(rows.map((row) => [row.key, row.messages])).toEqual([
    [NEWS, 5],
    ['promo@shop.example', 3],
    ['friend@example.org', 2],
  ])
  const [news, promo, friend] = rows
  expect(news).toMatchObject({
    unread: 3,
    unreadShare: 0.6,
    unsubscribe: 'one_click',
    lastReplyAt: null,
    rule: null,
  })
  expect(news?.sampleSubjects).toHaveLength(3)
  expect(promo?.unsubscribe).toBe('mailto')
  expect(friend).toMatchObject({
    unsubscribe: 'none',
    lastReplyAt: '2026-11-29T09:00:00.000Z',
  })
})

test('the report by list groups on the List-Id between its brackets', async () => {
  const { rows } = await json<{ rows: Row[] }>(
    await call('/cleanup/report?kind=list&account=owner@example.com'),
  )
  expect(rows.map((row) => [row.key, row.messages])).toEqual([['weekly.newsletter.example', 5]])
})

test('every route wants a token', async () => {
  for (const path of [
    '/cleanup/report',
    '/cleanup/rules',
    '/cleanup/batches',
    '/cleanup/new-senders',
  ]) {
    expect((await call(path, { as: null })).status).toBe(401)
  }
})

test('the top 50 senders of an account of 20000 messages come in under 2 s', async () => {
  await db.sql`INSERT INTO accounts (id, provider, address) VALUES ('proton:big@example.com', 'proton', 'big@example.com')`
  await db.sql`INSERT INTO mailboxes (account_id, path) VALUES ('proton:big@example.com', 'INBOX')`
  await db.sql`
    WITH ins AS (
      INSERT INTO messages (account_id, identity, subject, from_addr, date, size, list_id)
      SELECT 'proton:big@example.com', 'mid:' || g, 'Subject ' || g, 'sender' || (g % 400) || '@bulk.example',
        now() - (g || ' minutes')::interval, 1000, CASE WHEN g % 3 = 0 THEN '<list' || (g % 50) || '.bulk.example>' END
      FROM generate_series(1, 20000) g
      RETURNING id
    )
    INSERT INTO locations (account_id, mailbox, uid, message_id) SELECT 'proton:big@example.com', 'INBOX', id, id FROM ins
  `
  for (const kind of ['sender', 'list']) {
    const started = performance.now()
    const response = await call(`/cleanup/report?account=big@example.com&kind=${kind}&limit=50`)
    const elapsed = performance.now() - started
    const { rows } = await json<{ rows: Row[] }>(response)
    expect(rows).toHaveLength(50)
    expect(rows[0]!.messages).toBeGreaterThanOrEqual(rows[49]!.messages)
    expect(elapsed).toBeLessThan(2000)
  }
  await db.sql`DELETE FROM accounts WHERE id = 'proton:big@example.com'`
})

test('an agent proposes a batch, it is stored and shown; the key cannot execute it', async () => {
  const proposed = await call('/cleanup/proposals', {
    body: {
      account: 'owner@example.com',
      kind: 'sender',
      key: 'News@Newsletter.example',
      action: 'trash_unsubscribe',
    },
  })
  expect(proposed.status).toBe(200)
  const batch = await json<Batch>(proposed)
  expect(batch).toMatchObject({ status: 'proposed', count: 5, unsubscribe: 'one_click' })
  expect(batch.sample).toHaveLength(5)
  const listed = await json<{ batches: Batch[] }>(await call('/cleanup/batches?status=proposed'))
  expect(listed.batches.map((entry) => entry.id)).toEqual([batch.id])

  expect((await call(`/cleanup/batches/${batch.id}/execute`, { method: 'POST' })).status).toBe(403)
  expect(
    (await call(`/cleanup/batches/${batch.id}/execute`, { as: null, method: 'POST' })).status,
  ).toBe(401)
  expect((await call(`/cleanup/batches/${batch.id}/dismiss`, { method: 'POST' })).status).toBe(403)
  const keep = await call('/cleanup/rules', {
    method: 'POST',
    body: { account: 'owner@example.com', kind: 'sender', key: NEWS, action: 'keep' },
  })
  expect(keep.status).toBe(403)
  expect(imap.writes).toEqual([])
  expect(unsubscribeCalls).toEqual([])
  expect((await json<Batch>(await call(`/cleanup/batches/${batch.id}`))).status).toBe('proposed')
})

test('the owner session executes: exactly the previewed messages go to Trash, one audit row each, one unsubscribe POST', async () => {
  const proposed = (
    await json<{ batches: Batch[] }>(await call('/cleanup/batches?status=proposed'))
  ).batches
  expect(proposed).toHaveLength(1)
  const id = proposed[0]!.id
  const [stored] = await db.sql<
    { ids: number[] }[]
  >`SELECT message_ids AS ids FROM cleanup_batches WHERE id = ${id}`
  const ids = stored!.ids
  // Mail that arrives after the preview is not part of it.
  imap.add('INBOX', newsletter('Issue 6 (after the preview)'))
  await sync()

  const started = await call(`/cleanup/batches/${id}/execute`, { as: session, method: 'POST' })
  expect(started.status).toBe(202)
  const done = await finished(id)
  expect(done).toMatchObject({
    status: 'executed',
    trashed: 5,
    failed: 0,
    unsubscribeStatus: 'sent',
  })

  expect(inFolder('Trash').toSorted()).toEqual(
    ['Issue 1', 'Issue 2', 'Issue 3', 'Issue 4', 'Issue 5', 'Old trash issue'].toSorted(),
  )
  expect(inFolder('INBOX')).toContain('Issue 6 (after the preview)')
  expect(inFolder('INBOX')).not.toContain('Issue 3')

  const audits = await db.sql<{ message_id: number; actor: string }[]>`
    SELECT message_id, actor FROM audit WHERE action = 'trash' ORDER BY message_id
  `
  expect(audits.map((row) => row.message_id)).toEqual(ids.toSorted((a, b) => a - b))
  expect(new Set(audits.map((row) => row.actor))).toEqual(new Set(['owner']))
  expect(await db.sql`SELECT 1 FROM audit WHERE action = 'unsubscribe'`).toHaveLength(1)
  expect(unsubscribeCalls).toHaveLength(1)
  expect(unsubscribeCalls[0]).toMatchObject({ body: 'List-Unsubscribe=One-Click' })
  expect(unsubscribeCalls[0]!.url).toStartWith('https://newsletter.example/u/')

  const again = await call(`/cleanup/batches/${id}/execute`, { as: session, method: 'POST' })
  expect(again.status).toBe(409)
  expect(imap.writes.filter((write) => write.op === 'trash')).toHaveLength(1)
})

test('the executed batch left a rule; the report shows it and new mail is tiered noise without a model call', async () => {
  const { rules } = await json<{ rules: { key: string; action: string; archive: boolean }[] }>(
    await call('/cleanup/rules'),
  )
  expect(rules).toEqual([
    expect.objectContaining({ key: NEWS, action: 'trash_unsubscribe', archive: false }),
  ])
  imap.add('INBOX', newsletter('Issue 7'))
  await sync()
  const [tiered] = await db.sql<{ tier: string; status: string; model: string }[]>`
    SELECT c.tier, c.status, c.model FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE m.subject = 'Issue 7'
  `
  expect(tiered).toEqual({ tier: 'noise', status: 'done', model: 'rule:cleanup' })
  const [other] = await db.sql<{ status: string }[]>`
    SELECT c.status FROM classifications c JOIN messages m ON m.id = c.message_id WHERE m.subject = 'Hi 1'
  `
  expect(other?.status).toBe('pending')
  const { rows } = await json<{ rows: Row[] }>(
    await call('/cleanup/report?account=owner@example.com'),
  )
  expect(rows.find((row) => row.key === NEWS)?.rule).toEqual(
    expect.objectContaining({ action: 'trash_unsubscribe' }),
  )
})

test('archive per rule is off until the owner turns it on', async () => {
  expect(inFolder('Archive')).toEqual([])
  expect(inFolder('INBOX')).toContain('Issue 7')
  const { rules } = await json<{ rules: { id: number }[] }>(await call('/cleanup/rules'))
  const id = rules[0]!.id
  expect(
    (await call(`/cleanup/rules/${id}`, { method: 'PATCH', body: { archive: true } })).status,
  ).toBe(403)
  const patched = await call(`/cleanup/rules/${id}`, {
    as: session,
    method: 'PATCH',
    body: { archive: true },
  })
  expect(await json<{ archive: boolean }>(patched)).toMatchObject({ archive: true })
  await sync()
  expect(inFolder('Archive').toSorted()).toEqual(['Issue 6 (after the preview)', 'Issue 7'])
  expect(inFolder('INBOX')).not.toContain('Issue 7')
  await sync()
  expect(imap.writes.filter((write) => write.op === 'archive')).toHaveLength(1)
  expect(await db.sql`SELECT 1 FROM audit WHERE action = 'archive'`).toHaveLength(2)
})

test('a sender with only a mailto unsubscribe cannot be unsubscribed, only trashed; no request leaves', async () => {
  const body = { account: 'owner@example.com', kind: 'sender', key: 'promo@shop.example' }
  const refused = await call('/cleanup/proposals', { body: { ...body, action: 'unsubscribe' } })
  expect(refused.status).toBe(422)
  expect((await json<{ type: string }>(refused)).type).toBe('no_one_click')
  const before = unsubscribeCalls.length
  const trash = await json<Batch>(
    await call('/cleanup/proposals', { body: { ...body, action: 'trash' } }),
  )
  const started = await call(`/cleanup/batches/${trash.id}/execute`, {
    as: session,
    method: 'POST',
  })
  expect(started.status).toBe(202)
  const done = await finished(trash.id)
  expect(done).toMatchObject({ status: 'executed', trashed: 3, unsubscribeStatus: null })
  expect(unsubscribeCalls).toHaveLength(before)
})

test('a failed unsubscribe leaves the rule at trash, not unsubscribe', async () => {
  imap.add('INBOX', newsletter('Issue 9'))
  await db.sql`DELETE FROM cleanup_rules WHERE key = ${NEWS}`
  await sync()
  const broken = cleanupPorts({
    sql: db.sql,
    accounts: [account],
    imap,
    unsubscribe: async () => ({ ok: false, status: 'http_500' }),
  })
  const failing = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${agent},session:${session}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: mailPorts(),
    cleanup: broken,
  })
  const ask = (path: string, init: RequestInit = {}) =>
    failing.handle(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      }),
    )
  const proposed = await json<Batch>(
    await ask('/cleanup/proposals', {
      method: 'POST',
      body: JSON.stringify({
        account: 'owner@example.com',
        kind: 'sender',
        key: NEWS,
        action: 'trash_unsubscribe',
      }),
    }),
  )
  await ask(`/cleanup/batches/${proposed.id}/execute`, { method: 'POST' })
  const done = await until(async () => {
    const batch = await json<Batch>(await ask(`/cleanup/batches/${proposed.id}`))
    return batch.status === 'running' ? undefined : batch
  }, 'the batch with a failing unsubscribe')
  expect(done).toMatchObject({ status: 'executed', unsubscribeStatus: 'http_500' })
  expect(done.trashed).toBeGreaterThan(0)
  const [rule] = await db.sql<
    { action: string }[]
  >`SELECT action FROM cleanup_rules WHERE key = ${NEWS}`
  expect(rule?.action).toBe('trash')
})

test('a message the provider refuses to move is audited as failed and counted', async () => {
  const uid = [...imap.folders.get('INBOX')!.messages.entries()].find(
    ([, message]) => message.subject === 'Hi 1',
  )![0]
  imap.failUids.add(uid)
  const batch = await json<Batch>(
    await call('/cleanup/proposals', {
      body: {
        account: 'owner@example.com',
        kind: 'sender',
        key: 'friend@example.org',
        action: 'trash',
      },
    }),
  )
  await call(`/cleanup/batches/${batch.id}/execute`, { as: session, method: 'POST' })
  const done = await finished(batch.id)
  expect(done).toMatchObject({ status: 'executed', trashed: 1, failed: 1, error: null })
  expect(await db.sql`SELECT 1 FROM audit WHERE action = 'trash_failed'`).toHaveLength(1)
  imap.failUids.clear()
})

test('keep is a rule: a proposal against it answers 409', async () => {
  const kept = await call('/cleanup/rules', {
    as: session,
    method: 'POST',
    body: {
      account: 'owner@example.com',
      kind: 'sender',
      key: 'Friend@Example.org',
      action: 'keep',
    },
  })
  expect(await json<{ key: string; action: string }>(kept)).toMatchObject({
    key: 'friend@example.org',
    action: 'keep',
  })
  const proposal = await call('/cleanup/proposals', {
    body: {
      account: 'owner@example.com',
      kind: 'sender',
      key: 'friend@example.org',
      action: 'trash',
    },
  })
  expect(proposal.status).toBe(409)
})

test('a mailbox of the owner is never a target, an unknown account is a 404, a dismissed batch cannot run', async () => {
  const own = await call('/cleanup/proposals', {
    body: {
      account: 'owner@example.com',
      kind: 'sender',
      key: 'owner@example.com',
      action: 'trash',
    },
  })
  expect(own.status).toBe(422)
  const unknown = await call('/cleanup/proposals', {
    body: { account: 'nobody@example.com', kind: 'sender', key: NEWS, action: 'trash' },
  })
  expect(unknown.status).toBe(404)
  imap.add('INBOX', newsletter('Issue 8'))
  await db.sql`DELETE FROM cleanup_rules WHERE key = ${NEWS}`
  await sync()
  const batch = await json<Batch>(
    await call('/cleanup/proposals', {
      body: { account: 'owner@example.com', kind: 'sender', key: NEWS, action: 'trash' },
    }),
  )
  expect(
    (await call(`/cleanup/batches/${batch.id}/dismiss`, { as: session, method: 'POST' })).status,
  ).toBe(200)
  expect(
    (await call(`/cleanup/batches/${batch.id}/execute`, { as: session, method: 'POST' })).status,
  ).toBe(409)
})

test('every spelling of an own gmail address stays out of the report and cannot be proposed', async () => {
  const id = 'gmail:own.er@gmail.com'
  await db.sql`INSERT INTO accounts (id, provider, address) VALUES (${id}, 'gmail', 'own.er@gmail.com')`
  await db.sql`INSERT INTO mailboxes (account_id, path) VALUES (${id}, 'INBOX')`
  const own = [
    'own.er@gmail.com',
    'owner@googlemail.com',
    'o.w.n.e.r@googlemail.com',
    'own.er+shop@gmail.com',
  ]
  const others = ['owner2@gmail.com', 'owner@example.org']
  await db.sql`
    WITH ins AS (
      INSERT INTO messages (account_id, identity, from_addr, to_addrs, date)
      SELECT ${id}, 'mid:own-' || sender, sender, ARRAY['owner2@gmail.com'], '2026-11-20T10:00:00Z'
      FROM unnest(${db.sql.array([...own, ...others])}::text[]) AS sender
      RETURNING id
    )
    INSERT INTO locations (account_id, mailbox, uid, message_id) SELECT ${id}, 'INBOX', id, id FROM ins
  `
  const { rows } = await json<{ rows: Row[] }>(await call(`/cleanup/report?account=${id}`))
  expect(rows.map((row) => row.key).toSorted()).toEqual(others.toSorted())
  // Mail the owner sent under another spelling still counts as the owner's reply.
  expect(rows.find((row) => row.key === 'owner2@gmail.com')?.lastReplyAt).toBe(
    '2026-11-20T10:00:00.000Z',
  )
  for (const key of [...own, 'Owner@GoogleMail.com']) {
    for (const account of [id, 'owner@example.com']) {
      const proposal = await call('/cleanup/proposals', {
        body: { account, kind: 'sender', key, action: 'trash' },
      })
      expect(proposal.status).toBe(422)
      expect(await json<{ type: string }>(proposal)).toMatchObject({ type: 'own_address' })
    }
  }
  await db.sql`DELETE FROM accounts WHERE id = ${id}`
})

test('the SQL mailbox of an address and the Google account comparison agree', async () => {
  const pairs: [string, string][] = [
    ['owner@gmail.com', 'owner@googlemail.com'],
    ['O.W.N.E.R+news@GoogleMail.com', 'owner@gmail.com'],
    ['owner@example.org', 'Owner@Example.ORG'],
    ['owner@gmail.com', 'owner2@gmail.com'],
    ['owner@gmail.com', 'owner@example.org'],
    ['owner@example.org', 'owner+tag@example.org'],
    ['own.er@example.org', 'owner@example.org'],
    ['owner@gmail.com.example.org', 'owner@gmail.com'],
    ['owner@gmail.com', 'gmail.com'],
  ]
  for (const [a, b] of pairs) {
    const [row] = await db.sql<{ same: boolean }[]>`
      SELECT ${mailboxSql(db.sql, db.sql`${a}::text`)} = ${mailboxSql(db.sql, db.sql`${b}::text`)} AS same
    `
    expect([a, b, row?.same]).toEqual([a, b, sameGoogleAccount({ a, b })])
  }
})

test('the weekly view lists new list-like senders without a decision', async () => {
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'fresh@digest.example',
      subject: 'Fresh digest',
      fromAddr: 'digest@fresh.example',
      listId: '<digest.fresh.example>',
      listUnsubscribe: '<https://fresh.example/u>',
      listUnsubscribePost: true,
      date: new Date('2026-11-30T08:00:00Z'),
    }),
  )
  await sync()
  const path = '/cleanup/new-senders?days=90&account=owner@example.com'
  const { rows } = await json<{ rows: Row[] }>(await call(path))
  expect(rows.map((row) => row.key)).toContain('digest@fresh.example')
  expect(rows.map((row) => row.key)).not.toContain('friend@example.org')
  const decided = await call('/cleanup/rules', {
    as: session,
    method: 'POST',
    body: {
      account: 'owner@example.com',
      kind: 'sender',
      key: 'digest@fresh.example',
      action: 'keep',
    },
  })
  expect(decided.status).toBe(200)
  const after = await json<{ rows: Row[] }>(await call(path))
  expect(after.rows.map((row) => row.key)).not.toContain('digest@fresh.example')
})

test('the SQL list key and the arrival key agree', async () => {
  const raw = '"Weekly" <Weekly.Newsletter.example>'
  const [row] = await db.sql<{ key: string | null }[]>`
    SELECT nullif(lower(btrim(coalesce(substring(m.list_id from '<([^>]+)>'), m.list_id))), '') AS key
    FROM (SELECT ${raw}::text AS list_id) m
  `
  expect(row?.key).toBe(listKey(raw))
})

test('a rule write that throws leaves the batch failed with its tally, never executed', async () => {
  const sender = 'once@broken.example'
  imap.add('INBOX', fakeMessage({ messageId: 'b1@broken.example', fromAddr: sender }))
  await sync()
  const batch = await json<Batch>(
    await call('/cleanup/proposals', {
      body: { account: 'owner@example.com', kind: 'sender', key: sender, action: 'trash' },
    }),
  )
  await db.sql`UPDATE cleanup_batches SET status = 'running', executed_by = 'owner' WHERE id = ${batch.id}`
  await db.sql.unsafe(`
    CREATE FUNCTION refuse_rule() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$;
    CREATE TRIGGER refuse_rule BEFORE INSERT ON cleanup_rules FOR EACH ROW EXECUTE FUNCTION refuse_rule()
  `)
  const { execute } = cleanupPorts({ sql: db.sql, accounts: [account], imap })
  const thrown = await runBatch(execute, batch.id).catch((error: unknown) => error)
  expect(String(thrown)).toContain('refused')
  expect(await json<Batch>(await call(`/cleanup/batches/${batch.id}`))).toMatchObject({
    status: 'failed',
    trashed: 1,
    error: 'rule_failed',
  })
  await db.sql.unsafe('DROP TRIGGER refuse_rule ON cleanup_rules; DROP FUNCTION refuse_rule()')
})
