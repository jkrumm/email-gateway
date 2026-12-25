import { describe, expect, test } from 'bun:test'
import { Elysia } from 'elysia'
import { TEMPLATE_IDS } from '../emails/registry'
import { createFakeGate, createRouteHarness } from '../test/route-harness'
import { createSySerendipityRoutes } from './sy-serendipity'

const body = {
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  numberOfPeople: null,
  destination: null,
  duration: null,
  arrivalDate: null,
  departureDate: null,
  phone: null,
  message: 'Hello',
}

function setup({
  deliver = true,
  brokenCount = false,
}: { deliver?: boolean; brokenCount?: boolean } = {}) {
  const harness = createRouteHarness()
  const { gate, calls } = createFakeGate({ deliver })
  const outbox = brokenCount
    ? {
        ...harness.outbox,
        queuedRecipients: (): string[] => {
          throw new Error('no count')
        },
      }
    : harness.outbox
  const app = new Elysia().use(createSySerendipityRoutes({ gate, outbox }))
  const post = (key?: string, overrides: Partial<Record<keyof typeof body, string>> = {}) =>
    app.handle(
      new Request('http://localhost/sy-serendipity', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env['SECRET_KEY']}`,
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: JSON.stringify({ ...body, ...overrides }),
      }),
    )
  const recipients = (templateName: string) =>
    harness
      .payloads()
      .filter((payload) => payload.templateName === templateName)
      .map((payload) => payload.to)
  const confirmations = () => recipients(TEMPLATE_IDS.sySerendipityConfirmation)
  const requests = () => recipients(TEMPLATE_IDS.sySerendipityRequest)
  return { ...harness, gateCalls: calls, post, confirmations, requests }
}

describe('POST /sy-serendipity', () => {
  test("202, queues the receiver mail and the requester's confirmation", async () => {
    const { post, fake, payloads, sendRows } = setup()
    const response = await post()

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ message: 'Message received' })
    expect(fake.sent).toHaveLength(0)
    expect(sendRows()).toHaveLength(2)
    expect(payloads().map((payload) => [payload.templateName, payload.to])).toEqual([
      [TEMPLATE_IDS.sySerendipityRequest, 'sy-receiver@example.com'],
      [TEMPLATE_IDS.sySerendipityConfirmation, 'jane@example.com'],
    ])
    expect(payloads()[0]).toMatchObject({
      replyTo: 'Jane Doe <jane@example.com>',
      templateProps: { receivedAt: expect.any(String) },
    })
  })

  test('the receiver mail still renders the request time from the stored string', async () => {
    const { post, fake, runner } = setup()
    await post()
    await runner.drain()

    expect(fake.sent).toHaveLength(2)
    expect(fake.sent[0]?.text).toContain('(Madrid time)')
  })

  test('a held submission answers the same 202 and queues nothing', async () => {
    const { post, jobRows, sendRows } = setup({ deliver: false })
    const response = await post()

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ message: 'Message received' })
    expect(jobRows()).toEqual([])
    expect(sendRows()).toEqual([])
  })

  test('a repeated key adds nothing and skips the gate', async () => {
    const { post, gateCalls, jobRows } = setup()
    await post('row-1')

    expect((await post('row-1')).status).toBe(202)
    expect(gateCalls).toHaveLength(1)
    expect(jobRows()).toHaveLength(2)
    expect((await post('x'.repeat(256))).status).toBe(422)
  })

  test('one confirmation per address in 24 hours, whatever its case', async () => {
    const { post, confirmations, requests, db } = setup()
    await post()
    expect((await post(undefined, { email: 'JANE@Example.com' })).status).toBe(202)

    expect(requests()).toHaveLength(2)
    expect(confirmations()).toEqual(['jane@example.com'])

    db.run('UPDATE jobs SET created_at = ?', [new Date(Date.now() - 25 * 3_600_000).toISOString()])
    await post()
    expect(confirmations()).toHaveLength(2)
  })

  test('the 31st confirmation of a day is skipped, the owner mail is not', async () => {
    const { post, confirmations, requests } = setup()
    for (let index = 1; index <= 31; index++) {
      await post(undefined, { email: `guest${index}@example.com` })
    }

    expect(requests()).toHaveLength(31)
    expect(confirmations()).toHaveLength(30)
    expect(confirmations()).not.toContain('guest31@example.com')
  })

  test('a count that throws skips the confirmation and keeps the owner mail', async () => {
    const { post, confirmations, requests } = setup({ brokenCount: true })

    expect((await post()).status).toBe(202)
    expect(requests()).toHaveLength(1)
    expect(confirmations()).toEqual([])
  })

  test.each(['Jürgen', 'Ju\u0308rgen', 'Mary-Jane O’Neil', 'J. R.', 'Анна', 'प्रिया'])(
    'greets %s by name',
    async (firstName) => {
      const { post, fake, runner } = setup()
      await post(undefined, { firstName })
      await runner.drain()

      expect(fake.sent[1]?.text).toContain(`Dear ${firstName},`)
    },
  )

  test.each([
    'https://example.com/win',
    'example.com',
    'www.example。com',
    'Jane 2',
    'Jane\nDoe',
    'a'.repeat(41),
  ])('greets %j without a name', async (firstName) => {
    const { post, fake, runner } = setup()
    await post(undefined, { firstName })
    await runner.drain()

    expect(fake.sent[1]?.text).toContain('Hello,')
    expect(fake.sent[1]?.text).not.toContain('Dear')
    expect(fake.sent[1]?.text).not.toContain(firstName)
  })
})
