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

function setup({ deliver = true }: { deliver?: boolean } = {}) {
  const harness = createRouteHarness()
  const { gate, calls } = createFakeGate({ deliver })
  const app = new Elysia().use(createSySerendipityRoutes({ gate, outbox: harness.outbox }))
  const post = (key?: string) =>
    app.handle(
      new Request('http://localhost/sy-serendipity', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env['SECRET_KEY']}`,
          ...(key ? { 'idempotency-key': key } : {}),
        },
        body: JSON.stringify(body),
      }),
    )
  return { ...harness, gateCalls: calls, post }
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
})
