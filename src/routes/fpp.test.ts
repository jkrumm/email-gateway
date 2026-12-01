import { describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { TEMPLATE_IDS } from '../emails/registry'
import { createRouteOutbox } from '../services/route-send'
import type { gateSubmission } from '../spam/gate'
import { createFakeGate, createRouteHarness } from '../test/route-harness'
import { createFppRoutes } from './fpp'

const contact = { name: 'Jane', email: 'jane@example.com', subject: 'Hi', message: 'Hello' }
const analytics = { votes: 1, estimations: 2, rooms: 3, unique_users: 4, page_views: 5 }

function setup({ deliver = true, gate }: { deliver?: boolean; gate?: typeof gateSubmission } = {}) {
  const harness = createRouteHarness()
  const fakeGate = createFakeGate({ deliver })
  const app = new Elysia().use(
    createFppRoutes({ gate: gate ?? fakeGate.gate, outbox: harness.outbox }),
  )
  const request = (path: string, body: unknown, key?: string) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env.SECRET_KEY}`,
          ...(key === undefined ? {} : { 'idempotency-key': key }),
        },
        body: JSON.stringify(body),
      }),
    )
  return {
    ...harness,
    gateCalls: fakeGate.calls,
    post: (key?: string) => request('/fpp', contact, key),
    postAnalytics: (key?: string) => request('/fpp-daily-analytics', analytics, key),
  }
}

describe('POST /fpp', () => {
  test('202, nothing sent during the request, one send_log row and job per mail', async () => {
    const { post, fake, jobRows, payloads, sendRows } = setup()
    const response = await post()

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ message: 'FPP contact emails queued' })
    expect(fake.sent).toHaveLength(0)
    expect(jobRows().map((row) => [row.kind, row.status])).toEqual([
      ['send', 'pending'],
      ['send', 'pending'],
    ])
    expect(payloads().map((payload) => [payload.templateName, payload.to])).toEqual([
      [TEMPLATE_IDS.fppSender, 'jane@example.com'],
      [TEMPLATE_IDS.fppReceiver, 'receiver@example.com'],
    ])
    expect(payloads()[1]?.replyTo).toBe('Jane <jane@example.com>')
    expect(sendRows().map((row) => [row.requestedBy, row.status])).toEqual([
      ['route', null],
      ['route', null],
    ])
  })

  test('the queued jobs send both mails', async () => {
    const { post, fake, runner } = setup()
    await post()
    await runner.drain()

    expect(fake.sent.map((mail) => mail.to)).toEqual(['jane@example.com', 'receiver@example.com'])
    expect(fake.sent[1]?.html).toContain('Hello')
  })

  test('a failing confirmation never blocks the receiver copy', async () => {
    const delivered: string[] = []
    const harness = createRouteHarness({
      provider: {
        id: 'ses',
        send: async ({ to }) => {
          if (to === 'jane@example.com') throw new Error('rejected')
          delivered.push(to)
          return { providerMessageId: 'm1' }
        },
      },
    })
    const app = createFppRoutes({ gate: createFakeGate().gate, outbox: harness.outbox })
    await app.handle(
      new Request('http://localhost/fpp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env.SECRET_KEY}`,
        },
        body: JSON.stringify(contact),
      }),
    )
    await harness.runner.drain()

    expect(delivered).toEqual(['receiver@example.com'])
    expect(harness.jobRows().map((row) => row.status)).toEqual(['pending', 'done'])
  })

  test('a suppressed submission answers the same 202 and queues nothing', async () => {
    const delivered = await setup().post()
    const { post, jobRows, sendRows } = setup({ deliver: false })
    const suppressed = await post()

    expect(suppressed.status).toBe(delivered.status)
    expect(await suppressed.json()).toEqual(await delivered.json())
    expect(jobRows()).toEqual([])
    expect(sendRows()).toEqual([])
  })

  test('a repeated key adds nothing and does not run the gate again', async () => {
    const { post, gateCalls, jobRows, sendRows } = setup()
    const first = await post('row-1')
    const repeat = await post('row-1')

    expect(repeat.status).toBe(202)
    expect(await repeat.json()).toEqual(await first.json())
    expect(gateCalls).toHaveLength(1)
    expect(jobRows()).toHaveLength(2)
    expect(sendRows()).toHaveLength(2)
  })

  test('the key row holds the send_log ids it created', async () => {
    const { post, idempotency, sendRows } = setup()
    await post('row-1')

    expect(idempotency.find('/fpp', 'row-1')?.sort()).toEqual(
      sendRows()
        .map((row) => row.id)
        .sort(),
    )
  })

  test('a suppressed key stays suppressed without a second gate run', async () => {
    const { post, gateCalls, idempotency } = setup({ deliver: false })
    await post('row-1')
    await post('row-1')

    expect(gateCalls).toHaveLength(1)
    expect(idempotency.find('/fpp', 'row-1')).toEqual([])
  })

  test('the same key on another route is independent', async () => {
    const { post, postAnalytics, jobRows } = setup()
    await post('row-1')
    await postAnalytics('row-1')

    expect(jobRows()).toHaveLength(3)
  })

  test('requests without a key are never deduplicated', async () => {
    const { post, jobRows } = setup()
    await post()
    await post()

    expect(jobRows()).toHaveLength(4)
  })

  test('two concurrent requests with one key enqueue once', async () => {
    let release = () => {}
    const bothInGate = new Promise<void>((resolve) => (release = resolve))
    let entered = 0
    const { post, jobRows } = setup({
      gate: (async ({ deliver }) => {
        if (++entered === 2) release()
        await bothInGate
        await deliver({ subjectPrefix: '' })
        return { delivered: true }
      }) as typeof gateSubmission,
    })
    const responses = await Promise.all([post('row-1'), post('row-1')])

    expect(responses.map((response) => response.status)).toEqual([202, 202])
    expect(jobRows()).toHaveLength(2)
  })

  test.each(['', 'x'.repeat(256), 'caf\u00e9', 'a\tb'])('key %p -> 422', async (key) => {
    const { post, gateCalls, jobRows } = setup()
    // An empty header value is dropped by some clients; Request keeps it.
    expect((await post(key)).status).toBe(422)
    expect(gateCalls).toHaveLength(0)
    expect(jobRows()).toEqual([])
  })

  test('a 255 character key is accepted', async () => {
    expect((await setup().post('x'.repeat(255))).status).toBe(202)
  })

  test('a failed enqueue commits nothing, so the retry sends', async () => {
    const harness = createRouteHarness()
    let calls = 0
    const outbox = createRouteOutbox({
      db: harness.db,
      sendLog: harness.sendLog,
      idempotency: harness.idempotency,
      jobs: {
        ...harness.jobs,
        enqueue: (input) => {
          if (++calls === 2) throw new Error('SQLITE_BUSY')
          return harness.jobs.enqueue(input)
        },
      },
    })
    const app = createFppRoutes({ gate: createFakeGate().gate, outbox })
    const post = () =>
      app.handle(
        new Request('http://localhost/fpp', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${process.env.SECRET_KEY}`,
            'idempotency-key': 'row-1',
          },
          body: JSON.stringify(contact),
        }),
      )

    expect((await post()).status).toBe(500)
    expect(harness.jobRows()).toEqual([])
    expect(harness.sendRows()).toEqual([])
    expect(harness.idempotency.find('/fpp', 'row-1')).toBeNull()

    expect((await post()).status).toBe(202)
    expect(harness.jobRows()).toHaveLength(2)
  })
})

describe('POST /fpp-daily-analytics', () => {
  test('queues one mail, sends nothing in the request, answers 202 for its caller', async () => {
    const { postAnalytics, fake, jobRows, payloads, sendRows } = setup()
    const response = await postAnalytics()

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ message: 'Daily analytic emails queued' })
    expect(fake.sent).toHaveLength(0)
    expect(jobRows()).toHaveLength(1)
    expect(sendRows()).toHaveLength(1)
    expect(payloads()[0]).toMatchObject({
      templateName: TEMPLATE_IDS.fppDailyAnalytics,
      templateProps: analytics,
    })
  })

  test('a repeated key adds nothing; a bad key is 422', async () => {
    const { postAnalytics, jobRows } = setup()
    await postAnalytics('day-1')
    await postAnalytics('day-1')

    expect(jobRows()).toHaveLength(1)
    expect((await postAnalytics('x'.repeat(256))).status).toBe(422)
  })
})
