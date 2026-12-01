import { describe, expect, test } from 'bun:test'
import { createJobQueue } from '../db/jobs'
import { assignTopic } from '../llm/assign-topic'
import { createFakeMailProvider } from '../test/fake-provider'
import { createMailFixture, FIXTURE_NOW, topicModel } from '../test/mail-fixture'
import {
  createAssignTopicHandler,
  createTopicBackfillHandler,
  createTopicSummaryHandler,
  ensureTopicBackfill,
} from './topics'

// Stands in for the model's judgement: the matter is the subject's first word,
// and it joins the candidate whose title names it.
const byMatter = topicModel(({ message, candidates, assigned }) => {
  const matter = message.subject.split(' ')[0]!
  const match = candidates.find((candidate) => candidate.title === matter)
  return {
    topic: assigned ?? match?.ref ?? null,
    title: matter,
    summary: `${matter}: latest is ${message.subject}`,
  }
})

function setup() {
  const fixture = createMailFixture()
  const calls: Parameters<typeof assignTopic>[0][] = []
  const handler = createAssignTopicHandler({
    topics: fixture.topics,
    messages: fixture.messages,
    accounts: fixture.accounts,
    providerFor: () => null,
    isLlmConfigured: () => true,
    assignTopic: (input) => {
      calls.push(input)
      return assignTopic({ ...input, model: byMatter })
    },
  })
  const assign = async (key: string) => {
    await handler({ key })
  }
  return { ...fixture, calls, assign }
}

const CREDIT_SUBJECTS = [
  'offer',
  'documents required',
  'identity check',
  'signature pending',
  'signature received',
].flatMap((step) => [1, 2, 3, 4].map((n) => `Credit ${step} ${n}`))

describe('assign_topic', () => {
  test('20 mails of one credit are one topic; two unrelated mails get their own', async () => {
    const { add, assign, topics } = setup()
    expect(CREDIT_SUBJECTS).toHaveLength(20)
    CREDIT_SUBJECTS.forEach((subject, index) =>
      add({
        key: `credit-${index}`,
        subject,
        daysAgo: 40 - index,
        from: index % 2 ? 'documents@mail.ing.de' : 'service@ing.de',
      }),
    )
    add({ key: 'card', subject: 'Card was shipped', daysAgo: 5 })
    add({ key: 'depot', subject: 'Depot statement', daysAgo: 4 })

    for (const key of [...CREDIT_SUBJECTS.map((_, i) => `credit-${i}`), 'card', 'depot']) {
      await assign(key)
    }

    const { rows } = topics.listTopics()
    expect(
      rows
        .map((row) => [row.title, row.messageCount])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['Card', 1],
      ['Credit', 20],
      ['Depot', 1],
    ])
    const credit = rows.find((row) => row.title === 'Credit')!
    expect(credit.organisation).toBe('ing.de')
    expect(credit.summary).toBe('Credit: latest is Credit signature received 4')
    expect(credit.firstAt < credit.lastAt).toBe(true)
    expect(topics.listTopicMessages(credit.id)[0]?.subject).toBe('Credit offer 1')
  })

  test('another organisation is no candidate, and neither is a matter older than 30 days', async () => {
    const { add, assign, topics, calls } = setup()
    add({ key: 'old', subject: 'Credit one', daysAgo: 80 })
    add({ key: 'new', subject: 'Credit two', daysAgo: 1 })
    add({ key: 'other', subject: 'Credit three', daysAgo: 1, from: 'service@n26.com' })
    for (const key of ['old', 'new', 'other']) await assign(key)

    expect(calls.map((call) => call.candidates.length)).toEqual([0, 0, 0])
    expect(topics.listTopics().rows).toHaveLength(3)
  })

  // Whichever arrives first, by thread or by organisation: sync ingests newest
  // first, so a spam reply can be filed before the mail it answers.
  test.each([
    ['real first', ['real', 'phish', 'reply']],
    ['spam first', ['phish', 'reply', 'real']],
  ])('spam and real mail never share a topic (%s)', async (_, order) => {
    const { add, assign, topics, calls } = setup()
    add({ key: 'real', subject: 'Credit offer', daysAgo: 3, messageId: 'a@ing.de' })
    add({
      key: 'phish',
      subject: 'Prize verify now',
      daysAgo: 2,
      category: 'spam',
      inReplyTo: 'a@ing.de',
    })
    add({ key: 'reply', subject: 'Credit signed', inReplyTo: 'a@ing.de' })
    for (const key of order) await assign(key)

    expect(calls).toHaveLength(3)
    expect(topics.listTopics().rows).toMatchObject([{ title: 'Credit', messageCount: 2 }])
    expect(topics.listTopics({ minImportance: 0 }).rows).toHaveLength(2)
  })

  test('an automated confirmation without an action still joins the matter', async () => {
    const { add, assign, topics } = setup()
    add({ key: 'confirm', subject: 'Credit received', daysAgo: 2, category: 'notification' })
    add({ key: 'offer', subject: 'Credit offer', category: 'invoice' })
    await assign('confirm')
    await assign('offer')

    expect(topics.listTopics().rows).toMatchObject([{ messageCount: 2 }])
  })

  test('mail that arrives newest first still groups', async () => {
    const { add, assign, topics } = setup()
    add({ key: 'newer', subject: 'Credit signed', daysAgo: 1 })
    add({ key: 'older', subject: 'Credit offer', daysAgo: 20 })
    await assign('newer')
    await assign('older')

    expect(topics.listTopics().rows).toMatchObject([{ messageCount: 2 }])
  })

  test("a reply joins its thread's topic, whoever sent it", async () => {
    const { add, assign, topics, calls } = setup()
    add({ key: 'first', subject: 'Credit offer', daysAgo: 3, messageId: 'a@ing.de' })
    add({
      key: 'reply',
      subject: 'Re: something else',
      from: 'broker@example.org',
      inReplyTo: 'a@ing.de',
      references: ['a@ing.de'],
    })
    await assign('first')
    await assign('reply')

    expect(topics.listTopics().rows).toMatchObject([{ messageCount: 2 }])
    expect(calls[1]).toMatchObject({ assigned: 0 })
  })

  test('an unclassified message waits for its classification', async () => {
    const { add, assign, calls } = setup()
    add({ key: 'raw', category: null })
    await assign('raw')
    expect(calls).toHaveLength(0)
  })

  test('a failed model call throws, so the job is retried', async () => {
    const { add, topics, messages, accounts } = setup()
    add({ key: 'one' })
    const handler = createAssignTopicHandler({
      topics,
      messages,
      accounts,
      providerFor: () => null,
      isLlmConfigured: () => true,
      assignTopic: async () => ({ ok: false, error: 'gateway 500' }),
    })
    await expect(handler({ key: 'one' })).rejects.toThrow('gateway 500')
    expect(topics.listTopics().rows).toHaveLength(0)
  })

  test("an already filed message only refreshes its topic's rank", async () => {
    const { add, assign, messages, topics, calls } = setup()
    add({ key: 'one', category: 'newsletter' })
    await assign('one')
    expect(topics.listTopics().rows).toHaveLength(0)

    messages.saveEnrichment('one', {
      category: 'invoice',
      priority: 'high',
      actionRequired: true,
      summary: 'Pay now',
      suggestedAction: null,
      language: 'en',
      facts: [],
      model: 'fixture',
      error: null,
    })
    await assign('one')

    expect(calls).toHaveLength(1)
    expect(topics.listTopics().rows).toMatchObject([{ importance: 4, needsMe: true }])
  })

  test('the backfill reads headers it does not have yet and threads by them', async () => {
    const { add, topics, messages, accounts } = createMailFixture()
    const ref = {
      provider: 'proton' as const,
      account: 'hello@example.com',
      mailbox: 'INBOX',
      uidValidity: '1',
      uid: 2,
    }
    add({ key: 'parent', subject: 'Credit offer', daysAgo: 3, messageId: 'a@ing.de' })
    add({ key: 'reply', subject: 'Re: Credit offer', from: 'broker@example.org' })
    messages.upsertLocation('reply', {
      mailbox: 'INBOX',
      uidValidity: '1',
      uid: 2,
      providerRef: ref,
      lastSeenAt: FIXTURE_NOW.toISOString(),
    })
    const provider = createFakeMailProvider({
      id: 'proton',
      account: 'hello@example.com',
      bodies: {
        INBOX: {
          2: {
            ref,
            from: 'broker@example.org',
            to: [],
            subject: 'Re: Credit offer',
            date: null,
            size: 1,
            hasAttachments: false,
            flags: [],
            html: null,
            text: 'ok',
            attachments: [],
            messageId: 'b@example.org',
            inReplyTo: 'a@ing.de',
          },
        },
      },
    })
    const handler = createAssignTopicHandler({
      topics,
      messages,
      accounts,
      providerFor: () => provider,
      isLlmConfigured: () => true,
      assignTopic: (input) => assignTopic({ ...input, model: byMatter }),
    })

    await handler({ key: 'parent', backfill: { index: 1, total: 2 } })
    await handler({ key: 'reply', backfill: { index: 2, total: 2 } })

    expect(topics.counts()).toEqual({ topics: 1, messages: 2 })
  })
})

describe('topic_backfill', () => {
  test('files 90 days of stored mail oldest first, one step at a time, once', async () => {
    const { db, add, topics } = createMailFixture()
    const queue = createJobQueue({ db, claimedBy: 'test:1' })
    add({ key: 'ancient', daysAgo: 120 })
    add({ key: 'newer', daysAgo: 1 })
    add({ key: 'older', daysAgo: 30 })
    add({ key: 'unclassified', daysAgo: 2, category: null })
    const toClassify: string[] = []
    let clock = FIXTURE_NOW.getTime()

    expect(ensureTopicBackfill(db, queue)).toBe(true)
    expect(ensureTopicBackfill(db, queue)).toBe(false)

    const step = createTopicBackfillHandler({
      topics,
      queue,
      enqueueClassify: (key) => toClassify.push(key),
      now: () => new Date((clock += 10)),
    })
    // Live work queued while the backfill runs is claimed before its next step.
    const claimed: string[] = []
    for (;;) {
      const job = queue.claimNext({ now: new Date(clock + 1_000_000) })
      if (!job) break
      if (job.kind === 'topic_backfill') {
        await step(job.payload)
        claimed.push('step')
      } else {
        claimed.push((job.payload as { key?: string }).key ?? job.kind)
      }
      if (claimed.length === 1) {
        queue.enqueue({ kind: 'sync_tick', payload: {}, now: new Date(clock) })
      }
      queue.complete({ id: job.id, claimToken: job.claimToken })
    }

    expect(claimed).toEqual(['step', 'older', 'sync_tick', 'step', 'step', 'newer', 'step'])
    expect(toClassify).toEqual(['unclassified'])
  })
})

describe('topic_summary', () => {
  test("rebuilds the summary from the members' summaries", async () => {
    const { add, topics } = createMailFixture()
    add({ key: 'one', summary: 'Offer sent' })
    const id = topics.assign({
      key: 'one',
      topicId: null,
      organisation: 'ing.de',
      title: 'Credit',
      summary: 'stale',
    })
    expect(topics.countUnassigned(new Date(0).toISOString())).toBe(0)

    await createTopicSummaryHandler({
      topics,
      isLlmConfigured: () => true,
      summarize: async ({ messages }) => ({
        ok: true,
        summary: messages.map((message) => message.summary).join(),
        model: 'fixture',
      }),
    })({ id })

    expect(topics.getTopic(id)).toMatchObject({ title: 'Credit', summary: 'Offer sent' })
  })
})
