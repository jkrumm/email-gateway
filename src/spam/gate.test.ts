import { describe, expect, test } from 'bun:test'
import { CLASSIFY_DECISION_DEADLINE_MS, gateSubmission } from './gate'
import type { ClassificationResult } from './classify'
import { openMailDatabase } from '../db/mail-client'
import { createMailSubmissionsRepo } from '../db/mail-submissions'

function classifyResult(overrides: Partial<ClassificationResult> = {}): ClassificationResult {
  return {
    verdict: 'legit',
    confidence: 0,
    reason: 'test reason',
    model: 'test-model',
    ...overrides,
  }
}

function instantClassify(result: ClassificationResult) {
  return async () => result
}

function delayedClassify(result: ClassificationResult, delayMs: number) {
  return () =>
    new Promise<ClassificationResult>((resolve) => {
      setTimeout(() => resolve(result), delayMs)
    })
}

// A classifier that answers only when the test releases it, so a test can
// fix the order of deadline and verdict instead of racing two real timers.
function heldClassify(result: ClassificationResult) {
  let release!: () => void
  const verdict = new Promise<ClassificationResult>((resolve) => {
    release = () => resolve(result)
  })
  return { classify: () => verdict, release }
}

// The late write is a chain of microtasks: one macrotask turn lets it land.
const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

function deliverSpy(impl?: () => Promise<void>) {
  const calls: { subjectPrefix: string }[] = []
  const deliver = async (opts: { subjectPrefix: string }) => {
    calls.push(opts)
    if (impl) await impl()
  }
  return { deliver, calls }
}

function testSubmissionsRepo() {
  return createMailSubmissionsRepo(openMailDatabase(':memory:'))
}

describe('gateSubmission', () => {
  test('the default deadline leaves delivery room under the 7s timeout of the /fpp callers', () => {
    const shortestCallerTimeoutMs = 7_000
    const deliveryAndNetworkReserveMs = 2_000

    expect(CLASSIFY_DECISION_DEADLINE_MS).toBeLessThanOrEqual(
      shortestCallerTimeoutMs - deliveryAndNetworkReserveMs,
    )
  })

  test('an fpp submission reaches no model: delivered, recorded, no Jev job', async () => {
    const { deliver, calls } = deliverSpy()
    const asked: string[] = []
    const submissions = testSubmissionsRepo()

    const result = await gateSubmission({
      source: 'fpp',
      submission: { email: 'a@b.com' },
      deliver,
      classify: async () => {
        asked.push('classify')
        return classifyResult({ verdict: 'spam', confidence: 1 })
      },
      submissions,
      jevEnabled: () => true,
      enqueueJevSubmission: (id) => asked.push(id),
    })

    expect(result).toEqual({ delivered: true })
    expect(asked).toEqual([])
    expect(calls).toEqual([{ subjectPrefix: '' }])
    expect(submissions.listSubmissions().data).toMatchObject([
      { source: 'fpp', delivered: true, model: null, llmLatencyMs: null, jev: null },
    ])
  })

  test('suppresses a high-confidence spam verdict without delivering', async () => {
    const { deliver, calls } = deliverSpy()
    const classify = instantClassify(
      classifyResult({
        verdict: 'spam',
        confidence: 0.9,
        reason: 'looks spammy',
      }),
    )
    const submissions = testSubmissionsRepo()

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver,
      classify,
      submissions,
    })

    expect(result).toEqual({ delivered: false })
    expect(calls).toHaveLength(0)
    const [record] = submissions.listSubmissions().data
    expect(record?.delivered).toBe(false)
    expect(record?.verdict).toBe('spam')
  })

  test('delivers a low-confidence marketing verdict with the possible-spam prefix', async () => {
    const { deliver, calls } = deliverSpy()
    const classify = instantClassify(
      classifyResult({
        verdict: 'marketing',
        confidence: 0.5,
        reason: 'maybe marketing',
      }),
    )
    const submissions = testSubmissionsRepo()

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver,
      classify,
      submissions,
    })

    expect(result).toEqual({ delivered: true })
    expect(calls).toEqual([{ subjectPrefix: '[Possible spam] ' }])
  })

  test('delivers a legit verdict with no prefix', async () => {
    const { deliver, calls } = deliverSpy()
    const classify = instantClassify(
      classifyResult({ verdict: 'legit', confidence: 0.95, reason: 'genuine' }),
    )
    const submissions = testSubmissionsRepo()

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver,
      classify,
      submissions,
    })

    expect(result).toEqual({ delivered: true })
    expect(calls).toEqual([{ subjectPrefix: '' }])
  })

  test('fails open on a slow classifier and records the late verdict after the deadline', async () => {
    const { deliver, calls } = deliverSpy()
    const classify = delayedClassify(
      classifyResult({ verdict: 'spam', confidence: 0.9, reason: 'late spam' }),
      50,
    )
    const submissions = testSubmissionsRepo()

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver,
      classify,
      submissions,
      deadlineMs: 10,
    })

    expect(result).toEqual({ delivered: true })
    expect(calls).toEqual([{ subjectPrefix: '' }])
    const [pending] = submissions.listSubmissions().data
    expect(pending?.delivered).toBe(true)

    await new Promise((resolve) => setTimeout(resolve, 80))

    const { data } = submissions.listSubmissions()
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({
      id: pending!.id,
      verdict: 'spam',
      confidence: 0.9,
      model: 'test-model',
      delivered: true,
      reason: 'Decided after deadline: late spam',
    })
    expect(data[0]?.llmLatencyMs).toBeGreaterThan(0)
  })

  // A restart drops the pending classification: to the store that is a
  // classification that never settles.
  test('a deadline-hit delivery is recorded even if the classification never settles', async () => {
    const submissions = testSubmissionsRepo()

    await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver: async () => {},
      classify: () => new Promise<ClassificationResult>(() => {}),
      submissions,
      deadlineMs: 5,
    })

    expect(submissions.listSubmissions().data).toMatchObject([
      {
        verdict: 'legit',
        confidence: 0,
        model: null,
        delivered: true,
        reason: 'Decided after deadline: no classifier verdict recorded',
        submission: { email: 'a@b.com' },
      },
    ])
  })

  test('a failed delivery after the deadline is recorded at once and keeps its marker', async () => {
    const submissions = testSubmissionsRepo()
    const held = heldClassify(classifyResult({ reason: 'genuine' }))

    await expect(
      gateSubmission({
        source: 'sy-serendipity',
        submission: { email: 'a@b.com' },
        deliver: async () => {
          throw new Error('delivery down')
        },
        classify: held.classify,
        submissions,
        deadlineMs: 5,
      }),
    ).rejects.toThrow('delivery down')
    expect(submissions.listSubmissions().data).toMatchObject([{ delivered: false, model: null }])

    held.release()
    await flushMicrotasks()

    expect(submissions.listSubmissions().data).toMatchObject([
      { delivered: false, reason: 'Decided after deadline: genuine · delivery failed' },
    ])
  })

  test('a failed first write after the deadline is retried when the verdict lands', async () => {
    const repo = testSubmissionsRepo()
    let attempts = 0

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver: async () => {},
      classify: delayedClassify(classifyResult({ reason: 'genuine' }), 30),
      submissions: {
        updateVerdict: repo.updateVerdict,
        insertSubmission: (input) => {
          if (++attempts === 1) throw new Error('database is locked')
          return repo.insertSubmission(input)
        },
      },
      deadlineMs: 5,
    })
    expect(result).toEqual({ delivered: true })

    await Bun.sleep(60)

    expect(repo.listSubmissions().data).toMatchObject([
      { delivered: true, reason: 'Decided after deadline: genuine' },
    ])
  })

  test('a throwing record() is logged and swallowed — delivery still succeeds', async () => {
    const { deliver, calls } = deliverSpy()
    const classify = instantClassify(
      classifyResult({ verdict: 'legit', confidence: 0.95, reason: 'genuine' }),
    )
    const submissions = {
      ...testSubmissionsRepo(),
      insertSubmission: () => {
        throw new Error('unable to open database file')
      },
    }

    const result = await gateSubmission({
      source: 'sy-serendipity',
      submission: { email: 'a@b.com' },
      deliver,
      classify,
      submissions,
    })

    expect(result).toEqual({ delivered: true })
    expect(calls).toEqual([{ subjectPrefix: '' }])
  })

  test('rethrows and records delivered:false when delivery fails', async () => {
    const classify = instantClassify(
      classifyResult({ verdict: 'legit', confidence: 0.9, reason: 'genuine' }),
    )
    const { deliver } = deliverSpy(async () => {
      throw new Error('delivery down')
    })
    const submissions = testSubmissionsRepo()

    await expect(
      gateSubmission({
        source: 'sy-serendipity',
        submission: { email: 'a@b.com' },
        deliver,
        classify,
        submissions,
      }),
    ).rejects.toThrow('delivery down')

    const [record] = submissions.listSubmissions().data
    expect(record?.delivered).toBe(false)
    expect(record?.reason).toBe('genuine · delivery failed')
  })

  describe('Jev enqueue', () => {
    const gate = (
      submissions: ReturnType<typeof testSubmissionsRepo>,
      overrides: Partial<Parameters<typeof gateSubmission>[0]> = {},
    ) =>
      gateSubmission({
        source: 'sy-serendipity',
        submission: { email: 'a@b.com' },
        deliver: async () => {},
        classify: instantClassify(classifyResult({ verdict: 'legit', confidence: 0.95 })),
        submissions,
        ...overrides,
      })

    test('enqueues a jev_submission job for the recorded row, without affecting delivery', async () => {
      const { deliver, calls } = deliverSpy()
      const submissions = testSubmissionsRepo()
      const enqueued: string[] = []

      const result = await gate(submissions, {
        deliver,
        jevEnabled: () => true,
        enqueueJevSubmission: (id) => enqueued.push(id),
      })

      expect(result).toEqual({ delivered: true })
      expect(calls).toEqual([{ subjectPrefix: '' }])
      const [record] = submissions.listSubmissions().data
      expect(record?.jev).toBeNull()
      expect(enqueued).toEqual([record!.id])
    })

    test('enqueues suppressed submissions too', async () => {
      const submissions = testSubmissionsRepo()
      const enqueued: string[] = []

      const result = await gate(submissions, {
        classify: instantClassify(classifyResult({ verdict: 'spam', confidence: 0.99 })),
        jevEnabled: () => true,
        enqueueJevSubmission: (id) => enqueued.push(id),
      })

      expect(result).toEqual({ delivered: false })
      const [record] = submissions.listSubmissions().data
      expect(enqueued).toEqual([record!.id])
    })

    test('a deadline-hit delivery is enqueued once, when its row is recorded', async () => {
      const submissions = testSubmissionsRepo()
      const enqueued: string[] = []

      await gate(submissions, {
        classify: delayedClassify(classifyResult({ verdict: 'legit', confidence: 0.95 }), 50),
        deadlineMs: 5,
        jevEnabled: () => true,
        enqueueJevSubmission: (id) => enqueued.push(id),
      })
      const [record] = submissions.listSubmissions().data
      expect(enqueued).toEqual([record!.id])

      await Bun.sleep(80)

      expect(enqueued).toEqual([record!.id])
    })

    test('never enqueues when Jev is disabled', async () => {
      const submissions = testSubmissionsRepo()
      const enqueued: string[] = []

      await gate(submissions, {
        jevEnabled: () => false,
        enqueueJevSubmission: (id) => enqueued.push(id),
      })

      expect(submissions.listSubmissions().data).toHaveLength(1)
      expect(enqueued).toEqual([])
    })

    test('a throwing enqueue never breaks the gate, and the submission still commits', async () => {
      const submissions = testSubmissionsRepo()

      const result = await gate(submissions, {
        jevEnabled: () => true,
        enqueueJevSubmission: () => {
          throw new Error('boom')
        },
      })

      expect(result).toEqual({ delivered: true })
      // The enqueue is deliberately NOT transactional with the insert: the
      // authoritative, already-delivered submission record must survive a
      // failure in the non-authoritative, shadow-only Jev enqueue — only the
      // Jev job is lost, invisibly and harmlessly (see the comment in
      // gate.ts's `persist`).
      expect(submissions.listSubmissions().data).toHaveLength(1)
    })
  })
})
