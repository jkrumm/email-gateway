import { describe, expect, test } from 'bun:test'
import { createApiRoutes } from './plugin'
import { openMailDatabase } from '../db/mail-client'
import { createMailSubmissionsRepo } from '../db/mail-submissions'
import { createSendLogRepo } from '../db/send-log'
import { createSendBodiesRepo } from '../db/send-bodies'
import { createSesAccountRepo } from '../db/ses-account'
import type { SesSuppressions } from '../providers/ses/suppressions'
import { createTemplatesRepo } from '../db/templates'
import { createJobQueue } from '../db/jobs'
import { TEMPLATE_IDS } from '../emails/registry'

const API_KEY = 'local-api-key-0123456789abcdefghijklmnop'

// A default parameter would also fire for an *explicit* `undefined`, which
// is exactly the case the "key unset" test needs to express — so this takes
// a plain positional argument instead of a defaulted options object.
function testApp(
  apiKey: string | undefined,
  { suppressions }: { suppressions?: SesSuppressions } = {},
) {
  const db = openMailDatabase(':memory:')
  const mailSubmissions = createMailSubmissionsRepo(db)
  const templates = createTemplatesRepo(db)
  const sendLog = createSendLogRepo(db)
  const sendBodies = createSendBodiesRepo(db)
  const sesAccount = createSesAccountRepo(db)
  const jobs = createJobQueue({ db, claimedBy: 'test:1' })

  const app = createApiRoutes({
    apiKey,
    db,
    mailSubmissions,
    templates,
    sendLog,
    sendBodies,
    sesAccount,
    ...(suppressions ? { suppressions } : {}),
    jobs,
  })

  return { app, mailSubmissions, jobs, templates, sendLog, sendBodies, sesAccount }
}

function authHeaders(key = API_KEY) {
  return { authorization: `Bearer ${key}` }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

describe('API auth', () => {
  test('API_KEY unset -> every /api route 404s', async () => {
    const { app } = testApp(undefined)

    const response = await app.handle(new Request('http://localhost/api/stats'))

    expect(response.status).toBe(404)
  })

  test('wrong key -> 401', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/stats', {
        headers: authHeaders('wrong-key-0123456789'),
      }),
    )

    expect(response.status).toBe(401)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
    expect(await json(response)).toEqual({
      type: 'unauthorized',
      title: 'Unauthorized',
      status: 401,
      detail: 'A valid bearer token is required.',
    })
  })

  test('missing bearer -> 401', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(new Request('http://localhost/api/stats'))

    expect(response.status).toBe(401)
  })
})

describe('GET /api/openapi/json', () => {
  test('401 without the key', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(new Request('http://localhost/api/openapi/json'))

    expect(response.status).toBe(401)
  })

  test('the document of /api behind the key, without itself', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/openapi/json', { headers: authHeaders() }),
    )
    const document = (await json(response)) as {
      openapi: string
      info: { title: string }
      paths: Record<string, unknown>
    }

    expect(response.status).toBe(200)
    expect(document.openapi).toBe('3.1.2')
    expect(document.info.title).toBe('email-gateway API')
    expect(Object.keys(document.paths)).toContain('/api/sends')
    expect(Object.keys(document.paths)).not.toContain('/api/openapi/json')
  })
})

describe('the mail routes are gone from the send door', () => {
  test('every mail, topic and sync route answers 404 with a valid key', async () => {
    const { app } = testApp(API_KEY)
    const routes: [string, string][] = [
      ['GET', '/api/accounts'],
      ['GET', '/api/messages'],
      ['GET', '/api/messages/msg-1'],
      ['POST', '/api/messages/msg-1/flags'],
      ['POST', '/api/messages/msg-1/move'],
      ['GET', '/api/threads/t-1'],
      ['GET', '/api/threads/t-1/summary'],
      ['GET', '/api/search?q=hello'],
      ['POST', '/api/drafts'],
      ['GET', '/api/needs-action'],
      ['GET', '/api/topics'],
      ['GET', '/api/topics/topic-1'],
      ['POST', '/api/sync'],
    ]

    for (const [method, path] of routes) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, { method, headers: authHeaders() }),
      )
      expect([method, path, response.status]).toEqual([method, path, 404])
    }
  })
})

describe('GET /api/submissions', () => {
  test('filters by verdict', async () => {
    const { app, mailSubmissions } = testApp(API_KEY)
    mailSubmissions.insertSubmission({
      source: 'fpp',
      verdict: 'legit',
      confidence: 0.9,
      reason: 'r',
      model: 'm',
      delivered: true,
      submission: {},
    })
    mailSubmissions.insertSubmission({
      source: 'fpp',
      verdict: 'spam',
      confidence: 0.9,
      reason: 'r',
      model: 'm',
      delivered: false,
      submission: {},
    })

    const response = await app.handle(
      new Request('http://localhost/api/submissions?verdict=spam', {
        headers: authHeaders(),
      }),
    )
    const body = (await json(response)) as { data: { verdict: string }[] }
    expect(body.data.map((r) => r.verdict)).toEqual(['spam'])
  })

  test('a garbage cursor is a clean 400, not a 500', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/submissions?cursor=not-a-real-cursor', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(400)
    expect(await json(response)).toEqual({ error: 'invalid_cursor' })
  })
})

describe('GET /api/stats', () => {
  test('returns jevComparison and jobs', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/stats', { headers: authHeaders() }),
    )
    const body = (await json(response)) as {
      jevComparison: unknown
      jobs: { pending: number; failed: number }
    }

    expect(response.status).toBe(200)
    expect(body).toHaveProperty('jevComparison')
    expect(body.jobs).toEqual({ pending: 0, failed: 0 })
    expect(body).not.toHaveProperty('messages')
    expect(body).not.toHaveProperty('accounts')
  })
})

describe('GET /api query values', () => {
  function status(path: string) {
    const { app } = testApp(API_KEY)
    return app
      .handle(new Request(`http://localhost${path}`, { headers: authHeaders() }))
      .then((response) => response.status)
  }

  test('a fractional limit is 422', async () => {
    expect(await status('/api/submissions?limit=2.5')).toBe(422)
    expect(await status('/api/send-log?limit=2.5')).toBe(422)
  })

  test('a since that does not parse is 422; a date alone is accepted', async () => {
    expect(await status('/api/stats?since=garbage')).toBe(422)
    expect(await status('/api/stats?since=2026-12-01')).toBe(200)
  })
})

describe('GET /api/jobs/:id', () => {
  test("404 for an unknown id, 200 with the job's state otherwise", async () => {
    const { app, jobs } = testApp(API_KEY)

    const missing = await app.handle(
      new Request('http://localhost/api/jobs/missing', {
        headers: authHeaders(),
      }),
    )
    expect(missing.status).toBe(404)

    const id = jobs.enqueue({ kind: 'prune_send_bodies', payload: {} })
    const response = await app.handle(
      new Request(`http://localhost/api/jobs/${id}`, {
        headers: authHeaders(),
      }),
    )
    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({
      id,
      kind: 'prune_send_bodies',
      status: 'pending',
    })
  })
})

describe('POST /api/sends', () => {
  test('404 for an unknown template id', async () => {
    const { app, sendLog } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/sends', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          templateId: 'missing',
          to: 'jane@example.com',
          templateProps: {},
        }),
      }),
    )

    expect(response.status).toBe(404)
    expect(sendLog.listSendLog().data).toHaveLength(0)
  })

  test('inserts an agent send_log row, enqueues a send job and defaults the subject', async () => {
    const { app, sendLog, jobs } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/sends', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          templateId: TEMPLATE_IDS.fppSender,
          to: 'jane@example.com',
          templateProps: { name: 'Jane' },
        }),
      }),
    )

    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body['enqueued']).toBe(true)

    expect(sendLog.getSendLog(body['sendLogId'] as string)).toMatchObject({
      templateId: TEMPLATE_IDS.fppSender,
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'agent',
    })
    expect(jobs.getJob(body['jobId'] as string)).toMatchObject({
      kind: 'send',
      status: 'pending',
    })
  })

  test('rejects a malformed recipient address', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/sends', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          templateId: TEMPLATE_IDS.fppSender,
          to: 'not-an-email',
          templateProps: {},
        }),
      }),
    )

    expect(response.status).toBe(422)
  })

  test("rejects an omitted templateProps instead of mailing the template's preview props", async () => {
    const { app, sendLog } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/sends', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          templateId: TEMPLATE_IDS.fppSender,
          to: 'jane@example.com',
        }),
      }),
    )

    expect(response.status).toBe(422)
    expect(sendLog.listSendLog().data).toHaveLength(0)
  })
})

describe('removed legacy /api/emails* aliases', () => {
  test('404 now', async () => {
    const { app } = testApp(API_KEY)

    for (const path of ['/api/emails', '/api/emails/msg-1']) {
      const response = await app.handle(
        new Request(`http://localhost${path}`, { headers: authHeaders() }),
      )
      expect(response.status).toBe(404)
    }
  })
})

describe('GET /api/templates', () => {
  test('lists every template row', async () => {
    const { app, templates } = testApp(API_KEY)
    templates.upsertTemplate({ id: 'welcome', name: 'Welcome' })
    templates.upsertTemplate({ id: 'digest', name: 'Digest' })

    const response = await app.handle(
      new Request('http://localhost/api/templates', { headers: authHeaders() }),
    )

    expect(response.status).toBe(200)
    const body = (await response.json()) as { id: string }[]
    expect(body.map((t) => t.id).toSorted()).toEqual(['digest', 'welcome'])
  })
})

describe('GET /api/templates/:id/preview', () => {
  test('404 for an unknown template id', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/templates/missing/preview', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(404)
    expect(await json(response)).toEqual({ error: 'not_found' })
  })

  test('renders the registry template as html', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request(`http://localhost/api/templates/${TEMPLATE_IDS.fppSender}/preview?width=375`, {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
    const body = await response.text()
    expect(body.length).toBeGreaterThan(0)
    // Opted out of Cloudflare's Email Address Obfuscation.
    expect(response.headers.get('cache-control')).toContain('no-transform')
    expect(body).toContain('</head><!--email_off-->')
    expect(body).toContain('<!--/email_off--></html>')
  })
})

describe('POST /api/templates/:id/test-send', () => {
  test('404 for an unknown template id', async () => {
    const { app, sendLog } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/templates/missing/test-send', {
        method: 'POST',
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(404)
    expect(sendLog.listSendLog().data).toHaveLength(0)
  })

  test('inserts a send_log row, enqueues a send job and records the test send', async () => {
    const { app, sendLog, templates, jobs } = testApp(API_KEY)
    templates.upsertTemplate({
      id: TEMPLATE_IDS.fppSender,
      name: 'FPP – contact confirmation',
    })

    const response = await app.handle(
      new Request(`http://localhost/api/templates/${TEMPLATE_IDS.fppSender}/test-send`, {
        method: 'POST',
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    const body = await json(response)
    expect(body['enqueued']).toBe(true)
    expect(typeof body['sendLogId']).toBe('string')
    expect(typeof body['jobId']).toBe('string')

    expect(sendLog.getSendLog(body['sendLogId'] as string)).toMatchObject({
      templateId: TEMPLATE_IDS.fppSender,
      recipients: ['receiver@example.com'],
      provider: 'ses',
      requestedBy: 'test-send',
      status: null,
    })
    expect(jobs.getJob(body['jobId'] as string)).toMatchObject({
      kind: 'send',
      status: 'pending',
    })
    expect(templates.getTemplate(TEMPLATE_IDS.fppSender)?.lastTestSendAt).not.toBeNull()
  })
})

describe('GET /api/send-log', () => {
  test('filters by templateId and paginates newest-first', async () => {
    const { app, sendLog } = testApp(API_KEY)
    sendLog.insertSendLog({
      id: 'log-welcome',
      templateId: 'welcome',
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'route',
    })
    sendLog.insertSendLog({
      id: 'log-digest',
      templateId: 'digest',
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'route',
    })

    const response = await app.handle(
      new Request('http://localhost/api/send-log?templateId=welcome', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    const body = (await json(response)) as { data: { id: string }[] }
    expect(body.data.map((row) => row.id)).toEqual(['log-welcome'])
  })

  test('a garbage cursor is a clean 400, not a 500', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/send-log?cursor=not-a-real-cursor', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(400)
    expect(await json(response)).toEqual({ error: 'invalid_cursor' })
  })
})

describe('GET /api/sends/stats', () => {
  test('returns daily buckets and rates, defaulting to 30 days', async () => {
    const { app, sendLog } = testApp(API_KEY)
    sendLog.insertSendLog({
      id: 's1',
      templateId: 'fpp-sender',
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'route',
    })
    sendLog.recordProviderResult('s1', { providerMessageId: 'm1', status: 'delivered' })

    const response = await app.handle(
      new Request('http://localhost/api/sends/stats', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    const body = (await json(response)) as {
      days: number
      daily: { templateId: string; status: string; count: number }[]
      rates: { last7Days: object }
    }
    expect(body.days).toBe(30)
    expect(body.daily).toEqual([
      expect.objectContaining({
        templateId: 'fpp-sender',
        status: 'delivered',
        count: 1,
      }),
    ])
    expect(body.rates.last7Days).toEqual({
      sends: 1,
      bounceRate: 0,
      complaintRate: 0,
    })
  })

  test('honours ?days= and rejects more than 90', async () => {
    const { app } = testApp(API_KEY)
    const get = (query: string) =>
      app.handle(
        new Request(`http://localhost/api/sends/stats${query}`, {
          headers: authHeaders(),
        }),
      )

    expect(((await json(await get('?days=7'))) as { days: number }).days).toBe(7)
    expect((await get('?days=91')).status).toBe(422)
    expect((await get('?days=0')).status).toBe(422)
  })

  test('is bearer-protected', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(new Request('http://localhost/api/sends/stats'))

    expect(response.status).toBe(401)
  })
})

describe('GET /api/sends/:id', () => {
  test('returns the entry with its events and stored body', async () => {
    const { app, sendLog, sendBodies } = testApp(API_KEY)
    sendLog.insertSendLog({
      id: 's1',
      templateId: 'fpp-sender',
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'route',
    })
    sendLog.recordProviderResult('s1', { providerMessageId: 'm1', status: 'sent' })
    sendLog.recordProviderEvent('ses', 'm1', {
      eventType: 'Bounce',
      status: 'bounced',
      lastEvent: 'bounced:Permanent',
      occurredAt: '2026-10-14T08:00:03.000Z',
      bounceType: 'Permanent',
      diagnosticCode: 'smtp; 550 5.1.1 user unknown',
    })
    sendBodies.save({ sendId: 's1', html: '<p>hi</p>', text: 'hi' })

    const response = await app.handle(
      new Request('http://localhost/api/sends/s1', { headers: authHeaders() }),
    )

    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({
      id: 's1',
      status: 'bounced',
      bounceType: 'Permanent',
      diagnosticCode: 'smtp; 550 5.1.1 user unknown',
      events: [{ eventType: 'Bounce', occurredAt: '2026-10-14T08:00:03.000Z' }],
      body: { html: '<p>hi</p>', text: 'hi', storedAt: expect.any(String) },
    })
  })

  test('body is null when none is stored', async () => {
    const { app, sendLog } = testApp(API_KEY)
    sendLog.insertSendLog({
      id: 's1',
      recipients: ['jane@example.com'],
      provider: 'ses',
      requestedBy: 'route',
    })

    const response = await app.handle(
      new Request('http://localhost/api/sends/s1', { headers: authHeaders() }),
    )

    expect(await json(response)).toMatchObject({ events: [], body: null })
  })

  test('404 for an unknown id', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/sends/nope', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(404)
    expect(await json(response)).toEqual({ error: 'not_found' })
  })
})

describe('GET /api/ses/account', () => {
  test('404 until the ses_account job has stored a snapshot', async () => {
    const { app } = testApp(API_KEY)

    const response = await app.handle(
      new Request('http://localhost/api/ses/account', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(404)
  })

  test('returns the stored snapshot', async () => {
    const { app, sesAccount } = testApp(API_KEY)
    sesAccount.save({
      sendingEnabled: true,
      enforcementStatus: 'HEALTHY',
      productionAccess: true,
      max24HourSend: 50000,
      maxSendRate: 14,
      sentLast24Hours: 3,
      fetchedAt: '2026-10-14T10:00:00.000Z',
    })

    const response = await app.handle(
      new Request('http://localhost/api/ses/account', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({
      enforcementStatus: 'HEALTHY',
      sentLast24Hours: 3,
    })
  })
})

describe('/api/ses/suppressions', () => {
  function fakeSuppressions(
    overrides: Partial<SesSuppressions> = {},
  ): SesSuppressions & { calls: unknown[] } {
    const calls: unknown[] = []
    return {
      calls,
      list: async (input) => {
        calls.push(['list', input])
        return {
          data: [
            {
              email: 'a@example.com',
              reason: 'BOUNCE',
              lastUpdate: '2026-10-01T08:00:00.000Z',
            },
          ],
          nextCursor: 'next',
        }
      },
      remove: async (email) => {
        calls.push(['remove', email])
      },
      ...overrides,
    }
  }

  test('GET passes reason and cursor through', async () => {
    const suppressions = fakeSuppressions()
    const { app } = testApp(API_KEY, { suppressions })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions?reason=BOUNCE&cursor=tok', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await json(response)).toMatchObject({ nextCursor: 'next' })
    expect(suppressions.calls).toEqual([['list', { reason: 'BOUNCE', cursor: 'tok' }]])
  })

  test('GET rejects an unknown reason', async () => {
    const { app } = testApp(API_KEY, { suppressions: fakeSuppressions() })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions?reason=SPAM', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(422)
  })

  test('GET is a 502 when SES fails', async () => {
    const { app } = testApp(API_KEY, {
      suppressions: fakeSuppressions({
        list: async () => {
          throw new Error('AccessDenied')
        },
      }),
    })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions', {
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(502)
    expect(await json(response)).toEqual({ error: 'ses_unavailable' })
  })

  test('DELETE removes the address', async () => {
    const suppressions = fakeSuppressions()
    const { app } = testApp(API_KEY, { suppressions })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions/a%40example.com', {
        method: 'DELETE',
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(200)
    expect(await json(response)).toEqual({ ok: true })
    expect(suppressions.calls).toEqual([['remove', 'a@example.com']])
  })

  test('DELETE of an address not on the list is 404', async () => {
    const notFound = Object.assign(new Error('not on the list'), {
      name: 'NotFoundException',
    })
    const { app } = testApp(API_KEY, {
      suppressions: fakeSuppressions({
        remove: async () => {
          throw notFound
        },
      }),
    })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions/a%40example.com', {
        method: 'DELETE',
        headers: authHeaders(),
      }),
    )

    expect(response.status).toBe(404)
  })

  test('DELETE without credentials is 401 and removes nothing', async () => {
    const suppressions = fakeSuppressions()
    const { app } = testApp(API_KEY, { suppressions })

    const response = await app.handle(
      new Request('http://localhost/api/ses/suppressions/a%40example.com', {
        method: 'DELETE',
      }),
    )

    expect(response.status).toBe(401)
    expect(suppressions.calls).toEqual([])
  })
})
