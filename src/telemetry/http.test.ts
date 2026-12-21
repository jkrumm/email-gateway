import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Elysia, status } from 'elysia'
import { createApp } from '../app'
import { createWebRoutes } from '../web/plugin'
import { requestTelemetry } from './http'
import { SpanKind, SpanStatusCode, withSpan } from 'basalt-server/telemetry'
import type { RecordedSpan } from 'basalt-server/test'
import { recordTelemetry } from '../test/telemetry'

const attr = (span: RecordedSpan, key: string) => span.attributes[key]

function testApp() {
  const sub = new Elysia({ prefix: '/sub' }).get('/items/:id', ({ params }) => ({ id: params.id }))
  return new Elysia()
    .use(requestTelemetry())
    .get('/health', () => ({ ok: true }))
    .use(sub)
    .get('/bad-request', ({ set }) => {
      set.status = 400
      return { message: 'nope' }
    })
    .get('/forbidden', () => status(403, { message: 'no' }))
    .get('/thrown-forbidden', () => {
      throw status(403, { message: 'no' })
    })
    .get('/unavailable', () => status(503, { message: 'down' }))
    .get('/boom', () => {
      throw new Error('db exploded for guest@example.com')
    })
}

// Lets anything the request left running finish before the recording stops.
const settle = () => Bun.sleep(5)

async function spansFor(path: string, init?: RequestInit) {
  const capture = recordTelemetry()
  const response = await testApp().handle(new Request(`http://localhost${path}`, init))
  await settle()
  capture.stop()
  return { response, spans: capture.spans }
}

describe('requestTelemetry', () => {
  test('one server span per request with method, route pattern and status', async () => {
    const { response, spans } = await spansFor('/sub/items/4711?token=secret')

    expect(response.status).toBe(200)
    expect(spans).toHaveLength(1)
    const [span] = spans
    expect(span!.kind).toBe(SpanKind.SERVER)
    expect(span!.name).toBe('GET /sub/items/:id')
    expect(attr(span!, 'http.request.method')).toBe('GET')
    expect(attr(span!, 'http.route')).toBe('/sub/items/:id')
    expect(attr(span!, 'http.response.status_code')).toBe(200)
    expect(span!.status.code).toBe(SpanStatusCode.UNSET)
  })

  test('never records the raw URL, query string or headers', async () => {
    const { spans } = await spansFor('/sub/items/4711?token=secret', {
      headers: { authorization: 'Bearer hunter2', cookie: 'session=abc' },
    })

    // Names and attributes only: span timestamps and ids are nanosecond/hex
    // numbers that can contain the path's digits by chance.
    const json = JSON.stringify(spans.map((s) => ({ name: s.name, attributes: s.attributes })))
    expect(json).not.toContain('4711')
    expect(json).not.toContain('secret')
    expect(json).not.toContain('hunter2')
    expect(json).not.toContain('session=abc')
  })

  test('5xx from a thrown error -> error status with its error type, never the message', async () => {
    const { response, spans } = await spansFor('/boom')

    expect(response.status).toBe(500)
    const [span] = spans
    expect(span!.status.code).toBe(SpanStatusCode.ERROR)
    expect(attr(span!, 'http.response.status_code')).toBe(500)
    expect(attr(span!, 'error.type')).toBe('Error')
    expect(JSON.stringify(spans)).not.toContain('guest@example.com')
  })

  test('a returned 5xx status -> error status', async () => {
    const { response, spans } = await spansFor('/unavailable')

    expect(response.status).toBe(503)
    expect(spans[0]!.status.code).toBe(SpanStatusCode.ERROR)
    expect(attr(spans[0]!, 'http.response.status_code')).toBe(503)
  })

  test('4xx stays unset, whether set on the context or returned', async () => {
    for (const [path, code] of [
      ['/bad-request', 400],
      ['/forbidden', 403],
      ['/thrown-forbidden', 403],
    ] as const) {
      const { response, spans } = await spansFor(path)
      expect(response.status).toBe(code)
      expect(spans[0]!.status.code).toBe(SpanStatusCode.UNSET)
      expect(attr(spans[0]!, 'http.response.status_code')).toBe(code)
    }
  })

  test('an unmatched path is a 404 span without a route attribute', async () => {
    const { response, spans } = await spansFor('/wp-login.php')

    expect(response.status).toBe(404)
    expect(spans[0]!.name).toBe('GET')
    expect(attr(spans[0]!, 'http.route')).toBeUndefined()
    expect(spans[0]!.status.code).toBe(SpanStatusCode.UNSET)
    expect(JSON.stringify(spans)).not.toContain('wp-login')
  })

  test('an inbound traceparent becomes the span parent, also for the spans below it', async () => {
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    const app = new Elysia().use(requestTelemetry()).get('/work', async () => {
      await withSpan('handler', {}, async () => {})
      return 'ok'
    })

    const capture = recordTelemetry()
    await app.handle(
      new Request('http://localhost/work', {
        headers: { traceparent: `00-${traceId}-b7ad6b7169203331-01` },
      }),
    )
    await settle()
    capture.stop()

    const server = capture.spans.find((span) => span.name === 'GET /work')
    const child = capture.spans.find((span) => span.name === 'handler')
    expect(server).toMatchObject({ traceId, parentSpanId: 'b7ad6b7169203331' })
    expect(child).toMatchObject({ traceId, parentSpanId: server!.spanId })
  })

  test('an unsampled inbound traceparent still records the public door span', async () => {
    const traceId = '0af7651916cd43dd8448eb211c80319c'
    const app = new Elysia().use(requestTelemetry()).get('/work', () => 'ok')

    const capture = recordTelemetry()
    await app.handle(
      new Request('http://localhost/work', {
        headers: { traceparent: `00-${traceId}-b7ad6b7169203331-00` },
      }),
    )
    await settle()
    capture.stop()

    expect(capture.spans).toMatchObject([
      { name: 'GET /work', traceId, parentSpanId: 'b7ad6b7169203331' },
    ])
  })

  test('/health records no span', async () => {
    const { response, spans } = await spansFor('/health')

    expect(response.status).toBe(200)
    expect(spans).toEqual([])
  })

  describe('built SPA files', () => {
    let dir = ''
    let app: { handle: (request: Request) => Response | Promise<Response> }

    const record = async (path: string) => {
      const capture = recordTelemetry()
      const response = await app.handle(new Request(`http://localhost${path}`))
      await settle()
      capture.stop()
      return { response, spans: capture.spans }
    }

    beforeAll(async () => {
      dir = await mkdtemp(join(tmpdir(), 'eg-telemetry-'))
      await mkdir(join(dir, 'assets'), { recursive: true })
      await writeFile(join(dir, 'index.html'), '<!doctype html><div>app</div>')
      await writeFile(join(dir, 'assets', 'app-ABC123.js'), "console.log('x')")
      const built = new Elysia().use(requestTelemetry()).use(
        createWebRoutes({
          password: 'local-admin-pass-123',
          cookieSecret: 'test-cookie-secret-1234567890',
          assets: dir,
        }),
      )
      await built.modules
      app = built
    })

    afterAll(async () => {
      if (dir) await rm(dir, { recursive: true })
    })

    test('a hashed asset answers 200 and records no span', async () => {
      const { response, spans } = await record('/app/assets/app-ABC123.js')

      expect(response.status).toBe(200)
      expect(spans).toEqual([])
    })

    test('the SPA entry and the session route stay traced', async () => {
      expect((await record('/app')).spans.map((s) => s.name)).toEqual(['GET /app'])
      expect((await record('/app/session')).spans).toHaveLength(1)
    })
  })

  test("the real app's hooks also cover mounted plugins and skip /health", async () => {
    const capture = recordTelemetry()
    const app = createApp()
    await app.handle(new Request('http://localhost/health'))
    // A valid key, so the guard admits it and the span is named by the route; a refusal is `GET /*`.
    await app.handle(
      new Request('http://localhost/sy-serendipity/requests', {
        headers: { authorization: `Bearer ${process.env['SY_SERENDIPITY_READ_KEY']}` },
      }),
    )
    await settle()
    capture.stop()

    expect(capture.spans.map((s) => s.name)).toEqual(['GET /sy-serendipity/requests'])
  })
})
