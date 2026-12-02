/** The classification window's queue and topic filing, on a real Postgres with a fake model. */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import type { Classification, Classifier } from '../src/classify/model.ts'
import { assignTopics, classifyBatch, startClassifier, tierOf } from '../src/classify/worker.ts'
import { rulePass } from '../src/triage/rulepass.ts'
import type { AccountConfig } from '../src/env.ts'
import { registerAccounts, runPass } from '../src/sync/scheduler.ts'
import { migratedDatabase, truncate, type TestDb } from './support/database.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

let db: TestDb
beforeAll(async () => {
  db = await migratedDatabase()
}, 60_000)
afterAll(async () => db.stop())
beforeEach(async () => truncate(db.sql))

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

const result = (overrides: Partial<Classification> = {}): Classification => ({
  category: 'invoice',
  priority: 'normal',
  actionRequired: false,
  summary: 'A bill.',
  suggestedAction: null,
  language: 'en',
  facts: [],
  model: 'fake-model',
  ...overrides,
})

function fakeClassifier(
  answers: { classify?: () => Classification; candidate?: number | null } = {},
) {
  const calls = { classify: 0, topics: [] as number[] }
  const classifier: Classifier = {
    classify: async () => {
      calls.classify += 1
      return (answers.classify ?? (() => result()))()
    },
    assignTopic: async ({ candidates, assigned }) => {
      calls.topics.push(candidates.length)
      return {
        candidate: assigned ?? answers.candidate ?? null,
        title: 'Bank: statements',
        summary: 'Monthly statements.',
      }
    },
  }
  return { classifier, calls }
}

async function sync(imap: FakeImap) {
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
}

test('tiers from categories', () => {
  expect(tierOf({ category: 'newsletter', actionRequired: true })).toBe('noise')
  expect(tierOf({ category: 'personal', actionRequired: true })).toBe('needs_me')
  expect(tierOf({ category: 'invoice', actionRequired: false })).toBe('records')
  expect(tierOf({ category: 'personal', actionRequired: false })).toBe('worth_reading')
})

test('classifies the window, files a thread into one topic, never reads old mail', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'old@example.com',
      fromAddr: 'bank@example.com',
      date: new Date('2020-01-01T00:00:00Z'),
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'root@example.com',
      fromAddr: 'bank@example.com',
      date: new Date('2026-11-20T00:00:00Z'),
    }),
  )
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'reply@example.com',
      inReplyTo: 'root@example.com',
      fromAddr: 'bank@example.com',
      date: new Date('2026-11-25T00:00:00Z'),
    }),
  )
  await sync(imap)
  await rulePass(db.sql, 10)
  const { classifier, calls } = fakeClassifier()
  expect(await classifyBatch(db.sql, classifier, 10)).toBe(2)
  expect(calls.classify).toBe(2)
  expect(await assignTopics(db.sql, classifier, 10)).toBe(2)
  const filed = await db.sql<
    { message_id: string; topic_id: number | null; tier: string | null }[]
  >`
    SELECT m.message_id, m.topic_id, c.tier FROM messages m LEFT JOIN classifications c ON c.message_id = m.id
    ORDER BY m.message_id
  `
  expect(filed[0]).toEqual({ message_id: 'old@example.com', topic_id: null, tier: null })
  expect(filed[1]?.topic_id).not.toBeNull()
  expect(filed[1]?.topic_id).toBe(filed[2]!.topic_id)
  expect(filed[1]?.tier).toBe('records')
  // The second message joined its thread's topic as the one candidate.
  expect(calls.topics).toEqual([0, 1])
})

test('a failing model call backs off and noise is never filed into a topic', async () => {
  const imap = new FakeImap().folder('INBOX')
  imap.add(
    'INBOX',
    fakeMessage({ messageId: 'n@example.com', date: new Date('2026-11-30T00:00:00Z') }),
  )
  await sync(imap)
  await rulePass(db.sql, 10)
  const failing = fakeClassifier({
    classify: () => {
      throw Object.assign(new Error('rate limited'), { name: 'RateLimitError' })
    },
  })
  await classifyBatch(db.sql, failing.classifier, 10)
  const [queued] = await db.sql<
    { status: string; attempts: number; last_error: string; later: boolean }[]
  >`
    SELECT status, attempts, last_error, next_attempt_at > now() AS later FROM classifications
  `
  expect(queued).toEqual({
    status: 'pending',
    attempts: 1,
    last_error: 'RateLimitError',
    later: true,
  })

  await db.sql`UPDATE classifications SET next_attempt_at = now()`
  const noise = fakeClassifier({ classify: () => result({ category: 'newsletter' }) })
  await classifyBatch(db.sql, noise.classifier, 10)
  expect(await assignTopics(db.sql, noise.classifier, 10)).toBe(0)
  const [done] = await db.sql<
    { tier: string; topic_status: string }[]
  >`SELECT tier, topic_status FROM classifications`
  expect(done).toEqual({ tier: 'noise', topic_status: 'skipped' })
})

test('the loop stops while idle', async () => {
  const { classifier } = fakeClassifier()
  const loop = startClassifier({
    sql: db.sql,
    classifier,
    labels: undefined,
    idleMs: 60_000,
    log: () => {},
  })
  await Bun.sleep(50)
  await loop.stop()
})
