import { afterAll, beforeAll, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { openMailDatabase } from '../../../src/db/mail-client'
import { TEMPLATE_IDS } from '../../../src/emails/registry'

// Renders the real pages against the real /api app over an in-memory store: both lists are longer
// than one page of 50, and row 51 (newest first) must appear after "Load more".

// The server half runs on Bun's own fetch types, which happy-dom would replace.
const native = { fetch, Request, Response, Headers, AbortController, AbortSignal }
const API_KEY = 'local-api-key-0123456789abcdefghijklmnop'
const clientDir = new URL('../..', import.meta.url).pathname
const requests: string[] = []

beforeAll(async () => {
  // routeTree.gen.ts is generated and ignored by git.
  if (!existsSync(`${clientDir}src/routeTree.gen.ts`)) {
    Bun.spawnSync(['bun', 'run', 'tsr', 'generate'], { cwd: clientDir })
  }
  GlobalRegistrator.register({ url: 'http://localhost/app/' })
  Object.assign(globalThis, native)
  const { installDomShims } = await import('basalt-ui/testing')
  installDomShims()
})

afterAll(async () => {
  const { cleanup } = await import('@testing-library/react/pure')
  cleanup()
  // React's scheduler runs what is left of its work in a timer and reads `window` there. Unregistering
  // the DOM first ends the run with "window is not defined", so let those timers drain before it goes.
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0))
  await GlobalRegistrator.unregister()
  Object.assign(globalThis, native)
})

async function seededApi() {
  const { createApiRoutes } = await import('../../../src/api/plugin')
  const { createMailSubmissionsRepo } = await import('../../../src/db/mail-submissions')
  const { createSendLogRepo } = await import('../../../src/db/send-log')
  const { createTemplatesRepo } = await import('../../../src/db/templates')
  const { syncTemplateRegistry } = await import('../../../src/emails/sync-registry')
  const db = openMailDatabase(':memory:')
  const mailSubmissions = createMailSubmissionsRepo(db)
  const sendLog = createSendLogRepo(db)
  const templates = createTemplatesRepo(db)
  syncTemplateRegistry(templates)
  const templateId = TEMPLATE_IDS.fppSender

  for (let index = 0; index < 55; index += 1) {
    mailSubmissions.insertSubmission({
      source: 'fpp',
      verdict: 'spam',
      confidence: 0.9,
      reason: 'r',
      model: 'm',
      delivered: false,
      submission: { message: `message ${index}.` },
    })
    sendLog.insertSendLog({
      id: `send-${index}`,
      templateId,
      recipients: [`reader-${index}@example.com`],
      provider: 'ses',
      requestedBy: 'agent',
    })
  }

  return {
    app: createApiRoutes({ apiKey: API_KEY, db, mailSubmissions, sendLog, templates }),
    templateId,
    // The server's own order, so ties on the timestamp cannot move row 51.
    submission51: String(
      mailSubmissions.listSubmissions({ limit: 100 }).data[50]!.submission['message'],
    ),
    send51: sendLog.listSendLog({ limit: 100 }).data[50]!.recipients[0]!,
  }
}

async function renderPage(
  path: string,
  app: { handle: (request: Request) => Response | Promise<Response> },
) {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input, 'http://localhost')
      if (url.pathname === '/app/session') return Response.json({ authenticated: true })
      requests.push(`${url.pathname}${url.search}`)
      const headers = new Headers(init?.headers)
      headers.set('authorization', `Bearer ${API_KEY}`)
      return app.handle(new Request(url, { ...init, headers }))
    },
    { preconnect: native.fetch.preconnect },
  )

  const { cleanup, fireEvent, render, screen } = await import('@testing-library/react/pure')
  const { QueryClientProvider } = await import('@tanstack/react-query')
  const { RouterProvider, createMemoryHistory, createRouter } =
    await import('@tanstack/react-router')
  const { createQueryClient } = await import('basalt-ui/data')
  const { BasaltProvider, routerDefaults } = await import('basalt-ui/router')
  const { routeTree } = await import('../routeTree.gen')
  cleanup()

  const queryClient = createQueryClient()
  const defaults = routerDefaults()
  const router = createRouter({
    routeTree,
    basepath: '/app',
    context: { queryClient },
    ...defaults.options,
    history: createMemoryHistory({ initialEntries: [path] }),
  })
  defaults.bind(router)
  render(
    <BasaltProvider link={defaults.link} locale="de-DE" timeZone="Europe/Berlin">
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </BasaltProvider>,
  )
  return { router, screen, fireEvent }
}

// Role queries over 50 rows are slow in happy-dom on a loaded host.
const TIMEOUT = 30_000

test(
  'the Spam filter loads row 51 and sends the URL verdict to the server',
  async () => {
    const api = await seededApi()
    const { router, screen, fireEvent } = await renderPage('/app/submissions?verdict=spam', api.app)

    const loadMore = await screen.findByRole('button', { name: /load more/i }, { timeout: 5000 })
    expect(screen.queryByText(api.submission51)).toBeNull()
    fireEvent.click(loadMore)

    expect(await screen.findByText(api.submission51, {}, { timeout: 5000 })).toBeDefined()
    expect(router.state.location.search).toEqual({ verdict: 'spam' })
    const pages = requests.filter((request) => request.startsWith('/api/submissions'))
    expect(pages).toHaveLength(2)
    expect(pages.every((request) => request.includes('verdict=spam'))).toBe(true)
    expect(pages[1]).toContain('cursor=')
  },
  TIMEOUT,
)

test(
  'a template send log loads row 51',
  async () => {
    const api = await seededApi()
    const { screen, fireEvent } = await renderPage(`/app/templates/${api.templateId}`, api.app)

    const loadMore = await screen.findByRole('button', { name: /load more/i }, { timeout: 5000 })
    expect(screen.queryByText(api.send51)).toBeNull()
    fireEvent.click(loadMore)

    expect(await screen.findByText(api.send51, {}, { timeout: 5000 })).toBeDefined()
  },
  TIMEOUT,
)
