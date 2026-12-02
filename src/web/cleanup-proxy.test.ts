import { describe, expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWebRoutes } from './plugin'

const PASSWORD = 'local-admin-pass-123'
const TOKEN = 't'.repeat(40)
const BASE = 'http://core.test:7742'

type Seen = {
  url: string
  method: string | undefined
  auth: string | null
  body: unknown
  contentType: string | null
}

async function setup(options: { configured?: boolean; upstream?: Response | Error } = {}) {
  const assets = await mkdtemp(join(tmpdir(), 'eg-cleanup-'))
  await writeFile(join(assets, 'index.html'), '<div>app</div>')
  const seen: Seen[] = []
  const fake = (async (input: URL | string, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method,
      auth: new Headers(init?.headers).get('authorization'),
      body: init?.body,
      contentType: new Headers(init?.headers).get('content-type'),
    })
    const upstream =
      options.upstream ??
      new Response('{"ok":true}', { status: 202, headers: { 'content-type': 'application/json' } })
    if (upstream instanceof Error) throw upstream
    return upstream
  }) as unknown as typeof fetch
  const app = createWebRoutes({
    password: PASSWORD,
    cookieSecret: undefined,
    assets,
    cleanup:
      options.configured === false
        ? { baseUrl: undefined, token: undefined }
        : { baseUrl: BASE, token: TOKEN, fetch: fake },
  })
  const login = await app.handle(
    new Request('http://mail.test/app/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  )
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
  const call = (
    path: string,
    init: RequestInit & { session?: boolean; sameOrigin?: boolean } = {},
  ) => {
    const { session = true, sameOrigin = true, ...rest } = init
    return app.handle(
      new Request('http://mail.test' + path, {
        ...rest,
        headers: {
          ...(session ? { cookie } : {}),
          ...(sameOrigin ? { 'sec-fetch-site': 'same-origin' } : {}),
          ...(rest.body ? { 'content-type': 'application/json' } : {}),
        },
      }),
    )
  }
  return { call, seen }
}

describe('cleanup proxy', () => {
  test('a signed-in owner reaches the mail core as the session token, query and body forwarded, status kept', async () => {
    const { call, seen } = await setup()
    const read = await call('/app/core/cleanup/report?kind=list&limit=5')
    expect(read.status).toBe(202)
    expect(await read.json()).toEqual({ ok: true })
    const run = await call('/app/core/cleanup/batches/9/execute', { method: 'POST' })
    expect(run.status).toBe(202)
    const propose = await call('/app/core/cleanup/proposals', {
      method: 'POST',
      body: JSON.stringify({ account: 'a', kind: 'sender', key: 'k', action: 'trash' }),
    })
    expect(propose.status).toBe(202)
    expect(seen).toEqual([
      {
        url: BASE + '/cleanup/report?kind=list&limit=5',
        method: 'GET',
        auth: 'Bearer ' + TOKEN,
        body: undefined,
        contentType: null,
      },
      // No body, no content type: the core's JSON parser has nothing to read.
      {
        url: BASE + '/cleanup/batches/9/execute',
        method: 'POST',
        auth: 'Bearer ' + TOKEN,
        body: undefined,
        contentType: null,
      },
      {
        url: BASE + '/cleanup/proposals',
        method: 'POST',
        auth: 'Bearer ' + TOKEN,
        body: JSON.stringify({ account: 'a', kind: 'sender', key: 'k', action: 'trash' }),
        contentType: 'application/json',
      },
    ])
  })

  test('no session cookie, no forward: an API key does not open it', async () => {
    const { call, seen } = await setup()
    const response = await call('/app/core/cleanup/report', { session: false })
    expect(response.status).toBe(401)
    const withKey = await app401WithBearer(call)
    expect(withKey).toBe(401)
    expect(seen).toEqual([])
  })

  test('a change needs a same-origin request', async () => {
    const { call, seen } = await setup()
    const response = await call('/app/core/cleanup/batches/9/execute', {
      method: 'POST',
      sameOrigin: false,
    })
    expect(response.status).toBe(403)
    expect(seen).toEqual([])
  })

  test('only plain cleanup paths are forwarded', async () => {
    const { call, seen } = await setup()
    for (const path of [
      '/app/core/cleanup/a%2F..%2Fb',
      '/app/core/cleanup/a//b',
      '/app/core/cleanup/a.b',
    ]) {
      expect((await call(path)).status).toBe(404)
    }
    // The URL parser resolves a literal ".." before routing, so it never reaches the proxy at all.
    await call('/app/core/cleanup/../health')
    expect(seen).toEqual([])
  })

  test('without a configured core it answers 503, with an unreachable one 502', async () => {
    expect(
      (await (await setup({ configured: false })).call('/app/core/cleanup/report')).status,
    ).toBe(503)
    const down = await setup({ upstream: new Error('refused') })
    expect((await down.call('/app/core/cleanup/report')).status).toBe(502)
  })

  test('a problem from the core passes through', async () => {
    const { call } = await setup({
      upstream: new Response('{"type":"forbidden"}', {
        status: 403,
        headers: { 'content-type': 'application/problem+json' },
      }),
    })
    const response = await call('/app/core/cleanup/rules', { method: 'POST', body: '{}' })
    expect(response.status).toBe(403)
    expect(response.headers.get('content-type')).toBe('application/problem+json')
  })
})

async function app401WithBearer(
  call: (path: string, init?: RequestInit & { session?: boolean }) => Promise<Response>,
) {
  const response = await call('/app/core/cleanup/report', {
    session: false,
    headers: { authorization: 'Bearer ' + 'k'.repeat(40) },
  })
  return response.status
}
