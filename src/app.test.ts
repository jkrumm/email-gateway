import { describe, expect, test } from 'bun:test'
import { createHealth } from 'basalt-server/lifecycle'
import { createApp, app } from './app'
import { createApiRoutes } from './api/plugin'
import { openMailDatabase } from './db/mail-client'
import { createSendLogRepo } from './db/send-log'
import { createMailSubmissionsRepo } from './db/mail-submissions'
import { createJobQueue } from './db/jobs'
import { createSesWebhookRoutes } from './routes/ses-webhook'
import { SNS_REGION, SNS_TOPIC_ARN } from './test/sns-fixture'

const TEST_API_KEY = 'test-api-key-0123456789abcdefghijklmnop'
const MAIL_HOST = 'mail.test'

// A real, configured /api app mounted behind the gate via createApp's own
// `api` seam — the app factory takes its dependencies as parameters, so the
// gate is exercised against a real bearer-guarded route rather than a
// throwaway one.
function gatedApiApp(mailHost: string | undefined) {
  const db = openMailDatabase(':memory:')
  const api = createApiRoutes({
    apiKey: TEST_API_KEY,
    mailSubmissions: createMailSubmissionsRepo(db),
    jobs: createJobQueue({ db, claimedBy: 'test:1' }),
  })
  return createApp({ mailHost, api })
}

function hostRequest(path: string, host: string, init: RequestInit = {}) {
  return new Request(`http://${host}${path}`, {
    ...init,
    headers: { host, ...(init.headers ?? {}) },
  })
}

function bearerHeaders(host: string) {
  return { host, authorization: `Bearer ${TEST_API_KEY}` }
}

describe('app', () => {
  test('GET /health answers the lifecycle body', async () => {
    const response = await app.handle(new Request('http://localhost/health'))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ status: 'ok', version: 'unknown', reasons: [] })
  })

  test('HEAD /health answers 200, as a probe that sends HEAD expects', async () => {
    await app.modules
    const response = await app.handle(new Request('http://localhost/health', { method: 'HEAD' }))

    expect(response.status).toBe(200)
    expect(await response.text()).toBe('')
  })

  test('GET /health answers what the injected health says, 503 while draining', async () => {
    const health = createHealth('0123abc')
    const gated = createApp({ health })

    const ok = await gated.handle(new Request('http://localhost/health'))
    expect(await ok.json()).toEqual({ status: 'ok', version: '0123abc', reasons: [] })

    health.drain()
    const draining = await gated.handle(new Request('http://localhost/health'))
    expect(draining.status).toBe(503)
    expect(await draining.json()).toMatchObject({ status: 'draining', version: '0123abc' })
  })

  test.each([
    ['/fpp', undefined],
    ['/fpp', 'Bearer wrong-token'],
    ['/fpp-daily-analytics', undefined],
    ['/fpp-daily-analytics', 'Bearer wrong-token'],
    ['/sy-serendipity', undefined],
    ['/sy-serendipity', 'Bearer wrong-token'],
  ])('POST %s with authorization %p returns 401 Unauthorized', async (path, authorization) => {
    // A body the route accepts, so the guard (not validation) answers.
    const bodies: Record<string, unknown> = {
      '/fpp': { name: 'Test', email: 'test@example.com', subject: 'Hi', message: 'Hello' },
      '/fpp-daily-analytics': {
        votes: 1,
        estimations: 1,
        rooms: 1,
        unique_users: 1,
        page_views: 1,
      },
      '/sy-serendipity': {
        firstName: null,
        lastName: null,
        email: 'test@example.com',
        numberOfPeople: null,
        destination: null,
        duration: null,
        arrivalDate: null,
        departureDate: null,
        phone: null,
        message: null,
      },
    }
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(bodies[path]),
      }),
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe('Bearer')
    expect(await response.json()).toMatchObject({ status: 401, title: 'Unauthorized' })
  })

  test('POST /sy-serendipity with valid bearer but invalid body returns 422', async () => {
    const response = await app.handle(
      new Request('http://localhost/sy-serendipity', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${process.env['SECRET_KEY']}`,
        },
        body: JSON.stringify({}),
      }),
    )

    expect(response.status).toBe(422)
  })
})

describe('MAIL_HOST gate', () => {
  test('unset MAIL_HOST -> the gated /api door answers on any Host', async () => {
    const gatedApp = gatedApiApp(undefined)

    const response = await gatedApp.handle(
      hostRequest('/api/stats', 'public.test', {
        headers: bearerHeaders('public.test'),
      }),
    )

    expect(response.status).toBe(200)
  })

  test('set MAIL_HOST -> a mismatching Host 404s the gated /api door', async () => {
    const gatedApp = gatedApiApp(MAIL_HOST)

    const response = await gatedApp.handle(
      hostRequest('/api/stats', 'public.test', {
        headers: bearerHeaders('public.test'),
      }),
    )

    expect(response.status).toBe(404)
  })

  test('set MAIL_HOST -> the matching Host still reaches /api', async () => {
    const gatedApp = gatedApiApp(MAIL_HOST)

    const withBearer = await gatedApp.handle(
      hostRequest('/api/stats', MAIL_HOST, {
        headers: bearerHeaders(MAIL_HOST),
      }),
    )
    expect(withBearer.status).toBe(200)

    const withoutBearer = await gatedApp.handle(hostRequest('/api/stats', MAIL_HOST))
    expect(withoutBearer.status).toBe(401)
  })

  test('set MAIL_HOST -> the SES webhook still answers on a Host that fails the gate', async () => {
    const ses = createSesWebhookRoutes({
      topicArn: SNS_TOPIC_ARN,
      region: SNS_REGION,
      sendLog: createSendLogRepo(openMailDatabase(':memory:')),
    })
    const gated = createApp({ mailHost: MAIL_HOST, ses })

    const webhook = await gated.handle(
      hostRequest('/webhooks/ses', 'other.test', {
        method: 'POST',
        body: '{not json',
      }),
    )
    const api = await gated.handle(
      hostRequest('/api/templates', 'other.test', {
        headers: bearerHeaders('other.test'),
      }),
    )

    // 400 = the route itself ran (bad JSON), not the gate's 404.
    expect(webhook.status).toBe(400)
    expect(api.status).toBe(404)
  })

  test('each key opens its own routes only, and the public doors need no token', async () => {
    const send = process.env['SECRET_KEY']
    const read = process.env['SY_SERENDIPITY_READ_KEY']
    const shutterflow = process.env['SHUTTERFLOW_SECRET_KEY']
    const status = async (method: string, path: string, key?: string) =>
      (
        await app.handle(
          new Request(`http://localhost${path}`, {
            method,
            headers: {
              'content-type': 'application/json',
              ...(key ? { authorization: `Bearer ${key}` } : {}),
            },
            ...(method === 'POST' ? { body: '{}' } : {}),
          }),
        )
      ).status

    // The read key and the shutterflow key open no send route; the send key opens neither of theirs.
    expect(await status('POST', '/fpp', read)).toBe(401)
    expect(await status('POST', '/fpp', shutterflow)).toBe(401)
    expect(await status('POST', '/sy-serendipity', read)).toBe(401)
    expect(await status('GET', '/sy-serendipity/requests', send)).toBe(401)
    expect(await status('POST', '/shutterflow', send)).toBe(401)
    // The right key gets past the guard (an empty body is then a 422, never a 401).
    expect(await status('POST', '/fpp', send)).toBe(422)
    expect(await status('POST', '/sy-serendipity', send)).toBe(422)
    expect(await status('GET', '/sy-serendipity/requests', read)).toBe(200)
    // Public: no token needed, and never a 401.
    expect(await status('GET', '/health')).toBe(200)
    expect(await status('POST', '/jkrumm-contact')).not.toBe(401)
    expect(await status('POST', '/webhooks/ses')).not.toBe(401)
    expect(await status('GET', '/app/session')).not.toBe(401)
  })

  test('the send routes and /health stay reachable on any Host when gated', async () => {
    const gatedApp = gatedApiApp(MAIL_HOST)

    const health = await gatedApp.handle(hostRequest('/health', 'public.test'))
    expect(health.status).toBe(200)

    // 401 (the send routes' own bearer guard), not 404 — reachable regardless.
    const send = await gatedApp.handle(
      hostRequest('/fpp', 'public.test', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Test',
          email: 'test@example.com',
          subject: 'Hi',
          message: 'Hello',
        }),
      }),
    )
    expect(send.status).toBe(401)
  })
})
