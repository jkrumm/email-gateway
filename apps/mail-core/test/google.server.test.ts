/** Google: the consent flow, the Gmail API sync, the credential going bad, and the calendar, on a real Postgres and a fake Google. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { createApp } from '../src/app.ts'
import { createBlobStore } from '../src/attachments/blobs.ts'
import { createAttachmentFiles } from '../src/attachments/files.ts'
import { createCalendar } from '../src/calendar/google.ts'
import { accountId, parseEnv, type AccountConfig, type GoogleConfig } from '../src/env.ts'
import { createGoogleAuth, GOOGLE_SCOPES } from '../src/google/auth.ts'
import { decryptToken } from '../src/google/crypto.ts'
import { GoogleError, googleFailure } from '../src/google/errors.ts'
import { connectImap } from '../src/sync/imap.ts'
import { createLiveMail } from '../src/read/live.ts'
import { createGmailApi } from '../src/sync/gmail/api.ts'
import { decimalId } from '../src/sync/gmail/message.ts'
import { createGmailTransport } from '../src/sync/gmail/transport.ts'
import { googleProblem } from '../src/http/problem.ts'
import { errorCode, registerAccounts, runPass, type SyncDeps } from '../src/sync/scheduler.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, truncate, type TestDb } from './support/database.ts'
import { FakeGoogle, rawMail } from './support/fake-google.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

const blobDir = mkdtempSync(join(tmpdir(), 'mail-core-google-'))
const bearer = 'g'.repeat(40)
const NOW = new Date('2026-12-02T12:00:00Z').getTime()
const config: GoogleConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUrl: 'https://mail.example.test/oauth/google/callback',
  tokenKey: Buffer.alloc(32, 7),
  account: 'owner@example.org',
}
const ACCOUNT_ID = 'gmail:owner@example.org'

const apiOnly: AccountConfig = {
  provider: 'gmail',
  address: 'owner@example.org',
  password: undefined,
  host: 'imap.example.org',
  port: 993,
  tls: 'implicit',
  tlsInsecure: false,
  tlsCert: undefined,
}
const withPassword: AccountConfig = { ...apiOnly, password: 'app-password' }

let db: TestDb
beforeAll(async () => {
  db = await migratedDatabase()
}, 60_000)
afterAll(async () => db.stop())
beforeEach(async () => truncate(db.sql))

function world(account: AccountConfig = apiOnly) {
  const google = new FakeGoogle()
  const imap = new FakeImap()
  /** Every budget wait and rate-limit backoff, in order; tests are not paced by the clock. */
  const sleeps: number[] = []
  const sleep = async (ms: number) => {
    sleeps.push(ms)
  }
  const auth = createGoogleAuth({
    sql: db.sql,
    config: { ...config, account: account.address },
    accountId: accountId(account),
    fetch: google.fetch,
    now: () => NOW,
  })
  const api = createGmailApi({
    accessToken: (fresh) => auth.accessToken(fresh),
    fetch: google.fetch,
    sleep,
  })
  const deps: SyncDeps = {
    sql: db.sql,
    accounts: [account],
    connect: imap.connect,
    gmail: createGmailTransport({ sql: db.sql, auth, api, sleep }),
    intervalMs: 60_000,
    classifyWindowDays: 30,
    log: () => {},
    onHealth: () => {},
    now: () => NOW,
  }
  const live = createLiveMail([account], imap.connect, { accountId: accountId(account), api })
  const app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${bearer}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: {
      sql: db.sql,
      live,
      files: createAttachmentFiles({ sql: db.sql, live, blobs: createBlobStore(blobDir) }),
      exportOne: undefined,
    },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap }),
    google: {
      auth,
      calendar: createCalendar({
        accessToken: (fresh) => auth.accessToken(fresh),
        fetch: google.fetch,
      }),
    },
  })
  const call = (path: string, token: string | null = bearer) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }),
    )
  return {
    google,
    imap,
    auth,
    deps,
    call,
    account,
    sleeps,
    pass: async () => {
      await registerAccounts(db.sql, [account])
      return runPass(deps, account)
    },
    /** The whole consent flow: init, then the return with a code. */
    async connect() {
      await registerAccounts(db.sql, [account])
      const init = await call('/oauth/google/init', null)
      const state = new URL(init.headers.get('location')!).searchParams.get('state')!
      return call(`/oauth/google/callback?code=abc&state=${state}`, null)
    },
  }
}

const mail = (id: string, thread: string, labels: string[], subject = 'Hello', extra = {}) => ({
  id,
  threadId: thread,
  labelIds: labels,
  internalDate: Date.parse('2026-11-30T10:00:00Z'),
  raw: rawMail({ subject, messageId: `${id}@example.com`, body: `body of ${subject}`, ...extra }),
})

async function stored() {
  return db.sql<
    {
      identity: string
      subject: string
      gone: boolean
      labels: string[]
      flags: string[]
      body: string | null
    }[]
  >`
    SELECT m.identity, m.subject, m.gone_at IS NOT NULL AS gone, m.flags, m.body_text AS body,
      ARRAY(SELECT label FROM message_labels l WHERE l.message_id = m.id ORDER BY label) AS labels
    FROM messages m ORDER BY m.identity
  `
}

test('the consent flow: init redirects with the exact scopes, the callback stores an encrypted token', async () => {
  const w = world()
  await registerAccounts(db.sql, [apiOnly])
  const init = await w.call('/oauth/google/init', null)
  expect(init.status).toBe(302)
  const url = new URL(init.headers.get('location')!)
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
  expect(url.searchParams.get('scope')).toBe(GOOGLE_SCOPES.join(' '))
  expect(url.searchParams.get('access_type')).toBe('offline')
  expect(url.searchParams.get('code_challenge_method')).toBe('S256')
  expect(url.searchParams.get('redirect_uri')).toBe(config.redirectUrl)
  expect(GOOGLE_SCOPES).toEqual([
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
    'openid',
    'email',
  ])

  const done = await w.call(
    `/oauth/google/callback?code=abc&state=${url.searchParams.get('state')}`,
    null,
  )
  expect(done.status).toBe(200)
  const [row] = await db.sql<
    { refresh_token: string }[]
  >`SELECT refresh_token FROM google_credentials`
  expect(row?.refresh_token.startsWith('v1.')).toBe(true)
  expect(row?.refresh_token).not.toContain('refresh-secret-value')
  expect(decryptToken(row!.refresh_token, config.tokenKey)).toBe('refresh-secret-value')
})

test('a consent for another account is refused and stores nothing; a state works once', async () => {
  const w = world()
  await registerAccounts(db.sql, [apiOnly])
  w.google.codeEmail = 'someone-else@example.org'
  const init = await w.call('/oauth/google/init', null)
  const state = new URL(init.headers.get('location')!).searchParams.get('state')!
  const wrong = await w.call(`/oauth/google/callback?code=abc&state=${state}`, null)
  expect(wrong.status).toBe(403)
  expect(await db.sql`SELECT 1 FROM google_credentials`).toHaveLength(0)
  const replay = await w.call(`/oauth/google/callback?code=abc&state=${state}`, null)
  expect(replay.status).toBe(400)
  expect((await w.call('/oauth/google/callback?code=abc&state=nope', null)).status).toBe(400)
  expect((await w.call('/oauth/google/callback?error=access_denied&state=nope', null)).status).toBe(
    400,
  )
})

test('the googlemail.com form of the configured gmail.com account is the same account and connects', async () => {
  const w = world({ ...apiOnly, address: 'owner@gmail.com' })
  w.google.codeEmail = 'owner@googlemail.com'
  expect((await w.connect()).status).toBe(200)
  const [row] = await db.sql<{ account_id: string }[]>`SELECT account_id FROM google_credentials`
  expect(row?.account_id).toBe('gmail:owner@gmail.com')
})

test('only the consent paths are open; the rest of the API still needs the bearer', async () => {
  const w = world()
  for (const path of ['/accounts', '/api/calendar/calendars', '/api/calendar/events']) {
    expect((await w.call(path, null)).status).toBe(401)
  }
  expect((await w.call('/oauth/google/init', null)).status).toBe(302)
})

test('the first pass lists the mailbox and stores messages, CATEGORY labels, threads and bodies', async () => {
  const w = world()
  await w.connect()
  w.google.add(
    mail(
      '19a0000000000001',
      '19a0000000000001',
      ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      'Sale',
    ),
  )
  w.google.add(
    mail('19a0000000000002', '19a0000000000001', ['INBOX', 'Label_1', 'IMPORTANT'], 'Re: Sale'),
  )
  w.google.add(mail('19a0000000000003', '19a0000000000003', ['SENT'], 'Mine'))
  const report = await w.pass()
  expect(report).toMatchObject({ fetched: 3, pending: 0 })
  const rows = await stored()
  expect(rows).toHaveLength(3)
  const sale = rows.find((row) => row.subject === 'Sale')!
  expect(sale.identity).toBe(`gm:${decimalId('19a0000000000001')}`)
  expect(sale.labels).toEqual(['CATEGORY_PROMOTIONS', 'INBOX', 'UNREAD'])
  expect(sale.flags).toEqual([])
  expect(sale.body).toContain('body of Sale')
  expect(rows.find((row) => row.subject === 'Re: Sale')?.labels).toEqual([
    'Bank',
    'IMPORTANT',
    'INBOX',
  ])
  expect(rows.find((row) => row.subject === 'Re: Sale')?.flags).toEqual(['\\Seen'])
  const threads = await db.sql<{ n: number }[]>`SELECT count(DISTINCT thread_id) AS n FROM messages`
  expect(threads[0]?.n).toBe(2)
  const [queued] = await db.sql<{ n: number }[]>`SELECT count(*) AS n FROM classifications`
  expect(queued?.n).toBe(3)

  const accounts = (await (await w.call('/accounts')).json()) as {
    accounts: { transport: string; status: string; messages: number; backlog: number }[]
  }
  expect(accounts.accounts[0]).toMatchObject({
    transport: 'gmail_api',
    status: 'ok',
    messages: 3,
    backlog: 0,
  })
  const search = (await (await w.call('/search?label=CATEGORY_PROMOTIONS')).json()) as {
    total: number
  }
  expect(search.total).toBe(1)
})

test('a listing over several pages is walked whole, and the pass resumes from a stored backlog', async () => {
  const w = world()
  await w.connect()
  w.google.pageSize = 2
  for (let n = 1; n <= 5; n += 1) {
    w.google.add(mail(`19a000000000010${n}`, `19a000000000010${n}`, ['INBOX'], `Mail ${n}`))
  }
  // A budget already spent: the listing is queued and nothing fetched.
  const starved = {
    ...w.deps,
    now: (() => {
      let tick = 0
      return () => NOW + (tick++ === 0 ? 0 : 10 * 60_000)
    })(),
  }
  await registerAccounts(db.sql, [apiOnly])
  await runPass(starved, apiOnly)
  const [queued] = await db.sql<{ n: number }[]>`SELECT count(*) AS n FROM gmail_backlog`
  expect(queued?.n).toBe(5)
  const listCalls = () =>
    w.google.gmailRequests.filter((request) => request.path === '/messages').length
  const before = listCalls()
  await w.pass()
  expect(await stored()).toHaveLength(5)
  // The second pass drained the backlog without listing again.
  expect(listCalls()).toBe(before)
})

test('API sync takes over rows the IMAP sync stored: same identity, no duplicate, labels and body filled', async () => {
  const w = world(withPassword)
  w.imap.gmail = true
  w.imap.folder('[Gmail]/All Mail', '\\All')
  w.imap.add(
    '[Gmail]/All Mail',
    fakeMessage({
      gmailMessageId: decimalId('19a0000000000001'),
      gmailThreadId: decimalId('19a0000000000001'),
      gmailLabels: ['\\Inbox'],
      subject: 'Hello',
    }),
  )
  // Before consent the account is read over IMAP.
  expect(await w.pass()).toMatchObject({ fetched: 1 })
  expect((await stored())[0]?.labels).toEqual(['\\Inbox'])

  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX', 'CATEGORY_UPDATES'], 'Hello'))
  await w.pass()
  const rows = await stored()
  expect(rows).toHaveLength(1)
  expect(rows[0]?.labels).toEqual(['CATEGORY_UPDATES', 'INBOX'])
  expect(rows[0]?.body).toContain('Plain body')
})

test('history: a new message, a label change and a deletion are applied by the next pass', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX', 'UNREAD'], 'One'))
  w.google.add(mail('19a0000000000002', '19a0000000000002', ['INBOX'], 'Two'))
  await w.pass()
  const calls = w.google.gmailRequests.length

  w.google.add(mail('19a0000000000003', '19a0000000000003', ['INBOX', 'CATEGORY_SOCIAL'], 'Three'))
  w.google.relabel('19a0000000000001', ['INBOX', 'STARRED'])
  w.google.remove('19a0000000000002')
  const report = await w.pass()
  expect(report).toMatchObject({ fetched: 1, removed: 1 })
  const rows = await stored()
  expect(rows.map((row) => [row.subject, row.gone])).toEqual([
    ['One', false],
    ['Two', true],
    ['Three', false],
  ])
  expect(rows[0]?.labels).toEqual(['INBOX', 'STARRED'])
  expect(rows[0]?.flags).toEqual(['\\Flagged', '\\Seen'])
  expect(rows[2]?.labels).toEqual(['CATEGORY_SOCIAL', 'INBOX'])
  // No full listing for the incremental pass.
  expect(w.google.gmailRequests.slice(calls).some((request) => request.path === '/messages')).toBe(
    false,
  )
  expect((await (await w.call('/search?q=Two')).json()) as { total: number }).toMatchObject({
    total: 0,
  })
})

test('an expired history id triggers one full resync that marks what vanished', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'One'))
  w.google.add(mail('19a0000000000002', '19a0000000000002', ['INBOX'], 'Two'))
  await w.pass()
  w.google.mails.delete('19a0000000000002')
  w.google.add(mail('19a0000000000004', '19a0000000000004', ['INBOX'], 'Four'), 'silent')
  w.google.historyExpired = true
  const report = await w.pass()
  expect(report).toMatchObject({ removed: 1, fetched: 1 })
  // One unlabelled page is the full listing itself; the other listings are the per-label snapshot.
  expect(
    w.google.gmailRequests.filter(
      (request) => request.path === '/messages' && request.labelIds.length === 0,
    ),
  ).toHaveLength(2)
  const [one, two, four] = await stored()
  expect([one?.gone, two?.gone, four?.gone]).toEqual([false, true, false])
  const [cursor] = await db.sql<
    { gmail_history_id: string }[]
  >`SELECT gmail_history_id FROM accounts`
  expect(cursor?.gmail_history_id).toBe(String(w.google.historyId))
})

test('invalid_grant shows reauth_required once and is never retried', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'One'))
  await w.pass()
  w.google.refresh = 'invalid_grant'
  // The access token is cached for an hour: force a refresh by moving the clock past it.
  const later = { ...w.deps, now: () => NOW + 2 * 3_600_000 }
  const authLater = createGoogleAuth({
    sql: db.sql,
    config,
    accountId: ACCOUNT_ID,
    fetch: w.google.fetch,
    now: later.now,
  })
  const apiLater = createGmailApi({
    accessToken: (fresh) => authLater.accessToken(fresh),
    fetch: w.google.fetch,
  })
  const deps = {
    ...later,
    gmail: createGmailTransport({ sql: db.sql, auth: authLater, api: apiLater }),
  }
  const refreshes = () =>
    w.google.calls.filter((call) => call === 'POST oauth2.googleapis.com/token').length
  const before = refreshes()
  for (let tick = 0; tick < 4; tick += 1) await runPass(deps, apiOnly)
  expect(refreshes() - before).toBe(1)

  const accounts = (await (await w.call('/accounts')).json()) as {
    accounts: { status: string; transport: string; lastError: string | null }[]
  }
  expect(accounts.accounts[0]).toMatchObject({
    status: 'reauth_required',
    transport: 'imap',
    lastError: 'awaiting_consent',
  })
  const [credential] = await db.sql<
    { invalid: boolean }[]
  >`SELECT invalid_at IS NOT NULL AS invalid FROM google_credentials`
  expect(credential?.invalid).toBe(true)

  // A new consent clears it.
  w.google.refresh = 'ok'
  await w.connect()
  expect(
    ((await (await w.call('/accounts')).json()) as { accounts: { status: string }[] }).accounts[0]
      ?.status,
  ).toBe('ok')
})

test('with an app password set, IMAP takes over when the credential is refused', async () => {
  const w = world(withPassword)
  w.imap.gmail = true
  w.imap.folder('[Gmail]/All Mail', '\\All')
  w.imap.add(
    '[Gmail]/All Mail',
    fakeMessage({
      gmailMessageId: '555',
      gmailThreadId: '555',
      gmailLabels: ['\\Inbox'],
      subject: 'Via IMAP',
    }),
  )
  await w.connect()
  await db.sql`UPDATE google_credentials SET invalid_at = now()`
  expect(await w.pass()).toMatchObject({ fetched: 1 })
  expect((await stored())[0]?.subject).toBe('Via IMAP')
  const accounts = (await (await w.call('/accounts')).json()) as {
    accounts: { status: string; transport: string }[]
  }
  expect(accounts.accounts[0]).toMatchObject({ status: 'reauth_required', transport: 'imap' })
})

test('raw source and an attachment of an API message are read through messages.get', async () => {
  const w = world()
  await w.connect()
  w.google.add(
    mail('19a0000000000009', '19a0000000000009', ['INBOX'], 'Invoice', {
      attachment: { filename: 'invoice.pdf', content: 'PDFDATA' },
    }),
  )
  await w.pass()
  const [row] = await db.sql<{ id: number }[]>`SELECT id FROM messages`
  const raw = await w.call(`/messages/${row!.id}/raw`)
  expect(raw.status).toBe(200)
  expect(await raw.text()).toContain('Subject: Invoice')
  const list = (await (await w.call(`/messages/${row!.id}/attachments`)).json()) as {
    attachments: { filename: string }[]
  }
  expect(list.attachments.map((item) => item.filename)).toEqual(['invoice.pdf'])
  const file = await w.call(`/messages/${row!.id}/attachments/1`)
  expect(file.status).toBe(200)
  expect(await file.text()).toBe('PDFDATA')
})

test("calendar: calendars, this week's events from the selected calendars, and the error answers", async () => {
  const w = world()
  await w.connect()
  w.google.calendarEvents.set('owner@example.org', [
    {
      id: 'e2',
      summary: 'Later',
      start: { dateTime: '2026-12-04T09:00:00+01:00' },
      end: { dateTime: '2026-12-04T10:00:00+01:00' },
      htmlLink: 'https://calendar.example/e2',
    },
    {
      id: 'e1',
      summary: 'Standup',
      location: 'Room 1',
      start: { dateTime: '2026-12-03T09:00:00+01:00' },
      end: { dateTime: '2026-12-03T09:15:00+01:00' },
      recurringEventId: 'r1',
    },
  ])
  w.google.calendarEvents.set('holidays', [
    { id: 'h1', summary: 'Holiday', start: { date: '2026-12-03' }, end: { date: '2026-12-04' } },
  ])
  w.google.calendarEvents.set('hidden', [
    {
      id: 'x1',
      summary: 'Not selected',
      start: { date: '2026-12-03' },
      end: { date: '2026-12-04' },
    },
  ])

  const calendars = (await (await w.call('/api/calendar/calendars')).json()) as {
    calendars: { id: string; primary: boolean; selected: boolean }[]
  }
  expect(calendars.calendars.map((item) => item.id)).toEqual([
    'owner@example.org',
    'holidays',
    'hidden',
  ])

  const week = await w.call('/api/calendar/events?from=2026-11-30&to=2026-12-07')
  expect(week.status).toBe(200)
  const body = (await week.json()) as {
    untrusted: boolean
    events: { id: string; allDay: boolean; recurring: boolean; calendarName: string }[]
  }
  expect(body.untrusted).toBe(true)
  expect(body.events.map((event) => event.id)).toEqual(['h1', 'e1', 'e2'])
  expect(body.events.find((event) => event.id === 'h1')).toMatchObject({
    allDay: true,
    calendarName: 'Holidays',
  })
  expect(body.events.find((event) => event.id === 'e1')?.recurring).toBe(true)
  expect(w.google.eventQueries[0]?.get('singleEvents')).toBe('true')
  expect(w.google.eventQueries[0]?.get('timeMin')).toBe('2026-11-30T00:00:00.000Z')

  const chosen = (await (
    await w.call('/api/calendar/events?from=2026-11-30&to=2026-12-07&calendars=hidden')
  ).json()) as { events: { id: string }[] }
  expect(chosen.events.map((event) => event.id)).toEqual(['x1'])
  expect((await w.call('/api/calendar/events?from=nonsense')).status).toBe(422)
  expect((await w.call('/api/calendar/events?from=2026-01-01&to=2027-06-01')).status).toBe(422)
  expect((await w.call('/api/calendar/events?from=2026-12-07&to=2026-12-01')).status).toBe(422)

  w.google.refresh = 'invalid_grant'
  const failure = await w.auth.accessToken({ fresh: true }).catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'reauth_required', reason: 'invalid_grant' })
  const refused = await w.call('/api/calendar/events')
  expect(refused.status).toBe(409)
  expect(((await refused.json()) as { type: string }).type).toBe('reauth_required')
})

test('calendar before any consent answers 409 reauth_required', async () => {
  const w = world()
  await registerAccounts(db.sql, [apiOnly])
  expect((await w.call('/api/calendar/calendars')).status).toBe(409)
})

test('an API-only Gmail account that was never connected waits without failing', async () => {
  const w = world()
  expect(await w.pass()).toBeUndefined()
  const [row] = await db.sql<
    { status: string; last_error: string }[]
  >`SELECT status, last_error FROM accounts`
  expect(row).toEqual({ status: 'pending', last_error: 'awaiting_consent' })
})

test('env: all four Google variables enable it and add the API-only account; a partial set stops the boot', () => {
  const base = { DATABASE_URL: 'postgres:///x', MAIL_CORE_TOKENS: `a:${'t'.repeat(32)}` }
  const google = {
    GOOGLE_CLIENT_ID: 'id',
    GOOGLE_CLIENT_SECRET: 'secret',
    GOOGLE_REDIRECT_URL: 'https://mail.example.test/oauth/google/callback',
    GOOGLE_TOKEN_KEY: Buffer.alloc(32, 1).toString('base64'),
    GOOGLE_ACCOUNT: 'Owner@Example.org',
  }
  const env = parseEnv({ ...base, ...google })
  expect(env.google?.account).toBe('owner@example.org')
  expect(env.accounts).toMatchObject([
    { provider: 'gmail', address: 'owner@example.org', password: undefined },
  ])
  expect(parseEnv(base).google).toBeUndefined()
  expect(() => parseEnv({ ...base, GOOGLE_CLIENT_ID: 'id' })).toThrow('GOOGLE_CLIENT_SECRET')
  expect(() => parseEnv({ ...base, ...google, GOOGLE_TOKEN_KEY: 'c2hvcnQ=' })).toThrow('32 bytes')
  // With an IMAP account of the same address nothing is added twice.
  const both = parseEnv({
    ...base,
    ...google,
    GMAIL_IMAP_USER: 'owner@example.org',
    GMAIL_IMAP_APP_PASSWORD: 'p',
  })
  expect(both.accounts).toHaveLength(1)
  expect(both.accounts[0]?.password).toBe('p')
})

test('an API-only account has no IMAP credential to connect with, and Google errors name a class, never a message', async () => {
  const refused = await connectImap(apiOnly).catch((error: unknown) => error)
  expect(refused).toMatchObject({ code: 'imap_not_configured' })
  expect([429, 503, 401, 403, 400].map((status) => new GoogleError(status).code)).toEqual([
    'rate_limited',
    'provider_unavailable',
    'unauthorized',
    'forbidden',
    'google_error',
  ])
})

const answer = (body: unknown, status = 403) => googleFailure(Response.json(body, { status }))

test('a refused Google call keeps the reason token and drops the message', async () => {
  const apiOff = await answer({
    error: {
      code: 403,
      message: 'owner@example.org may not',
      errors: [{ reason: 'accessNotConfigured' }],
    },
  })
  expect(apiOff).toMatchObject({ code: 'forbidden', status: 403, reason: 'accessNotConfigured' })
  expect(apiOff.message).not.toContain('owner@example.org')
  expect(await answer({ error: { status: 'PERMISSION_DENIED' } })).toMatchObject({
    reason: 'PERMISSION_DENIED',
  })
  expect((await answer({ error: { errors: [{ reason: 'a b <script>' }] } })).reason).toBeUndefined()
  expect((await googleFailure(new Response('not json', { status: 403 }))).reason).toBeUndefined()
  // Every consumer of errorCode (sync status and log, write audit rows and their 502) names the reason too.
  expect(errorCode(apiOff)).toBe('forbidden:accessNotConfigured')
  expect(errorCode(new GoogleError(429))).toBe('rate_limited')
  const detail = googleProblem(apiOff).response
  expect(detail).toMatchObject({ detail: 'Google answered forbidden (accessNotConfigured).' })
})

test('one message that cannot be stored is set aside after a few passes and does not block the rest', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'Good one'))
  // A thread id that is no hex number makes this message fail on its own.
  w.google.add(mail('19a0000000000002', 'not-hex', ['INBOX'], 'Poison'))
  w.google.add(mail('19a0000000000003', '19a0000000000003', ['INBOX'], 'Good two'))
  const first = await w.pass()
  expect(first).toMatchObject({ fetched: 2 })
  for (let pass = 0; pass < 5; pass += 1) await w.pass()
  expect((await stored()).map((row) => row.subject)).toEqual(['Good one', 'Good two'])
  const [row] = await db.sql<
    { attempts: number; last_error: string }[]
  >`SELECT attempts, last_error FROM gmail_backlog`
  expect(row?.attempts).toBe(5)
  expect(row?.last_error).toBe('SyntaxError')
  const accounts = (await (await w.call('/accounts')).json()) as {
    accounts: { status: string; backlog: number }[]
  }
  expect(accounts.accounts[0]).toMatchObject({ status: 'ok', backlog: 0 })

  // Gmail naming the message again gives it its attempts back, and a pass counts one attempt, not five.
  w.google.relabel('19a0000000000002', ['INBOX', 'STARRED'])
  w.google.mails.get('19a0000000000002')!.threadId = '19a0000000000002'
  await w.pass()
  expect((await stored()).map((message) => message.subject).toSorted()).toEqual([
    'Good one',
    'Good two',
    'Poison',
  ])
})

test('a pass spends one attempt on a failing message, however long the pass runs', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000002', 'not-hex', ['INBOX'], 'Poison'))
  await w.pass()
  const [row] = await db.sql<{ attempts: number }[]>`SELECT attempts FROM gmail_backlog`
  expect(row?.attempts).toBe(1)
})

test('a NUL in a header is stripped instead of failing the insert', async () => {
  const w = world()
  await w.connect()
  const raw = [
    'From: =?utf-8?Q?A=00B?= <sender@example.com>',
    'To: owner@example.org',
    'Subject: =?utf-8?Q?Null=00subject?=',
    'Message-ID: <nul@example.com>',
    'List-Id: <list=00.example.com>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'body',
    '',
  ].join('\r\n')
  w.google.add({ ...mail('19a0000000000005', '19a0000000000005', ['INBOX']), raw })
  expect(await w.pass()).toMatchObject({ fetched: 1 })
  const [row] = await db.sql<
    { from_name: string; subject: string }[]
  >`SELECT from_name, subject FROM messages`
  expect(row).toEqual({ from_name: 'AB', subject: 'Nullsubject' })
})

test('a Google failure on a live read answers 502 provider_error, not Google status', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'One'))
  await w.pass()
  const [row] = await db.sql<{ id: number }[]>`SELECT id FROM messages`
  w.google.failMessages = 429
  const response = await w.call(`/messages/${row!.id}/raw`)
  expect(response.status).toBe(502)
  expect(((await response.json()) as { type: string }).type).toBe('provider_error')
})

const quota = () =>
  Response.json(
    { error: { code: 403, errors: [{ reason: 'rateLimitExceeded' }] } },
    { status: 403 },
  )

test('a Gmail quota answer (403 rateLimitExceeded) is waited out with growing pauses, then fails the call as rate_limited', async () => {
  const pauses: number[] = []
  let calls = 0
  const api = (limitedFor: number) =>
    createGmailApi({
      accessToken: async () => 'token',
      fetch: async () => {
        calls += 1
        return calls <= limitedFor
          ? quota()
          : Response.json({ emailAddress: 'a@example.org', historyId: '7' })
      },
      sleep: async (ms) => {
        pauses.push(ms)
      },
    })
  expect(await api(2).profile()).toMatchObject({ historyId: '7' })
  expect(pauses).toEqual([1000, 2000])
  calls = 0
  pauses.length = 0
  const failure = await api(99)
    .profile()
    .catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'rate_limited', reason: 'rateLimitExceeded' })
  expect(pauses).toEqual([1000, 2000, 4000, 8000, 16000])
})

test('a throttled pass ends ok with the note, after backing off and keeping what it stored', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000021', '19a0000000000021', ['INBOX'], 'One'))
  w.google.refusalReason = 'rateLimitExceeded'
  w.google.failMessages = 403
  const report = await w.pass()
  expect(report).toMatchObject({ throttled: true, fetched: 0 })
  // Google asks for exponential backoff: five waits, then the pass ends instead of failing the account.
  expect(w.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 16_000])
  const [row] = await db.sql<{ status: string; last_error: string }[]>`
    SELECT status, last_error FROM accounts
  `
  expect(row).toEqual({ status: 'ok', last_error: 'rate_limited' })
})

test('a queued bulk label refresh rebuilds the sets from one listing per label, exactly', async () => {
  const w = world()
  await w.connect()
  const one = mail('19a0000000000031', '19a0000000000031', ['INBOX', 'STARRED'], 'One')
  const two = mail('19a0000000000032', '19a0000000000032', ['SPAM'], 'Two')
  w.google.add(one)
  w.google.add(two)
  await w.pass()
  expect((await stored()).map((row) => row.labels)).toEqual([['INBOX', 'STARRED'], ['SPAM']])

  // A transport switch queues a relabel for every known message; meanwhile one lost a label and one left the inbox.
  await db.sql`
    INSERT INTO gmail_backlog (account_id, provider_id, kind, prio)
    VALUES (${ACCOUNT_ID}, ${one.id}, 'labels', 1), (${ACCOUNT_ID}, ${two.id}, 'labels', 1)
  `
  w.google.mails.get(one.id)!.labelIds = ['INBOX']
  w.google.mails.get(two.id)!.labelIds = ['INBOX', 'STARRED']
  const calls = w.google.gmailRequests.length
  const report = await w.pass()
  expect(report).toMatchObject({ fetched: 0 })
  const since = w.google.gmailRequests.slice(calls)
  // No per-message read, and every listing names one label.
  expect(since.filter((request) => request.path.startsWith('/messages/'))).toHaveLength(0)
  const listings = since.filter((request) => request.path === '/messages')
  expect(listings.length).toBeGreaterThan(0)
  expect(listings.every((request) => request.labelIds.length === 1)).toBe(true)
  expect((await stored()).map((row) => row.labels)).toEqual([['INBOX'], ['INBOX', 'STARRED']])
  const [queued] = await db.sql<{ count: number }[]>`
    SELECT count(*) AS count FROM gmail_backlog WHERE kind = 'labels'
  `
  expect(queued?.count).toBe(0)
})

test('an IMAP fallback pass keeps messages only the API has stored visible', async () => {
  const w = world(withPassword)
  w.imap.gmail = true
  w.imap.folder('[Gmail]/All Mail', '\\All')
  w.imap.add(
    '[Gmail]/All Mail',
    fakeMessage({
      gmailMessageId: '555',
      gmailThreadId: '555',
      gmailLabels: ['\\Inbox'],
      subject: 'Via IMAP',
    }),
  )
  await w.pass()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'Only the API has it'))
  w.google.add(mail('22b', '22b', ['INBOX'], 'Via IMAP'))
  await w.pass()
  await db.sql`UPDATE google_credentials SET invalid_at = now()`
  await w.pass()
  const rows = await stored()
  expect(rows.map((row) => row.gone)).toEqual([false, false])
  expect(rows.map((row) => row.subject).toSorted()).toEqual(['Only the API has it', 'Via IMAP'])
})

test('a dropped connection fails the pass, not the message: no attempt is counted against it', async () => {
  const w = world()
  await w.connect()
  w.google.add(mail('19a0000000000001', '19a0000000000001', ['INBOX'], 'One'))
  w.google.dropMessages = true
  const failure = await w.pass().catch((error: unknown) => error)
  expect(failure).toMatchObject({ code: 'provider_unavailable' })
  const [row] = await db.sql<{ attempts: number }[]>`SELECT attempts FROM gmail_backlog`
  expect(row?.attempts).toBe(0)
  w.google.dropMessages = false
  expect(await w.pass()).toMatchObject({ fetched: 1 })
})
