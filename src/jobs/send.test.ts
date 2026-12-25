import { describe, expect, test } from 'bun:test'
import { createJobQueue, JOB_MAX_ATTEMPTS } from '../db/jobs'
import { openMailDatabase } from '../db/mail-client'
import { createSendBodiesRepo } from '../db/send-bodies'
import { createSendLogRepo, SEND_CLAIM_STALE_MS } from '../db/send-log'
import { createFakeSendProvider } from '../test/fake-send-provider'
import { createJobRunner, startDrainLanes, startDrainLoop } from './runner'
import type { SendProvider } from '../providers/send-port'
import { createSendHandler, registerSendJob, type SendJobPayload } from './send'

function setup({ provider = 'fake' }: { provider?: string } = {}) {
  const sendLog = createSendLogRepo(openMailDatabase(':memory:'))
  sendLog.insertSendLog({
    id: 'send-1',
    templateId: 'fpp-sender',
    recipients: ['guest@example.com'],
    provider,
    requestedBy: 'api',
  })
  return sendLog
}

const payload: SendJobPayload = {
  id: 'send-1',
  from: 'no-reply@free-planning-poker.com',
  to: 'guest@example.com',
  subject: 'Hi',
  templateName: 'fpp-sender',
  templateProps: { name: 'Jane' },
}

describe('createSendHandler', () => {
  test('throws for an unknown template', async () => {
    const fake = createFakeSendProvider()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog: setup(),
    })

    await expect(handler({ ...payload, templateName: 'does-not-exist' })).rejects.toThrow(
      'unknown template "does-not-exist"',
    )
    expect(fake.sent).toHaveLength(0)
  })

  test('throws when the send_log row names a provider this build does not have', async () => {
    const handler = createSendHandler({
      providerByName: () => null,
      sendLog: setup({ provider: 'ses' }),
    })

    await expect(handler(payload)).rejects.toThrow('unknown provider "ses"')
  })

  test('throws when the send_log row is missing', async () => {
    const handler = createSendHandler({
      providerByName: () => createFakeSendProvider(),
      sendLog: createSendLogRepo(openMailDatabase(':memory:')),
    })

    await expect(handler(payload)).rejects.toThrow('no send_log row')
  })

  test('sends through the provider the row names, rendered, and records the result', async () => {
    const fake = createFakeSendProvider({
      id: 'fake',
      providerMessageId: 'msg_99',
    })
    const other = createFakeSendProvider({ id: 'other' })
    const requested: string[] = []
    const sendLog = setup({ provider: 'fake' })
    const handler = createSendHandler({
      providerByName: (name) => {
        requested.push(name)
        return name === 'fake' ? fake : other
      },
      sendLog,
    })

    await handler({ ...payload, replyTo: 'reply@example.com' })

    expect(requested).toEqual(['fake'])
    expect(other.sent).toHaveLength(0)
    expect(fake.sent).toHaveLength(1)
    expect(fake.sent[0]).toMatchObject({
      from: 'no-reply@free-planning-poker.com',
      to: 'guest@example.com',
      replyTo: 'reply@example.com',
      subject: 'Hi',
    })
    expect(fake.sent[0]?.html).toContain('<')
    expect(fake.sent[0]?.text.length).toBeGreaterThan(0)
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      providerMessageId: 'msg_99',
      status: 'sent',
    })
  })

  test('tags the send with its template and who requested it', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog: setup(),
      sendBodies: createSendBodiesRepo(openMailDatabase(':memory:')),
    })

    await handler(payload)

    expect(fake.sent[0]?.tags).toEqual({
      template: 'fpp-sender',
      source: 'api',
    })
  })

  test("keeps the rendered mail, with a template's secrets redacted", async () => {
    const sendBodies = createSendBodiesRepo(openMailDatabase(':memory:'))
    const handler = createSendHandler({
      providerByName: () => createFakeSendProvider({ id: 'fake' }),
      sendLog: setup(),
      sendBodies,
    })

    await handler({
      ...payload,
      templateName: 'shutterflow-code',
      templateProps: { kind: 'sign-in', code: '482913', expiresInMinutes: 10 },
    })

    const stored = sendBodies.get('send-1')
    expect(stored?.html).toContain('[redacted]')
    expect(stored?.html).not.toContain('482913')
    expect(stored?.text).not.toContain('482913')
  })

  test('a body that cannot be stored never fails the job', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    const sendLog = setup()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog,
      sendBodies: {
        save: () => {
          throw new Error('SQLITE_BUSY')
        },
      },
    })

    await expect(handler(payload)).resolves.toBeUndefined()
    expect(sendLog.getSendLog('send-1')?.status).toBe('sent')
  })

  test('a failed send stores no body', async () => {
    const sendBodies = createSendBodiesRepo(openMailDatabase(':memory:'))
    const handler = createSendHandler({
      providerByName: () => createFakeSendProvider({ sendError: 'boom' }),
      sendLog: setup(),
      sendBodies,
    })

    await expect(handler(payload)).rejects.toThrow('boom')
    expect(sendBodies.get('send-1')).toBeNull()
  })

  test('a provider error throws and records nothing', async () => {
    const sendLog = setup()
    const handler = createSendHandler({
      providerByName: () => createFakeSendProvider({ sendError: 'rate_limit' }),
      sendLog,
    })

    await expect(handler(payload)).rejects.toThrow('rate_limit')
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      providerMessageId: null,
      status: null,
    })
  })

  test('a failed send releases its claim, so the retry sends', async () => {
    const sendLog = setup()
    const failing = createSendHandler({
      providerByName: () => createFakeSendProvider({ sendError: 'boom' }),
      sendLog,
    })
    const fake = createFakeSendProvider({ providerMessageId: 'msg_2' })
    const retry = createSendHandler({ providerByName: () => fake, sendLog })

    await expect(failing(payload)).rejects.toThrow('boom')
    await retry(payload)

    expect(fake.sent).toHaveLength(1)
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      providerMessageId: 'msg_2',
      status: 'sent',
    })
  })

  test('a fresh claim held by another worker throws without calling the provider', async () => {
    const sendLog = setup()
    expect(sendLog.claimSend('send-1', '1970-01-01T00:00:00.000Z')).toBeTruthy()
    const fake = createFakeSendProvider()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog,
    })

    await expect(handler(payload)).rejects.toThrow('another worker')
    expect(fake.sent).toHaveLength(0)
    expect(sendLog.getSendLog('send-1')!.status).toBe('sending')
  })

  test('a stale claim from a crashed worker is taken over', async () => {
    const db = openMailDatabase(':memory:')
    const sendLog = createSendLogRepo(db)
    sendLog.insertSendLog({
      id: 'send-1',
      recipients: ['guest@example.com'],
      provider: 'fake',
      requestedBy: 'api',
    })
    sendLog.claimSend('send-1', '1970-01-01T00:00:00.000Z')
    db.run('UPDATE send_log SET updated_at = ?', [
      new Date(Date.now() - SEND_CLAIM_STALE_MS - 60_000).toISOString(),
    ])
    const fake = createFakeSendProvider({ providerMessageId: 'msg_3' })
    const handler = createSendHandler({ providerByName: () => fake, sendLog })

    await handler(payload)

    expect(fake.sent).toHaveLength(1)
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      providerMessageId: 'msg_3',
      status: 'sent',
    })
  })

  test('a row already recorded as sent is skipped without calling the provider', async () => {
    const sendLog = setup()
    sendLog.recordProviderResult('send-1', {
      providerMessageId: 'msg_1',
      status: 'sent',
    })
    const fake = createFakeSendProvider()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog,
    })

    await handler(payload)

    expect(fake.sent).toHaveLength(0)
  })

  test('a row reconciled to delivered is still skipped — any recorded provider message id counts', async () => {
    const sendLog = setup()
    sendLog.recordProviderResult('send-1', {
      providerMessageId: 'msg_1',
      status: 'delivered',
      lastEvent: 'delivered',
    })
    const fake = createFakeSendProvider()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog,
    })

    await handler(payload)

    expect(fake.sent).toHaveLength(0)
  })

  test('a post-send recordProviderResult failure is swallowed, not retried — the claim keeps a retry from sending twice', async () => {
    const fake = createFakeSendProvider({ providerMessageId: 'msg_1' })
    const repo = setup()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog: {
        ...repo,
        // The write never lands — a real DB, on this exact failure, would
        // never have recorded "sent" either, so a retry's read genuinely
        // has no way to see this send as already done.
        recordProviderResult: () => {
          throw new Error('SQLITE_BUSY')
        },
      },
    })

    // The handler must not throw: a thrown error here is what the job
    // runner treats as "retry me", and retrying a send that already
    // succeeded is exactly the duplicate this guard exists to prevent.
    await handler(payload)
    expect(fake.sent).toHaveLength(1)

    // A second attempt falls through the providerMessageId guard but finds
    // the send still claimed, so it never reaches the provider again — not
    // even one without an idempotency key.
    await expect(handler(payload)).rejects.toThrow('another worker')
    expect(fake.sent).toHaveLength(1)
  })

  test('a second run after the provider message id is recorded sends nothing', async () => {
    const fake = createFakeSendProvider({ id: 'fake', providerMessageId: 'msg_4' })
    const sendLog = setup()
    const handler = createSendHandler({ providerByName: () => fake, sendLog })

    await handler(payload)
    await handler(payload)

    expect(fake.sent).toHaveLength(1)
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      providerMessageId: 'msg_4',
      status: 'sent',
    })
  })

  test("passes the send_log row id as the provider's idempotency key", async () => {
    const fake = createFakeSendProvider()
    const handler = createSendHandler({
      providerByName: () => fake,
      sendLog: setup(),
    })

    await handler({ ...payload, id: 'send-1' })

    expect(fake.sent[0]?.idempotencyKey).toBe('send-1')
  })
})

describe('send jobs on the runner', () => {
  const T0 = new Date()
  const later = (ms: number) => new Date(T0.getTime() + ms)

  function queued(extra: Partial<SendJobPayload> = {}) {
    const db = openMailDatabase(':memory:')
    const sendLog = createSendLogRepo(db)
    sendLog.insertSendLog({
      id: 'send-1',
      recipients: ['guest@example.com'],
      provider: 'fake',
      requestedBy: 'route',
    })
    const queue = createJobQueue({ db, claimedBy: 'a:1' })
    queue.enqueue({ kind: 'send', payload: { ...payload, ...extra }, now: T0 })
    const runnerFor = (provider: SendProvider, claimedBy = 'a:1') => {
      const runner = createJobRunner({ db, claimedBy, log: () => {} })
      runner.register(
        'send',
        createSendHandler({
          providerByName: () => provider,
          sendLog,
          sendBodies: createSendBodiesRepo(db),
        }),
      )
      return runner
    }
    const status = () => db.query<{ status: string }, []>('SELECT status FROM jobs').get()!.status
    return { db, queue, sendLog, runnerFor, status }
  }

  test('a failing provider is retried by the ladder and sends once when it recovers', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    let down = true
    const { runnerFor, status } = queued()
    const runner = runnerFor({
      id: 'fake',
      send: async (message) => {
        if (down) throw new Error('ses down')
        return fake.send(message)
      },
    })

    await runner.runOnce(later(0))
    expect(status()).toBe('pending')
    // Inside the first backoff nothing is due.
    expect(await runner.runOnce(later(30_000))).toBe(false)

    down = false
    await runner.runOnce(later(5 * 60_000))
    await runner.drain(later(60 * 60_000))

    expect(status()).toBe('done')
    expect(fake.sent).toHaveLength(1)
  })

  test('two runners over one table send once', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    const { runnerFor, status } = queued()

    await Promise.all([runnerFor(fake, 'a:1').drain(), runnerFor(fake, 'b:1').drain()])

    expect(fake.sent).toHaveLength(1)
    expect(status()).toBe('done')
  })

  test('an expired job sends nothing and is done', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    const { runnerFor, status, sendLog } = queued({
      expiresAt: new Date(T0.getTime() - 1).toISOString(),
    })

    await runnerFor(fake).drain()

    expect(fake.sent).toHaveLength(0)
    expect(status()).toBe('done')
    expect(sendLog.getSendLog('send-1')).toMatchObject({ status: 'failed', lastEvent: 'expired' })
  })

  test('a sensitive rate limit still parks without spending an attempt', async () => {
    const { db, runnerFor } = queued({ sensitiveSubject: true })
    const throttled = Object.assign(new Error('slow down 482913'), {
      name: 'TooManyRequestsException',
    })

    await runnerFor({
      id: 'fake',
      send: async () => {
        throw throttled
      },
    }).runOnce()

    expect(db.query('SELECT attempts, rate_limits, last_error FROM jobs').get()).toEqual({
      attempts: 0,
      rate_limits: 1,
      last_error: 'send failed (rate limit)',
    })
  })

  test('the send lane drains while another lane is stuck in a long job', async () => {
    const fake = createFakeSendProvider({ id: 'fake' })
    let markSent = () => {}
    const sentOnce = new Promise<void>((resolve) => {
      markSent = () => resolve()
    })
    const observed = {
      ...fake,
      send: async (...args: Parameters<typeof fake.send>) => {
        const result = await fake.send(...args)
        markSent()
        return result
      },
    }
    const { db, queue, runnerFor } = queued()
    queue.enqueue({ kind: 'classify', payload: {}, now: new Date(T0.getTime() - 1000) })
    const slow = createJobRunner({ db, claimedBy: 'a:1', log: () => {} })
    let release = () => {}
    slow.register('classify', () => new Promise<void>((resolve) => (release = resolve)))

    const stopSlow = startDrainLoop(slow, 5)
    const stopSend = startDrainLoop(runnerFor(observed), 5)
    await sentOnce
    void stopSlow()
    void stopSend()
    release()

    expect(fake.sent).toHaveLength(1)
  })
})

describe('stopping the drain loops', () => {
  // A runner whose one kind of handler stays open until released.
  function held(kind: string, jobs: number, db = openMailDatabase(':memory:')) {
    const queue = createJobQueue({ db, claimedBy: 'a:1' })
    const ids = Array.from({ length: jobs }, () => queue.enqueue({ kind, payload: {} }))
    const runner = createJobRunner({ db, claimedBy: 'a:1', queue, log: () => {} })
    const started: (() => void)[] = []
    runner.register(kind, () => new Promise<void>((resolve) => started.push(resolve)))
    const statuses = () => ids.map((id) => queue.getJob(id)?.status)
    return { db, runner, started, statuses }
  }

  test('claims no second job and settles only when the job in flight does', async () => {
    const { runner, started, statuses } = held('send', 2)
    const stop = startDrainLoop(runner, 5)

    let settled = false
    const stopping = stop().then(() => (settled = true))
    await Bun.sleep(20)
    expect(settled).toBe(false)

    started[0]?.()
    await stopping

    expect(started).toHaveLength(1)
    expect(statuses()).toEqual(['done', 'pending'])
  })

  test('a running jev_submission does not hold the drain', async () => {
    const jev = held('jev_submission', 2)
    const send = held('send', 1, jev.db)
    const stop = startDrainLanes({
      send: { runner: send.runner, intervalMs: 5 },
      background: { runner: jev.runner, intervalMs: 5 },
    })

    const stopping = stop()
    send.started[0]?.()
    await stopping

    expect(send.statuses()).toEqual(['done'])
    expect(jev.statuses()).toEqual(['pending', 'pending'])

    // The job left running finishes without another claim.
    jev.started[0]?.()
    await Bun.sleep(20)
    expect(jev.started).toHaveLength(1)
    expect(jev.statuses()).toEqual(['done', 'pending'])
  })
})

describe('a send job that ends failed', () => {
  function lane(send: SendProvider['send']) {
    const db = openMailDatabase(':memory:')
    const sendLog = createSendLogRepo(db)
    sendLog.insertSendLog({
      id: 'send-1',
      templateId: 'fpp-sender',
      recipients: ['guest@example.com'],
      provider: 'fake',
      requestedBy: 'route',
    })
    const queue = createJobQueue({ db, claimedBy: 'host:1' })
    const runner = createJobRunner({ db, claimedBy: 'host:1', queue, log: () => {} })
    registerSendJob(runner, { sendLog, providerByName: () => ({ id: 'fake', send }) })
    const jobId = queue.enqueue({ kind: 'send', payload })
    return { sendLog, queue, runner, jobId }
  }

  // Far enough apart that every rung of the backoff ladder is due again.
  const attemptAt = (n: number): Date => new Date(Date.now() + n * 48 * 60 * 60_000)

  test('reads failed in send_log only once the last attempt is spent', async () => {
    const { sendLog, queue, runner, jobId } = lane(async () => {
      throw new Error('boom')
    })

    for (let n = 1; n < JOB_MAX_ATTEMPTS; n++) await runner.runOnce(attemptAt(n))
    expect(queue.getJob(jobId)?.status).toBe('pending')
    expect(sendLog.getSendLog('send-1')?.status).toBeNull()

    await runner.runOnce(attemptAt(JOB_MAX_ATTEMPTS))

    expect(queue.getJob(jobId)?.status).toBe('failed')
    expect(sendLog.getSendLog('send-1')).toMatchObject({
      status: 'failed',
      lastEvent: 'attempts_exhausted',
    })
  })

  test('a send that succeeds on retry never reads failed', async () => {
    let calls = 0
    const { sendLog, runner } = lane(async () => {
      if (calls++ === 0) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
      return { providerMessageId: 'msg-2' }
    })

    await runner.runOnce(attemptAt(1))
    await runner.runOnce(attemptAt(2))

    expect(sendLog.getSendLog('send-1')).toMatchObject({
      status: 'sent',
      providerMessageId: 'msg-2',
    })
  })
})
