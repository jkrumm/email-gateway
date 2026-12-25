import { describe, expect, test } from 'bun:test'
import { openMailDatabase } from '../db/mail-client'
import { createMailSubmissionsRepo } from '../db/mail-submissions'
import { createJevSubmissionHandler } from './jev'

const JEV_CONFIG = {
  apiKey: 'k',
  baseUrl: 'https://ue.example.com/decisions/v1',
  model: 'pplx-decider-v1-27b',
}

describe('createJevSubmissionHandler', () => {
  function setup() {
    return createMailSubmissionsRepo(openMailDatabase(':memory:'))
  }

  test('a missing submission is a no-op', async () => {
    const submissions = setup()
    const handler = createJevSubmissionHandler({
      submissions,
      config: () => JEV_CONFIG,
    })

    await expect(handler({ id: 'missing' })).resolves.toBeUndefined()
  })

  test('an fpp job queued earlier reaches no model', async () => {
    const submissions = setup()
    const record = submissions.insertSubmission({
      source: 'fpp',
      verdict: 'legit',
      confidence: 0,
      reason: 'ok',
      model: null,
      delivered: true,
      submission: { message: 'hi' },
    })
    let asked = 0
    const handler = createJevSubmissionHandler({
      submissions,
      config: () => JEV_CONFIG,
      judgeSubmission: async () => {
        asked += 1
        return null as never
      },
    })

    await handler({ id: record.id })

    expect(asked).toBe(0)
    expect(submissions.getSubmission(record.id)?.jev).toBeNull()
  })

  test('skips without a config', async () => {
    const submissions = setup()
    const record = submissions.insertSubmission({
      source: 'sy-serendipity',
      verdict: 'legit',
      confidence: 0.9,
      reason: 'ok',
      model: 'm',
      delivered: true,
      submission: {},
    })
    const handler = createJevSubmissionHandler({
      submissions,
      config: () => null,
    })

    await handler({ id: record.id })
    expect(submissions.getSubmission(record.id)?.jev).toBeNull()
  })

  test('saves a successful verdict', async () => {
    const submissions = setup()
    const record = submissions.insertSubmission({
      source: 'sy-serendipity',
      verdict: 'legit',
      confidence: 0.9,
      reason: 'ok',
      model: 'm',
      delivered: true,
      submission: { message: 'hi' },
    })

    const handler = createJevSubmissionHandler({
      submissions,
      config: () => JEV_CONFIG,
      judgeSubmission: async () =>
        ({
          verdict: 'spam',
          confidence: 0.8,
          probabilities: { legit: 0.2, spam: 0.8, marketing: 0 },
          latencyMs: 12,
          model: 'pplx-decider-v1-27b',
        }) as never,
    })

    await handler({ id: record.id })

    expect(submissions.getSubmission(record.id)?.jev).toMatchObject({
      verdict: 'spam',
      confidence: 0.8,
    })
  })

  test('a rejecting judge throws so the runner retries and never writes an error result', async () => {
    const submissions = setup()
    const record = submissions.insertSubmission({
      source: 'sy-serendipity',
      verdict: 'legit',
      confidence: 0.9,
      reason: 'ok',
      model: 'm',
      delivered: true,
      submission: {},
    })

    const handler = createJevSubmissionHandler({
      submissions,
      config: () => JEV_CONFIG,
      judgeSubmission: () => Promise.reject(new Error('429')) as never,
    })

    await expect(handler({ id: record.id })).rejects.toThrow('429')
    expect(submissions.getSubmission(record.id)?.jev).toBeNull()
  })
})
