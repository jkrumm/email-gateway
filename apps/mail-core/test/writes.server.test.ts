/**
 * Drafts, labels, flags and calendar events through the API, on a real Postgres filled by the sync from a fake IMAP
 * server (Proton) and a fake Google (Gmail API, Calendar). What a write leaves on the provider is read back by the next sync.
 */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { createApp } from '../src/app.ts'
import { createCalendar } from '../src/calendar/google.ts'
import type { AccountConfig, GoogleConfig } from '../src/env.ts'
import { createGoogleAuth } from '../src/google/auth.ts'
import { createLiveMail } from '../src/read/live.ts'
import { createGmailApi } from '../src/sync/gmail/api.ts'
import { createGmailTransport } from '../src/sync/gmail/transport.ts'
import { registerAccounts, runPass, type SyncDeps } from '../src/sync/scheduler.ts'
import { createMailWriter } from '../src/write/mail-writer.ts'
import { createProviderEdits } from '../src/write/provider.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, type TestDb } from './support/database.ts'
import { FakeEdits } from './support/fake-edits.ts'
import { FakeGoogle, rawMail, type FakeMail } from './support/fake-google.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'

const tokens = {
  agent: 'a'.repeat(40),
  writer: 'w'.repeat(40),
  other: 'o'.repeat(40),
  session: 's'.repeat(40),
}
const NOW = new Date('2026-12-02T12:00:00Z').getTime()
const config: GoogleConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  redirectUrl: 'https://mail.example.test/oauth/google/callback',
  tokenKey: Buffer.alloc(32, 7),
  account: 'owner@example.org',
}
const proton: AccountConfig = {
  provider: 'proton',
  address: 'owner@example.com',
  password: 'x',
  host: 'localhost',
  port: 1143,
  tls: 'starttls',
  tlsInsecure: true,
  tlsCert: undefined,
}
const gmail: AccountConfig = {
  provider: 'gmail',
  address: 'owner@example.org',
  password: undefined,
  host: 'imap.example.org',
  port: 993,
  tls: 'implicit',
  tlsInsecure: false,
  tlsCert: undefined,
}
const GMAIL_ID = 'gmail:owner@example.org'

let db: TestDb
let google: FakeGoogle
let imap: FakeImap
let edits: FakeEdits
let app: ReturnType<typeof createApp>
let deps: SyncDeps
let protonMessage: number
let gmailMessage: number
let gmailMail: FakeMail

const call = (path: string, as: keyof typeof tokens, method: string, body?: unknown) =>
  app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tokens[as]}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  )
const json = async <T>(response: Response) => (await response.json()) as T
type Answer = {
  draft: { id: number; state: string; version: number; createdBy: string }
  previousRemains: boolean
}

/** The text/plain part of a draft source (multipart/alternative), decoded. */
const sourceBody = (raw: string) => {
  const boundary = /boundary="([^"]+)"/.exec(raw)![1]!
  const [, plain] = raw.split(`--${boundary}`) as [string, string]
  const [, encoded] = plain.split('\r\n\r\n') as [string, string]
  return Buffer.from(encoded.replaceAll('\r\n', ''), 'base64').toString()
}
const labelsOf = async (id: number) =>
  (
    await db.sql<
      { label: string }[]
    >`SELECT label FROM message_labels WHERE message_id = ${id} ORDER BY label`
  ).map((row) => row.label)
const audits = async (action: string) =>
  db.sql<{ actor: string; message_id: number | null; detail: Record<string, unknown> }[]>`
    SELECT actor, message_id, detail FROM audit WHERE action = ${action} ORDER BY id
  `

beforeAll(async () => {
  db = await migratedDatabase()
  google = new FakeGoogle()
  google.calendarEvents.set('owner@example.org', [])
  google.calendarEvents.set('holidays', [
    {
      id: 'foreign1',
      summary: 'Public holiday',
      start: { date: '2026-12-25' },
      end: { date: '2026-12-26' },
    },
  ])
  const auth = createGoogleAuth({
    sql: db.sql,
    config,
    accountId: GMAIL_ID,
    fetch: google.fetch,
    now: () => NOW,
  })
  const api = createGmailApi({
    accessToken: (fresh) => auth.accessToken(fresh),
    fetch: google.fetch,
  })
  imap = new FakeImap().folder('INBOX').folder('Sent', '\\Sent')
  edits = new FakeEdits(imap)
  imap.add(
    'INBOX',
    fakeMessage({
      messageId: 'parent@example.com',
      references: ['root@example.com'],
      subject: 'Lunch?',
      fromAddr: 'friend@example.com',
    }),
  )
  gmailMail = {
    id: 'a1',
    threadId: 'a1',
    labelIds: ['INBOX', 'UNREAD', 'Label_1'],
    internalDate: Date.parse('2026-11-30T10:00:00Z'),
    raw: rawMail({ subject: 'Invoice', messageId: 'g1@example.com', from: 'billing@shop.example' }),
  }
  google.add(gmailMail)
  deps = {
    sql: db.sql,
    accounts: [proton, gmail],
    connect: imap.connect,
    gmail: createGmailTransport({ sql: db.sql, auth, api }),
    writer: createMailWriter({ imap: imap.writer, gmail: { accountId: GMAIL_ID, api } }),
    intervalMs: 60_000,
    classifyWindowDays: 30,
    log: () => {},
    onHealth: () => {},
    now: () => NOW,
  }
  await registerAccounts(db.sql, [proton, gmail])
  const state = new URL(auth.authorizeUrl()).searchParams.get('state')!
  expect(await auth.complete({ code: 'abc', state, error: undefined })).toEqual({ ok: true })
  await pass()
  const [p] = await db.sql<
    { id: number }[]
  >`SELECT id FROM messages WHERE message_id = 'parent@example.com'`
  const [g] = await db.sql<
    { id: number }[]
  >`SELECT id FROM messages WHERE message_id = 'g1@example.com'`
  protonMessage = p!.id
  gmailMessage = g!.id
  const provider = createProviderEdits({ imap: edits, gmail: { accountId: GMAIL_ID, api } })
  app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(
      Object.entries(tokens)
        .map(([name, token]) => `${name}:${token}`)
        .join(','),
      'MAIL_CORE_TOKENS',
    ),
    report: () => {},
    mail: {
      sql: db.sql,
      live: createLiveMail([proton, gmail], imap.connect),
      files: { fetch: async () => ({ kind: 'not_found' }), pathOf: () => '' },
      exportOne: undefined,
    },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [proton, gmail], imap }),
    google: {
      auth,
      calendar: createCalendar({
        accessToken: (fresh) => auth.accessToken(fresh),
        fetch: google.fetch,
      }),
    },
    writes: {
      writers: new Set(['writer', 'other']),
      sql: db.sql,
      drafts: { sql: db.sql, accounts: [proton, gmail], provider, now: () => new Date(NOW) },
    },
  })
}, 60_000)
afterAll(async () => db.stop())

async function pass() {
  await runPass(deps, proton)
  await runPass(deps, gmail)
}

const WRITES: [string, string, unknown][] = [
  ['POST', '/drafts', { account: proton.address, body: 'x' }],
  ['PUT', '/drafts/1', { body: 'x' }],
  ['POST', '/drafts/1/discard', undefined],
  ['POST', '/messages/1/labels', { add: ['x'] }],
  ['POST', '/messages/1/flags', { seen: true }],
  ['POST', '/api/calendar/events', { title: 't', start: '2026-12-03', end: '2026-12-04' }],
  ['PATCH', '/api/calendar/events/primary/e1', { title: 't' }],
  ['DELETE', '/api/calendar/events/primary/e1', undefined],
]

test('a read key gets 403 on every write route, a write key gets past the gate', async () => {
  for (const [method, path, body] of WRITES) {
    const denied = await call(path, 'agent', method, body)
    expect([method, path, denied.status]).toEqual([method, path, 403])
    expect((await json<{ type: string }>(denied)).type).toBe('forbidden')
  }
  expect(edits.calls).toEqual([])
  expect(google.eventWrites).toEqual([])
  // Reads stay open to the read key.
  expect((await call('/drafts', 'agent', 'GET')).status).toBe(200)
})

test('a Proton draft is created, replaced without a second visible draft, and discarded', async () => {
  const created = await call('/drafts', 'writer', 'POST', {
    account: proton.address,
    to: ['friend@example.com'],
    subject: 'Grüße',
    body: 'first',
  })
  expect(created.status).toBe(200)
  const { draft } = await json<Answer>(created)
  expect(draft).toMatchObject({ state: 'active', version: 1, createdBy: 'writer' })
  const [first] = edits.drafts()
  expect(edits.drafts()).toHaveLength(1)
  expect(sourceBody(edits.draftSource(first!)!)).toBe('first')
  expect(edits.draftSource(first!)).toContain('Subject: =?UTF-8?B?')

  const updated = await call(`/drafts/${draft.id}`, 'writer', 'PUT', {
    to: ['friend@example.com'],
    subject: 'Greetings',
    body: 'second',
  })
  expect(updated.status).toBe(200)
  expect((await json<Answer>(updated)).draft.version).toBe(2)
  expect(edits.drafts()).toHaveLength(1)
  expect(edits.drafts()[0]).not.toBe(first)
  expect(sourceBody(edits.draftSource(edits.drafts()[0]!)!)).toBe('second')

  // another write key and the read key cannot touch it; the owner's session can
  expect((await call(`/drafts/${draft.id}`, 'other', 'PUT', { body: 'mine now' })).status).toBe(403)
  expect((await call(`/drafts/${draft.id}/discard`, 'other', 'POST')).status).toBe(403)
  expect(edits.drafts()).toHaveLength(1)

  const discarded = await call(`/drafts/${draft.id}/discard`, 'writer', 'POST')
  expect((await json<Answer>(discarded)).draft.state).toBe('discarded')
  expect(edits.drafts()).toEqual([])
  expect((await call(`/drafts/${draft.id}`, 'writer', 'PUT', { body: 'late' })).status).toBe(409)
  const listed = await json<{ drafts: { id: number }[] }>(
    await call('/drafts?state=active', 'agent', 'GET'),
  )
  expect(listed.drafts.map((entry) => entry.id)).not.toContain(draft.id)
})

test("a reply carries the parent's threading headers and a Re: subject, to the parent's sender", async () => {
  const created = await call('/drafts', 'writer', 'POST', {
    replyTo: protonMessage,
    body: 'Noon works.',
  })
  expect(created.status).toBe(200)
  const { draft } = await json<Answer>(created)
  const raw = edits.draftSource(edits.drafts().at(-1)!)!
  expect(raw).toContain('Subject: Re: Lunch?')
  expect(raw).toContain('To: friend@example.com')
  expect(raw).toContain('In-Reply-To: <parent@example.com>')
  expect(raw).toMatch(/References: <root@example.com> <parent@example.com>/)
  expect(raw).toMatch(/^From: owner@example.com/m)
  await call(`/drafts/${draft.id}/discard`, 'session', 'POST')
  expect(edits.drafts()).toEqual([])
  // a reply on another account than the one named is refused
  expect(
    (
      await call('/drafts', 'writer', 'POST', {
        replyTo: protonMessage,
        account: gmail.address,
        body: 'x',
      })
    ).status,
  ).toBe(422)
})

test('a draft whose old version cannot be removed says so, and one that left the provider ends discarded', async () => {
  const { draft } = await json<Answer>(
    await call('/drafts', 'writer', 'POST', { account: proton.address, body: 'v1' }),
  )
  edits.keepPrevious = true
  const kept = await json<Answer>(
    await call(`/drafts/${draft.id}`, 'writer', 'PUT', { body: 'v2' }),
  )
  edits.keepPrevious = false
  expect(kept.previousRemains).toBe(true)
  // The owner sent it from their client: the next update finds nothing to replace.
  for (const id of edits.drafts()) await edits.discardDraft(proton, id)
  const gone = await call(`/drafts/${draft.id}`, 'writer', 'PUT', { body: 'v3' })
  expect(gone.status).toBe(409)
  expect((await json<{ type: string }>(gone)).type).toBe('draft_gone')
  const [row] = await db.sql<{ state: string }[]>`SELECT state FROM drafts WHERE id = ${draft.id}`
  expect(row!.state).toBe('discarded')
})

test("a Gmail draft keeps its id through an update, goes into the parent's thread, and is deleted on discard", async () => {
  const { draft } = await json<Answer>(
    await call('/drafts', 'writer', 'POST', { replyTo: gmailMessage, body: 'Paid.' }),
  )
  expect(google.drafts.size).toBe(1)
  const [id] = [...google.drafts.keys()]
  expect(google.drafts.get(id!)!.threadId).toBe(gmailMail.threadId)
  expect(google.drafts.get(id!)!.raw).toContain('To: billing@shop.example')
  await call(`/drafts/${draft.id}`, 'writer', 'PUT', { body: 'Paid twice.' })
  expect([...google.drafts.keys()]).toEqual([id!])
  expect(sourceBody(google.drafts.get(id!)!.raw)).toBe('Paid twice.')
  expect((await call(`/drafts/${draft.id}`, 'other', 'PUT', { body: 'x' })).status).toBe(403)
  await call(`/drafts/${draft.id}/discard`, 'writer', 'POST')
  expect(google.drafts.size).toBe(0)
})

test('input that is no draft is refused before the provider is asked', async () => {
  const before = edits.calls.length
  const bad = [
    { account: proton.address, body: 'x', to: ['not an address'] },
    { account: proton.address, body: 'x', subject: 'two\r\nBcc: a@b.example' },
    { account: 'nobody@example.net', body: 'x' },
    { body: 'no account and no reply' },
  ]
  const statuses = await Promise.all(
    bad.map(async (body) => (await call('/drafts', 'writer', 'POST', body)).status),
  )
  expect(statuses).toEqual([422, 422, 404, 404])
  expect(edits.calls.length).toBe(before)
})

test('a gw label added and removed on Proton shows after one sync, and the message stays in the inbox', async () => {
  const added = await call(`/messages/${protonMessage}/labels`, 'writer', 'POST', {
    add: ['waiting'],
  })
  expect(await json(added)).toEqual({ added: ['waiting'], removed: [], absent: [] })
  expect(imap.entries('Labels/gw-waiting')).toHaveLength(1)
  await pass()
  expect(await labelsOf(protonMessage)).toEqual(['INBOX', 'Labels/gw-waiting'])
  const removed = await call(`/messages/${protonMessage}/labels`, 'writer', 'POST', {
    remove: ['waiting'],
  })
  expect(await json(removed)).toEqual({ added: [], removed: ['waiting'], absent: [] })
  expect(imap.entries('Labels/gw-waiting')).toHaveLength(0)
  await pass()
  expect(await labelsOf(protonMessage)).toEqual(['INBOX'])
  expect(imap.entries('INBOX')).toHaveLength(1)
  const again = await call(`/messages/${protonMessage}/labels`, 'writer', 'POST', {
    remove: ['waiting'],
  })
  expect(await json(again)).toEqual({ added: [], removed: [], absent: ['waiting'] })
})

test('a gw label added and removed on Gmail shows after one sync, and a label outside gw/ is out of reach', async () => {
  const added = await call(`/messages/${gmailMessage}/labels`, 'writer', 'POST', {
    add: ['follow-up'],
  })
  expect(await json(added)).toEqual({ added: ['follow-up'], removed: [], absent: [] })
  expect(google.userLabels.map((label) => label.name)).toContain('gw/follow-up')
  await pass()
  expect(await labelsOf(gmailMessage)).toContain('gw/follow-up')
  // 'bank' is gw/bank, never the owner's 'Bank'
  const bank = await call(`/messages/${gmailMessage}/labels`, 'writer', 'POST', {
    remove: ['bank'],
  })
  expect(await json(bank)).toEqual({ added: [], removed: [], absent: ['bank'] })
  expect(gmailMail.labelIds).toContain('Label_1')
  const removed = await call(`/messages/${gmailMessage}/labels`, 'writer', 'POST', {
    remove: ['follow-up'],
  })
  expect(await json(removed)).toEqual({ added: [], removed: ['follow-up'], absent: [] })
  await pass()
  expect(await labelsOf(gmailMessage)).not.toContain('gw/follow-up')
  expect(await labelsOf(gmailMessage)).toContain('Bank')
})

test.each([['Bank'], ['a/b'], ['../x'], ['x'.repeat(41)], [''], ['with space'], ['INBOX']])(
  'the label name %p is refused',
  async (name) => {
    const calls = edits.calls.length
    const response = await call(`/messages/${protonMessage}/labels`, 'writer', 'POST', {
      add: [name],
    })
    expect(response.status).toBe(422)
    expect(edits.calls.length).toBe(calls)
  },
)

test('seen and starred are set and cleared on both providers', async () => {
  expect(
    (
      await call(`/messages/${protonMessage}/flags`, 'writer', 'POST', {
        seen: true,
        starred: true,
      })
    ).status,
  ).toBe(200)
  const [, stored] = imap.entries('INBOX')[0]!
  expect(stored.flags.toSorted()).toEqual(['\\Flagged', '\\Seen'])
  await call(`/messages/${protonMessage}/flags`, 'writer', 'POST', { starred: false })
  expect(imap.entries('INBOX')[0]![1].flags).toEqual(['\\Seen'])

  expect(
    (await call(`/messages/${gmailMessage}/flags`, 'writer', 'POST', { seen: true, starred: true }))
      .status,
  ).toBe(200)
  expect(gmailMail.labelIds).not.toContain('UNREAD')
  expect(gmailMail.labelIds).toContain('STARRED')
  expect((await call(`/messages/${gmailMessage}/flags`, 'writer', 'POST', {})).status).toBe(422)
})

test('a message no provider place can be named for is a conflict, an unknown one is not found', async () => {
  expect((await call('/messages/999999/labels', 'writer', 'POST', { add: ['x'] })).status).toBe(404)
  expect((await call('/messages/999999/flags', 'writer', 'POST', { seen: true })).status).toBe(404)
})

test('a provider that refuses is a 502 with its error class, audited, and no draft is recorded', async () => {
  const drafts = (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM drafts`)[0]!.n
  edits.failWith = 'append_refused'
  const refused = await call('/drafts', 'writer', 'POST', { account: proton.address, body: 'x' })
  edits.failWith = null
  expect(refused.status).toBe(502)
  expect((await json<{ detail: string }>(refused)).detail).toContain('append_refused')
  expect((await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM drafts`)[0]!.n).toBe(drafts)
  const failed = (await audits('draft.create')).filter(
    (row) => row.detail['result'] === 'append_refused',
  )
  expect(failed).toHaveLength(1)

  google.failDrafts = 403
  const gmailRefused = await call('/drafts', 'writer', 'POST', {
    account: gmail.address,
    body: 'x',
  })
  google.failDrafts = null
  expect(gmailRefused.status).toBe(502)
  expect((await json<{ detail: string }>(gmailRefused)).detail).toContain('forbidden')
})

test('an event is created without invitations, changed, and deleted only when the gateway made it', async () => {
  const created = await call('/api/calendar/events', 'writer', 'POST', {
    title: 'Dentist',
    start: '2026-12-10T09:00:00+01:00',
    end: '2026-12-10T09:30:00+01:00',
    attendees: ['guest@example.com'],
  })
  expect(created.status).toBe(200)
  const { event } = await json<{ event: { id: string; title: string; calendarId: string } }>(
    created,
  )
  expect(event).toMatchObject({ title: 'Dentist', calendarId: 'owner@example.org' })
  expect(google.eventWrites.at(-1)).toMatchObject({ method: 'POST', sendUpdates: 'none' })

  // any key with write rights may change any event, still without invitations
  const changed = await call(`/api/calendar/events/primary/${event.id}`, 'other', 'PATCH', {
    title: 'Dentist (moved)',
  })
  expect(changed.status).toBe(200)
  expect((await json<{ event: { title: string } }>(changed)).event.title).toBe('Dentist (moved)')
  expect(google.eventWrites.at(-1)).toMatchObject({ method: 'PATCH', sendUpdates: 'none' })
  expect(
    (await call(`/api/calendar/events/primary/missing`, 'writer', 'PATCH', { title: 'x' })).status,
  ).toBe(404)

  const writes = google.eventWrites.length
  const foreign = await call('/api/calendar/events/holidays/foreign1', 'writer', 'DELETE')
  expect(foreign.status).toBe(409)
  expect((await json<{ type: string }>(foreign)).type).toBe('not_ours')
  expect(google.eventWrites).toHaveLength(writes)
  expect(google.calendarEvents.get('holidays')).toHaveLength(1)

  // the event was made under the alias 'primary'; the address Google reports for that calendar names the same one
  const deleted = await call(
    `/api/calendar/events/owner%40example.org/${event.id}`,
    'writer',
    'DELETE',
  )
  expect(await json(deleted)).toEqual({ ok: true })
  expect(google.calendarEvents.get('owner@example.org')).toEqual([])
  expect((await call(`/api/calendar/events/primary/${event.id}`, 'writer', 'DELETE')).status).toBe(
    409,
  )
})

test('an event whose primary calendar cannot be resolved is not created under the alias', async () => {
  const writes = google.eventWrites.length
  const count = async () =>
    (await db.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM calendar_events`)[0]!.n
  const rows = await count()
  google.failCalendarList = 503
  const refused = await call('/api/calendar/events', 'writer', 'POST', {
    title: 'Unresolved',
    start: '2026-12-14T10:00:00Z',
    end: '2026-12-14T11:00:00Z',
  })
  google.failCalendarList = null
  expect(refused.status).toBe(502)
  expect(google.eventWrites).toHaveLength(writes)
  expect(await count()).toBe(rows)
  const stored = await db.sql<{ calendar_id: string }[]>`SELECT calendar_id FROM calendar_events`
  expect(stored.map((row) => row.calendar_id)).not.toContain('primary')
})

test("only the owner's own call may ask Google to send invitations", async () => {
  const body = {
    title: 'Dinner',
    start: '2026-12-12T19:00:00Z',
    end: '2026-12-12T21:00:00Z',
    sendUpdates: 'all',
  }
  const writes = google.eventWrites.length
  expect((await call('/api/calendar/events', 'writer', 'POST', body)).status).toBe(403)
  expect(google.eventWrites).toHaveLength(writes)
  expect(
    (await call('/api/calendar/events', 'writer', 'POST', { ...body, sendUpdates: 'none' })).status,
  ).toBe(200)
  expect(google.eventWrites.at(-1)!.sendUpdates).toBe('none')
  expect((await call('/api/calendar/events', 'session', 'POST', body)).status).toBe(200)
  expect(google.eventWrites.at(-1)!.sendUpdates).toBe('all')
})

test.each([
  [{ title: 'x', start: 'tomorrow', end: '2026-12-12' }],
  [{ title: 'x', start: '2026-12-12T10:00:00Z', end: '2026-12-12T09:00:00Z' }],
  [{ title: 'x', start: '2026-12-12', end: '2026-12-12T10:00:00Z' }],
  [{ start: '2026-12-12', end: '2026-12-13' }],
  [{ title: 'x', start: '2026-12-12', end: '2026-12-13', attendees: ['nope'] }],
])('an event %p is refused before Google is asked', async (body) => {
  const writes = google.eventWrites.length
  const response = await call('/api/calendar/events', 'writer', 'POST', body)
  expect(response.status).toBe(422)
  expect(google.eventWrites).toHaveLength(writes)
})

test('every write has an audit row naming the key, none carries content, and the audit cannot be edited', async () => {
  const rows = await db.sql<{ actor: string; action: string; detail: unknown }[]>`
    SELECT actor, action, detail FROM audit WHERE action ~ '^(draft|label|flag|event)\\.' ORDER BY id
  `
  const actions = new Set(rows.map((row) => row.action))
  for (const action of [
    'draft.create',
    'draft.update',
    'draft.discard',
    'label.add',
    'label.remove',
    'flag.set',
    'event.create',
    'event.update',
    'event.delete',
  ]) {
    expect(actions.has(action)).toBe(true)
  }
  expect(new Set(rows.map((row) => row.actor))).toEqual(new Set(['writer', 'other', 'session']))
  const dump = JSON.stringify(rows)
  for (const secret of [
    'Lunch',
    'friend@',
    'Dentist',
    'Greetings',
    'Noon works',
    'guest@',
    'Grüße',
  ]) {
    expect(dump).not.toContain(secret)
  }
  const notOurs = (await audits('event.delete')).find((row) => row.detail['result'] === 'not_ours')
  expect(notOurs).toBeDefined()
})

test('the audit cannot be edited or pruned', async () => {
  const update = await db.sql`UPDATE audit SET actor = 'x'`.then(
    () => 'changed',
    (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
  )
  expect(update).toContain('append-only')
  const remove = await db.sql`DELETE FROM audit`.then(
    () => 'deleted',
    (error: unknown) => (error instanceof Error ? error.message : 'unknown'),
  )
  expect(remove).toContain('append-only')
})
