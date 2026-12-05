/**
 * The triage on a real Postgres filled by the sync from fake providers: the rules decide before the model, the backfill
 * queues the history and can be repeated, topics span accounts, the labels are written back and moved with the tier,
 * and the digest and the routes answer.
 */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { createApp } from '../src/app.ts'
import type { AttachmentFiles } from '../src/attachments/files.ts'
import type { Classification, Classifier } from '../src/classify/model.ts'
import { assignTopics, classifyBatch } from '../src/classify/worker.ts'
import type { AccountConfig } from '../src/env.ts'
import { listTopics } from '../src/read/queries.ts'
import { createLiveMail } from '../src/read/live.ts'
import { registerAccounts, runPass } from '../src/sync/scheduler.ts'
import { backfill } from '../src/triage/backfill.ts'
import { digest } from '../src/triage/digest.ts'
import { labelBatch, type LabelDeps } from '../src/triage/labels.ts'
import { rulePass } from '../src/triage/rulepass.ts'
import { triageStatus } from '../src/triage/report.ts'
import { createProviderEdits } from '../src/write/provider.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, truncate, type TestDb } from './support/database.ts'
import { FakeEdits } from './support/fake-edits.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

const NOW = new Date('2026-12-02T12:00:00Z')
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
  provider: 'gmail',
  address: 'owner@example.org',
  password: 'x',
  host: 'imap.example.org',
  port: 993,
  tls: 'implicit',
  tlsInsecure: false,
  tlsCert: undefined,
}

let db: TestDb
beforeAll(async () => {
  db = await migratedDatabase()
}, 60_000)
afterAll(async () => db.stop())
beforeEach(async () => truncate(db.sql))

const day = (iso: string) => new Date(`${iso}T10:00:00Z`)

async function pass(imap: FakeImap, account: AccountConfig = proton) {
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
      now: () => NOW.getTime(),
    },
    account,
  )
}

const answer = (overrides: Partial<Classification> = {}): Classification => ({
  category: 'invoice',
  priority: 'normal',
  actionRequired: false,
  summary: 'A bill.',
  suggestedAction: null,
  language: 'en',
  facts: [],
  model: 'fake-model',
  usage: { inputTokens: 900, outputTokens: 100 },
  ...overrides,
})

function fakeClassifier(make: () => Classification = () => answer()) {
  const calls = { classify: 0, topicCandidates: [] as number[] }
  const classifier: Classifier = {
    classify: async () => {
      calls.classify += 1
      return make()
    },
    assignTopic: async ({ candidates }) => {
      calls.topicCandidates.push(candidates.length)
      return {
        candidate: candidates.length > 0 ? 0 : null,
        title: 'Credit',
        summary: 'A credit.',
        usage: { inputTokens: 500, outputTokens: 50 },
      }
    },
  }
  return { classifier, calls }
}

const rows = async () =>
  db.sql<
    {
      subject: string
      tier: string | null
      model: string | null
      status: string
      checked: boolean
    }[]
  >`
    SELECT m.subject, c.tier, c.model, c.status, c.rules_checked_at IS NOT NULL AS checked
    FROM messages m JOIN classifications c ON c.message_id = m.id ORDER BY m.subject
  `
const byTier = async () => Object.fromEntries((await rows()).map((row) => [row.subject, row.tier]))

test('newsletters, receipts and personal mail land in their tiers by rules, with no model call', async () => {
  const imap = new FakeImap().folder('INBOX').folder('Sent', '\\Sent').folder('Spam', '\\Junk')
  const inbox = (subject: string, extra: Parameters<typeof fakeMessage>[0] = {}) =>
    imap.add(
      'INBOX',
      fakeMessage({
        subject,
        messageId: `${subject}@x.example`,
        date: day('2026-11-28'),
        ...extra,
      }),
    )
  inbox('Weekly digest', {
    fromAddr: 'news@letters.example',
    listId: '<weekly.letters.example>',
    listUnsubscribe: '<https://letters.example/u>',
  })
  inbox('Your invoice 4711', { fromAddr: 'billing@shop.example' })
  inbox('Lunch on Saturday', { fromAddr: 'friend@example.net' })
  inbox('Out of office', { fromAddr: 'boss@example.net', autoSubmitted: 'auto-replied' })
  inbox('New sign-in', { fromAddr: 'security@app.example', autoSubmitted: 'auto-generated' })
  inbox('Who is this', { fromAddr: 'stranger@example.net' })
  imap.add(
    'Spam',
    fakeMessage({
      subject: 'You won',
      messageId: 'won@x.example',
      date: day('2026-11-28'),
      fromAddr: 'win@scam.example',
    }),
  )
  imap.add(
    'Sent',
    fakeMessage({
      subject: 'Re: Lunch',
      messageId: 'sent@x.example',
      date: day('2026-11-20'),
      fromAddr: 'owner@example.com',
      to: ['friend@example.net'],
    }),
  )
  await pass(imap)

  expect(await rulePass(db.sql, 50)).toBe(8)
  expect(await byTier()).toEqual({
    'Weekly digest': 'noise',
    'Your invoice 4711': 'records',
    'Lunch on Saturday': 'needs_me',
    'Out of office': 'noise',
    'New sign-in': 'records',
    'Who is this': null,
    'You won': 'noise',
    'Re: Lunch': 'records',
  })
  const models = Object.fromEntries((await rows()).map((row) => [row.subject, row.model]))
  expect(models['Lunch on Saturday']).toBe('rule:correspondent')
  expect(models['Weekly digest']).toBe('rule:list-header')

  // The model sees only what the rules left: one message, once.
  const { classifier, calls } = fakeClassifier(() => answer({ category: 'personal' }))
  await db.sql`UPDATE messages SET body_text = NULL, body_fetched_at = NULL`
  expect(await classifyBatch(db.sql, classifier, 50)).toBe(0) // its body is not stored yet
  await db.sql`UPDATE messages SET body_text = 'Hi, who am I?', body_fetched_at = now()`
  expect(await classifyBatch(db.sql, classifier, 50)).toBe(1)
  expect(await classifyBatch(db.sql, classifier, 50)).toBe(0)
  expect(calls.classify).toBe(1)
  expect((await byTier())['Who is this']).toBe('worth_reading')
})

test('a pending row waits for the rules before the model can take it', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({ subject: 'Hi', messageId: 'hi@x.example', date: day('2026-11-28') }),
  )
  await pass(imap)
  await db.sql`UPDATE messages SET body_text = 'x', body_fetched_at = now()`
  const { classifier, calls } = fakeClassifier()
  expect(await classifyBatch(db.sql, classifier, 10)).toBe(0)
  expect(calls.classify).toBe(0)
  await rulePass(db.sql, 10)
  expect(await classifyBatch(db.sql, classifier, 10)).toBe(1)
})

test('the owner’s cleanup rule tiers a sender as noise and keep skips the noise rules', async () => {
  const imap = new FakeImap().folder('INBOX')
  const add = (subject: string, fromAddr: string) =>
    imap.add(
      'INBOX',
      fakeMessage({
        subject,
        messageId: `${subject}@x.example`,
        fromAddr,
        date: day('2026-11-28'),
        listId: '<l.example>',
        listUnsubscribe: '<https://l.example/u>',
      }),
    )
  await registerAccounts(db.sql, [proton])
  await db.sql`
    INSERT INTO cleanup_rules (account_id, kind, key, action, created_by) VALUES
      ('proton:owner@example.com', 'sender', 'kept@l.example', 'keep', 'session')
  `
  add('Kept list', 'kept@l.example')
  add('Other list', 'other@l.example')
  await pass(imap)
  await rulePass(db.sql, 10)
  expect(await byTier()).toEqual({ 'Kept list': 'worth_reading', 'Other list': 'noise' })
})

test('three earlier mails of one sender that all got one tier decide the next, except for needs_me and worth_reading', async () => {
  const imap = new FakeImap().folder('INBOX')
  const add = (n: number, from: string, date: string) =>
    imap.add(
      'INBOX',
      fakeMessage({
        subject: `Alert ${n}`,
        messageId: `a${n}@x.example`,
        fromAddr: from,
        date: day(date),
      }),
    )
  for (const [n, date] of [
    [1, '2026-11-20'],
    [2, '2026-11-21'],
    [3, '2026-11-22'],
  ] as const)
    add(n, 'alerts@bank.example', date)
  for (const [n, date] of [
    [11, '2026-11-20'],
    [12, '2026-11-21'],
    [13, '2026-11-22'],
  ] as const)
    add(n, 'chat@person.example', date)
  await pass(imap)
  await rulePass(db.sql, 50)
  await db.sql`UPDATE messages SET body_text = 'x', body_fetched_at = now()`
  const bank = fakeClassifier(() => answer({ category: 'invoice' }))
  await classifyBatch(db.sql, bank.classifier, 50)
  expect(Object.values(await byTier()).every((tier) => tier === 'records')).toBe(true)
  // The same three, but they were worth reading: no inheritance.
  await db.sql`UPDATE classifications SET tier = 'worth_reading' WHERE message_id IN (SELECT id FROM messages WHERE from_addr = 'chat@person.example')`

  add(4, 'alerts@bank.example', '2026-11-25')
  add(14, 'chat@person.example', '2026-11-25')
  await pass(imap)
  await rulePass(db.sql, 50)
  const tiers = await byTier()
  expect(tiers['Alert 4']).toBe('records')
  expect(tiers['Alert 14']).toBeNull()
  expect((await rows()).find((row) => row.subject === 'Alert 4')?.model).toBe('rule:sender-history')
})

test('one matter in two accounts is one topic, the ING-credit shape', async () => {
  const protonImap = new FakeImap().folder('INBOX')
  protonImap.add(
    'INBOX',
    fakeMessage({
      subject: 'Credit offer',
      messageId: 'offer@ing.example',
      fromAddr: 'service@ing.example',
      date: day('2026-11-20'),
    }),
  )
  const gmailImap = new FakeImap().folder('[Gmail]/All Mail', '\\All')
  gmailImap.gmail = true
  gmailImap.add(
    '[Gmail]/All Mail',
    fakeMessage({
      subject: 'Credit contract signed',
      fromAddr: 'documents@mail.ing.example',
      date: day('2026-11-25'),
      gmailMessageId: '501',
      gmailThreadId: '600',
      gmailLabels: ['\\Inbox'],
    }),
  )
  await pass(protonImap, proton)
  await pass(gmailImap, gmail)
  await rulePass(db.sql, 50)
  await db.sql`UPDATE messages SET body_text = 'x', body_fetched_at = now()`
  const { classifier, calls } = fakeClassifier()
  await classifyBatch(db.sql, classifier, 50)
  expect(await assignTopics(db.sql, classifier, 50)).toBe(2)

  const topics = await listTopics(db.sql, { state: 'open', limit: 10 })
  expect(topics).toHaveLength(1)
  expect(topics[0]).toMatchObject({
    messages: 2,
    accounts: ['owner@example.com', 'owner@example.org'],
  })
  // The second message saw the first one's topic as its candidate, across the account line.
  expect(calls.topicCandidates).toEqual([0, 1])
})

test('the backfill queues the history once, the rules clear what they can, and the status counts tokens', async () => {
  const imap = new FakeImap().folder('INBOX')
  const old = (subject: string, extra: Parameters<typeof fakeMessage>[0] = {}) =>
    imap.add(
      'INBOX',
      fakeMessage({
        subject,
        messageId: `${subject}@x.example`,
        date: day('2020-05-05'),
        ...extra,
      }),
    )
  old('Old news', { listId: '<n.example>', listUnsubscribe: '<https://n.example/u>' })
  old('Old invoice 1')
  old('Old hello', { fromAddr: 'someone@example.net' })
  await pass(imap)
  expect((await rows()).length).toBe(0) // outside the window: nothing queued at ingest
  expect((await triageStatus(db.sql)).queue.unqueued).toBe(3)

  expect(await backfill(db.sql, { dryRun: true })).toEqual({ queued: 3, dryRun: true })
  expect((await rows()).length).toBe(0)
  expect(await backfill(db.sql, { dryRun: false })).toEqual({ queued: 3, dryRun: false })
  expect(await backfill(db.sql, { dryRun: false })).toEqual({ queued: 0, dryRun: false })

  await db.sql`UPDATE messages SET body_text = NULL, body_fetched_at = NULL`
  await rulePass(db.sql, 50)
  let status = await triageStatus(db.sql)
  expect(status.decided.byRules).toBe(2)
  expect(status.queue).toMatchObject({ unqueued: 0, awaitingBody: 1, awaitingModel: 0, done: 2 })
  expect(status.estimate.classifyCalls).toBe(1)
  expect(status.estimate.inputTokens).toBeGreaterThan(0)

  await db.sql`UPDATE messages SET body_text = 'Hello there', body_fetched_at = now() WHERE subject = 'Old hello'`
  const { classifier } = fakeClassifier(() => answer({ category: 'personal' }))
  await classifyBatch(db.sql, classifier, 10)
  await assignTopics(db.sql, classifier, 10)
  status = await triageStatus(db.sql)
  expect(status.decided.byModel).toBe(1)
  // one classification, and a topic call for each of the two mails that are not noise
  expect(status.usage.inputTokens).toBe(900 + 2 * 500)
  expect(status.rules.map((row) => row.rule).toSorted()).toEqual(['list-header', 'receipt-subject'])
})

function labelDeps(edits: FakeEdits, enabled: LabelDeps['enabled']): LabelDeps {
  return {
    sql: db.sql,
    accounts: [proton],
    provider: createProviderEdits({ imap: edits }),
    enabled,
    windowDays: 90,
    pauses: new Map(),
  }
}

test('labels are written for the enabled tiers only, moved when the tier changes, and kept off Spam and old mail', async () => {
  const imap = new FakeImap().folder('INBOX').folder('Spam', '\\Junk')
  const edits = new FakeEdits(imap)
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Personal',
      messageId: 'p@x.example',
      date: day('2026-11-28'),
      fromAddr: 'friend@example.net',
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Newsletter',
      messageId: 'n@x.example',
      date: day('2026-11-28'),
      listId: '<n.example>',
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Ancient',
      messageId: 'o@x.example',
      date: day('2026-01-02'),
      fromAddr: 'friend@example.net',
    }),
  )
  imap.add(
    'Spam',
    fakeMessage({
      subject: 'Junk',
      messageId: 'j@x.example',
      date: day('2026-11-28'),
      fromAddr: 'spam@scam.example',
    }),
  )
  await pass(imap)
  // 'Ancient' is outside the classification window: queue and decide it as the backfill would.
  await backfill(db.sql, { dryRun: false })
  await db.sql`
    INSERT INTO messages (account_id, identity, subject, from_addr, to_addrs, date)
    SELECT 'proton:owner@example.com', 'mid:reply', 'Re: Personal', 'owner@example.com', ARRAY['friend@example.net'], now()
  `
  await rulePass(db.sql, 50)
  const deps = labelDeps(edits, new Set(['needs_me', 'records']))
  expect(await labelBatch(deps, 50)).toBeGreaterThan(0)
  expect(imap.entries('Labels/gw-needs-me').map(([, message]) => message.subject)).toEqual([
    'Personal',
  ])
  expect(imap.folders.has('Labels/gw-noise')).toBe(false)
  const audit = await db.sql<
    { actor: string; action: string }[]
  >`SELECT DISTINCT actor, action FROM audit`
  expect([...audit]).toEqual([{ actor: 'triage', action: 'label.add' }])
  const written = await db.sql<{ subject: string; labeled_tier: string | null }[]>`
    SELECT m.subject, c.labeled_tier FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE c.labeled_tier IS NOT NULL ORDER BY m.subject
  `
  expect(written.map((row) => row.subject)).toEqual(['Personal'])

  // The tier changes: the old label goes, the new one comes. Nothing is written twice.
  await db.sql`UPDATE classifications SET tier = 'records' WHERE message_id = (SELECT id FROM messages WHERE subject = 'Personal')`
  await labelBatch(deps, 50)
  expect(imap.entries('Labels/gw-needs-me')).toHaveLength(0)
  expect(imap.entries('Labels/gw-records').map(([, message]) => message.subject)).toEqual([
    'Personal',
  ])
  const calls = edits.calls.length
  expect(await labelBatch(deps, 50)).toBe(0)
  expect(edits.calls).toHaveLength(calls)
})

test('a provider that refuses a label is retried later with a growing pause and never written off; the tier stays', async () => {
  const imap = new FakeImap().folder('INBOX')
  const edits = new FakeEdits(imap)
  edits.failWith = 'bridge_down'
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Personal',
      messageId: 'p@x.example',
      date: day('2026-11-28'),
      fromAddr: 'friend@example.net',
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Re',
      messageId: 'r@x.example',
      date: day('2026-11-20'),
      fromAddr: 'owner@example.com',
      to: ['friend@example.net'],
    }),
  )
  await pass(imap)
  await rulePass(db.sql, 50)
  const deps = labelDeps(edits, new Set(['needs_me']))
  expect(await labelBatch(deps, 10)).toBe(1)
  const [first] = await db.sql<{ label_error: string; label_attempts: number; later: boolean }[]>`
    SELECT label_error, label_attempts, label_next_at > now() AS later FROM classifications WHERE tier = 'needs_me'
  `
  expect(first).toEqual({ label_error: 'bridge_down', label_attempts: 1, later: true })
  expect(await labelBatch(deps, 10)).toBe(0) // not before its time
  for (let attempt = 2; attempt <= 5; attempt += 1) {
    await db.sql`UPDATE classifications SET label_next_at = now()`
    deps.pauses.clear()
    await labelBatch(deps, 10)
  }
  expect((await triageStatus(db.sql)).labels.failed).toBe(1)
  const [pause] = await db.sql<{ minutes: number }[]>`
    SELECT (extract(epoch FROM label_next_at - now()) / 60)::float8 AS minutes FROM classifications WHERE tier = 'needs_me'
  `
  expect(pause!.minutes).toBeGreaterThan(60)
  expect(pause!.minutes).toBeLessThanOrEqual(24 * 60)
  // The provider is back: the next try writes the label and clears the error.
  edits.failWith = null
  await db.sql`UPDATE classifications SET label_next_at = now()`
  deps.pauses.clear()
  expect(await labelBatch(deps, 10)).toBe(1)
  expect(imap.entries('Labels/gw-needs-me')).toHaveLength(1)
  expect((await triageStatus(db.sql)).labels).toMatchObject({ written: 1, failed: 0 })
  expect((await byTier()).Personal).toBe('needs_me')
})

test('one refusal pauses the account: a thousand messages cost one attempt, not a thousand audit rows', async () => {
  const imap = new FakeImap().folder('INBOX')
  const edits = new FakeEdits(imap)
  edits.failWith = 'reauth_required'
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Re',
      messageId: 'r@x.example',
      date: day('2026-11-20'),
      fromAddr: 'owner@example.com',
      to: ['a@example.net', 'b@example.net', 'c@example.net'],
    }),
  )
  for (const name of ['a', 'b', 'c']) {
    imap.add(
      'INBOX',
      fakeMessage({
        subject: `From ${name}`,
        messageId: `${name}@x.example`,
        date: day('2026-11-28'),
        fromAddr: `${name}@example.net`,
      }),
    )
  }
  await pass(imap)
  await rulePass(db.sql, 50)
  const deps = labelDeps(edits, new Set(['needs_me']))
  expect(await labelBatch(deps, 10)).toBe(1)
  expect(edits.calls).toHaveLength(1)
  expect(await labelBatch(deps, 10)).toBe(0)
  expect(edits.calls).toHaveLength(1)
  const audited = await db.sql<
    { n: number }[]
  >`SELECT count(*)::int AS n FROM audit WHERE detail->>'result' = 'reauth_required'`
  expect(audited[0]!.n).toBe(1)
})

test('the digest lists topics that need the owner, mail in no topic, and new senders with the list-like ones flagged', async () => {
  const imap = new FakeImap().folder('INBOX')
  const add = (subject: string, extra: Parameters<typeof fakeMessage>[0]) =>
    imap.add(
      'INBOX',
      fakeMessage({
        subject,
        messageId: `${subject}@x.example`,
        date: day('2026-11-29'),
        ...extra,
      }),
    )
  add('Offer', { fromAddr: 'service@ing.example' })
  add('Question', { fromAddr: 'friend@example.net' })
  add('Deal of the week', {
    fromAddr: 'shop@promo.example',
    listUnsubscribe: '<https://promo.example/u>',
  })
  imap.add(
    'INBOX',
    fakeMessage({
      subject: 'Old',
      messageId: 'old@x.example',
      fromAddr: 'friend@example.net',
      date: day('2020-01-01'),
    }),
  )
  await pass(imap)
  await db.sql`
    INSERT INTO messages (account_id, identity, subject, from_addr, to_addrs, date)
    SELECT 'proton:owner@example.com', 'mid:sent', 'Re: old', 'owner@example.com', ARRAY['friend@example.net'], '2020-01-02'
  `
  await rulePass(db.sql, 50)
  await db.sql`UPDATE messages SET body_text = 'x', body_fetched_at = now()`
  // 'Question' is filed into no topic.
  await db.sql`UPDATE classifications SET topic_status = 'skipped' WHERE message_id = (SELECT id FROM messages WHERE subject = 'Question')`
  const { classifier } = fakeClassifier(() =>
    answer({ category: 'customer', actionRequired: true }),
  )
  await classifyBatch(db.sql, classifier, 50)
  await assignTopics(db.sql, classifier, 50)

  const week = await digest(db.sql, { days: 7, now: NOW })
  expect(week.counts).toMatchObject({ needs_me: 2, noise: 1 })
  expect(week.topics.map((topic) => [topic.title, topic.needsMe])).toEqual([['Credit', 1]])
  expect(week.loose.map((message) => message.subject)).toEqual(['Question'])
  const senders = Object.fromEntries(week.newSenders.map((sender) => [sender.address, sender]))
  expect(senders['shop@promo.example']).toMatchObject({
    listLike: true,
    suggestCleanup: true,
    tiers: ['noise'],
  })
  expect(senders['service@ing.example']).toMatchObject({ listLike: false, suggestCleanup: false })
  // A sender the owner has known since 2020 is not new.
  expect(senders['friend@example.net']).toBeUndefined()
})

test('a spelling of an own gmail address is neither a new sender nor a stranger to the rules pass', async () => {
  await db.sql`INSERT INTO accounts (id, provider, address) VALUES ('gmail:owner@gmail.com', 'gmail', 'owner@gmail.com')`
  await db.sql`
    INSERT INTO messages (account_id, identity, subject, from_addr, to_addrs, date) VALUES
      ('gmail:owner@gmail.com', 'mid:own-sent', 'Sent', 'owner@googlemail.com', ARRAY['friend@example.net'], '2026-12-01T10:00:00Z'),
      ('gmail:owner@gmail.com', 'mid:own-note', 'Note', 'Owner@GoogleMail.com', ARRAY['x@example.net'], '2026-12-01T12:00:00Z'),
      ('gmail:owner@gmail.com', 'mid:friend-reply', 'Reply', 'friend@example.net', ARRAY['owner@gmail.com'], '2026-12-01T11:00:00Z')
  `
  await db.sql`INSERT INTO classifications (message_id) SELECT id FROM messages`
  await rulePass(db.sql, 50)

  const week = await digest(db.sql, { days: 7, now: NOW })
  expect(week.newSenders.map((sender) => sender.address)).toEqual(['friend@example.net'])
  const rows = await db.sql<{ subject: string; status: string; tier: string | null }[]>`
    SELECT m.subject, c.status, c.tier FROM classifications c JOIN messages m ON m.id = c.message_id
  `
  const bySubject = Object.fromEntries(rows.map((row) => [row.subject, row]))
  // The owner's own mail is decided by the rules, as records; the reply to it is decided by the replied rule.
  expect(bySubject.Sent).toMatchObject({ status: 'done', tier: 'records' })
  expect(bySubject.Note).toMatchObject({ status: 'done', tier: 'records' })
  expect(bySubject.Reply).toMatchObject({ status: 'done' })
})

const token = { agent: 'a'.repeat(40), writer: 'w'.repeat(40) }
const noFiles: AttachmentFiles = { fetch: async () => ({ kind: 'not_found' }), pathOf: () => '' }

test('the status and the digest are open to every key, the backfill needs a write key', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({ subject: 'Old', messageId: 'old@x.example', date: day('2020-01-01') }),
  )
  await pass(imap)
  const app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${token.agent},writer:${token.writer}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: {
      sql: db.sql,
      live: createLiveMail([proton], imap.connect),
      files: noFiles,
      exportOne: undefined,
    },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [proton], imap }),
    triage: { sql: db.sql, writers: new Set(['writer']), now: () => NOW },
  })
  const call = (path: string, as: keyof typeof token, method = 'GET', body?: unknown) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token[as]}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  expect((await call('/triage', 'agent')).status).toBe(200)
  expect((await call('/digest?days=14', 'agent')).status).toBe(200)
  expect((await call('/digest?days=0', 'agent')).status).toBe(422)
  expect((await call('/triage/backfill', 'agent', 'POST', { dryRun: false })).status).toBe(403)
  expect((await db.sql`SELECT 1 FROM classifications`).length).toBe(0)
  const dry = await call('/triage/backfill', 'writer', 'POST', { dryRun: true })
  expect(await dry.json()).toEqual({ queued: 1, dryRun: true })
  const real = await call('/triage/backfill', 'writer', 'POST', { dryRun: false })
  expect(await real.json()).toEqual({ queued: 1, dryRun: false })
  expect((await db.sql`SELECT 1 FROM classifications`).length).toBe(1)
})
