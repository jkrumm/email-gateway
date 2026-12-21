import { describe, expect, test } from 'bun:test'
import { TEMPLATE_IDS } from '../emails/registry'
import { JOB_MAX_ATTEMPTS, WIPED_PAYLOAD } from '../db/jobs'
import { recordTelemetry } from '../test/telemetry'
import { createRouteHarness } from '../test/route-harness'
import type { SendProvider } from '../providers/send-port'
import { createShutterflowRoutes } from './shutterflow'

const KEY = process.env['SHUTTERFLOW_SECRET_KEY'] ?? ''
const CODE = '482913'
const valid = {
  kind: 'sign-in',
  to: 'user@example.com',
  code: CODE,
  expiresInMinutes: 10,
}

function setup({
  keyConfigured = true,
  provider,
}: { keyConfigured?: boolean; provider?: SendProvider } = {}) {
  const harness = createRouteHarness({ provider })
  const app = createShutterflowRoutes({
    secretKey: keyConfigured ? KEY : undefined,
    fromEmail: 'Shutterflow <no-reply@shutterflow.example>',
    outbox: harness.outbox,
  })
  const post = (payload: unknown, token: string | null = KEY, idempotencyKey?: string) =>
    app.handle(
      new Request('http://localhost/shutterflow', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: JSON.stringify(payload),
      }),
    )
  return { ...harness, post }
}

// Everything written to stdout/stderr and to telemetry while `work` runs.
async function captureLogs(work: () => Promise<unknown>): Promise<string> {
  const lines: unknown[] = []
  const original = { log: console.log, warn: console.warn, error: console.error }
  const sink = (...args: unknown[]) => void lines.push(args.map((arg) => Bun.inspect(arg)))
  Object.assign(console, { log: sink, warn: sink, error: sink })
  const telemetry = recordTelemetry()
  try {
    await work()
  } finally {
    Object.assign(console, original)
    telemetry.stop()
  }
  return JSON.stringify([lines, telemetry.spans, telemetry.logs])
}

const echoingProvider: SendProvider = {
  id: 'ses',
  send: async ({ subject }) => {
    throw new Error(`rejected "${subject}"`)
  },
}

describe('POST /shutterflow', () => {
  test('202, one queued sensitive mail that expires with the code, nothing sent', async () => {
    const { post, fake, payloads, sendRows } = setup()
    const before = Date.now()
    const response = await post(valid)

    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ message: 'Code queued' })
    expect(fake.sent).toHaveLength(0)
    expect(sendRows()).toHaveLength(1)
    expect(payloads()).toHaveLength(1)
    expect(payloads()[0]).toMatchObject({
      to: 'user@example.com',
      from: 'Shutterflow <no-reply@shutterflow.example>',
      subject: `${CODE} is your Shutterflow sign-in code`,
      templateName: TEMPLATE_IDS.shutterflowCode,
      sensitiveSubject: true,
      wipePayloadOnFinish: true,
    })
    const expiresAt = Date.parse(payloads()[0]!.expiresAt!)
    expect(expiresAt).toBeGreaterThanOrEqual(before + 10 * 60_000)
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000)
    expect(JSON.stringify(sendRows())).not.toContain(CODE)
  })

  test('after the job ends, neither the jobs table nor a log holds the code', async () => {
    const { post, fake, runner, jobRows } = setup()
    const logs = await captureLogs(async () => {
      await post(valid)
      await runner.drain()
    })

    expect(fake.sent).toHaveLength(1)
    expect(jobRows()[0]).toMatchObject({ status: 'done', payload_json: WIPED_PAYLOAD })
    expect(JSON.stringify(jobRows())).not.toContain(CODE)
    expect(logs).not.toContain(CODE)
  })

  test('a provider that echoes the code leaks it nowhere, and the terminal job is wiped', async () => {
    const { post, runner, jobRows, db } = setup({ provider: echoingProvider })
    const logs = await captureLogs(async () => {
      await post(valid)
      await runner.runOnce()
      expect(jobRows()[0]).toMatchObject({ status: 'pending' })
      expect(jobRows()[0]?.last_error).toBe('send failed: Error')
      db.run('UPDATE jobs SET attempts = ?, next_attempt_at = NULL', [JOB_MAX_ATTEMPTS - 1])
      await runner.runOnce()
    })

    expect(jobRows()[0]).toMatchObject({ status: 'failed', payload_json: WIPED_PAYLOAD })
    expect(JSON.stringify(jobRows())).not.toContain(CODE)
    expect(logs).not.toContain(CODE)
  })

  test('an expired code is dropped: nothing sent, job done and wiped', async () => {
    const { post, fake, runner, jobRows, sendRows, db } = setup()
    await post(valid)
    db.run("UPDATE jobs SET payload_json = json_set(payload_json, '$.expiresAt', ?)", [
      new Date(Date.now() - 1000).toISOString(),
    ])
    const logs = await captureLogs(() => runner.drain())

    expect(fake.sent).toHaveLength(0)
    expect(jobRows()[0]).toMatchObject({ status: 'done', payload_json: WIPED_PAYLOAD })
    expect(sendRows()[0]).toMatchObject({ status: 'failed', lastEvent: 'expired' })
    expect(logs).toContain(`send job ${sendRows()[0]!.id} expired, dropped`)
    expect(logs).not.toContain(CODE)
    expect(logs).not.toContain(valid.to)
  })

  test('a repeated key queues one code', async () => {
    const { post, jobRows } = setup()
    await post(valid, KEY, 'row-1')
    const repeat = await post(valid, KEY, 'row-1')

    expect(repeat.status).toBe(202)
    expect(jobRows()).toHaveLength(1)
    expect((await post(valid, KEY, 'x'.repeat(256))).status).toBe(422)
  })

  test('a failed queue write is a 500 without the code in the log', async () => {
    const { post, db } = setup()
    db.run('DROP TABLE jobs')
    let status = 0
    const logs = await captureLogs(async () => {
      status = (await post(valid)).status
    })

    expect(status).toBe(500)
    expect(logs).not.toContain(CODE)
  })

  test('unset key -> 404, nothing queued', async () => {
    const { post, jobRows } = setup({ keyConfigured: false })
    expect((await post(valid)).status).toBe(404)
    expect(jobRows()).toEqual([])
  })

  test('missing or wrong bearer -> 401', async () => {
    const { post, jobRows } = setup()
    expect((await post(valid, null)).status).toBe(401)
    expect((await post(valid, 'nope')).status).toBe(401)
    expect(jobRows()).toEqual([])
  })

  test('the shared SECRET_KEY does not open it', async () => {
    const { post } = setup()
    expect((await post(valid, process.env['SECRET_KEY'])).status).toBe(401)
  })

  test.each([
    { ...valid, kind: 'other' },
    { ...valid, to: 'not-an-email' },
    { ...valid, code: '<script>' },
    { ...valid, expiresInMinutes: 0 },
  ])('invalid body -> 422', async (payload) => {
    const { post, jobRows } = setup()
    expect((await post(payload)).status).toBe(422)
    expect(jobRows()).toEqual([])
  })
})
