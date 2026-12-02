/** The parts of cleanup that need no database: keys, the unsubscribe request and its guard, and what the core can never do. */
import { expect, test } from 'bun:test'
import { Glob } from 'bun'
import { mergeAction, listKey } from '../src/cleanup/keys.ts'
import { offerOf } from '../src/cleanup/report.ts'
import { createUnsubscribe, isPrivateAddress, oneClickUrl } from '../src/cleanup/unsubscribe.ts'

test('a List-Id is the id between its brackets, lower-cased', () => {
  expect(listKey('"Weekly News" <News.Example.COM>')).toBe('news.example.com')
  expect(listKey('plain.example')).toBe('plain.example')
  expect(listKey('')).toBeNull()
  expect(listKey(undefined)).toBeNull()
})

test('trash and unsubscribe add up; keep is replaced', () => {
  expect(mergeAction('trash', 'unsubscribe')).toBe('trash_unsubscribe')
  expect(mergeAction('unsubscribe', 'unsubscribe')).toBe('unsubscribe')
  expect(mergeAction('keep', 'trash')).toBe('trash')
  expect(mergeAction(undefined, 'trash_unsubscribe')).toBe('trash_unsubscribe')
})

test('what a List-Unsubscribe header offers', () => {
  expect(offerOf('<https://a.example/u>, <mailto:u@a.example>', true)).toBe('one_click')
  expect(offerOf('<https://a.example/u>', false)).toBe('link')
  expect(offerOf('<mailto:u@a.example>', true)).toBe('mailto')
  expect(offerOf(null, null)).toBe('none')
  // Offered only when the request would be made: the executor's own test decides.
  expect(offerOf('<https://a.example:8443/u>', true)).toBe('none')
  expect(offerOf('<https://a.example:8443/u>, <mailto:u@a.example>', true)).toBe('mailto')
  expect(offerOf('<https://127.0.0.1/u>', true)).toBe('none')
})

test.each([
  ['<https://news.example/u/1>', 'https://news.example/u/1'],
  ['<mailto:u@news.example>, <https://news.example/u/2>', 'https://news.example/u/2'],
])('the one-click target of %s', (header, expected) => {
  expect(oneClickUrl(header)?.href).toBe(expected)
})

test.each([
  '<mailto:u@news.example>',
  '<http://news.example/u>',
  '<https://127.0.0.1/u>',
  '<https://[::1]/u>',
  '<https://localhost/u>',
  '<https://intranet/u>',
  '<https://user:pw@news.example/u>',
  '<https://news.example:8443/u>',
  'https://news.example/no-brackets',
])('%s is never requested', (header) => {
  expect(oneClickUrl(header)).toBeUndefined()
})

test.each([
  '10.0.0.1',
  '127.0.0.1',
  '169.254.1.1',
  '172.16.0.1',
  '192.168.1.1',
  '100.100.1.1',
  '::1',
  'fd00::1',
  'fe80::1',
  '::ffff:10.0.0.1',
  '::ffff:a00:1',
  '::ffff:7f00:1',
  '64:ff9b::a00:1',
  '2002:7f00:1::',
])('%s is not public', (address) => {
  expect(isPrivateAddress(address)).toBe(true)
})

test.each(['93.184.216.34', '8.8.8.8', '2606:4700::1111'])('%s is public', (address) => {
  expect(isPrivateAddress(address)).toBe(false)
})

function recorder(status = 200) {
  const calls: { url: string; method: string | undefined; body: unknown; redirect: unknown }[] = []
  const fake = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method,
      body: init?.body,
      redirect: init?.redirect,
    })
    return new Response(null, { status })
  }) as unknown as typeof fetch
  return { calls, fake }
}

test('unsubscribe is one POST of List-Unsubscribe=One-Click to the https URL, redirects not followed', async () => {
  const { calls, fake } = recorder()
  const unsubscribe = createUnsubscribe({ fetch: fake, resolve: async () => ['93.184.216.34'] })
  expect(await unsubscribe('<mailto:u@news.example>, <https://news.example/u/9?t=1>')).toEqual({
    ok: true,
    status: 'sent',
  })
  expect(calls).toEqual([
    {
      url: 'https://news.example/u/9?t=1',
      method: 'POST',
      body: 'List-Unsubscribe=One-Click',
      redirect: 'manual',
    },
  ])
})

test('a mailto-only header makes no request at all', async () => {
  const { calls, fake } = recorder()
  const unsubscribe = createUnsubscribe({ fetch: fake, resolve: async () => ['93.184.216.34'] })
  expect(await unsubscribe('<mailto:u@news.example>')).toEqual({
    ok: false,
    status: 'no_https_target',
  })
  expect(calls).toEqual([])
})

test('a host that resolves to a private address is not requested', async () => {
  const { calls, fake } = recorder()
  const unsubscribe = createUnsubscribe({
    fetch: fake,
    resolve: async () => ['93.184.216.34', '10.1.2.3'],
  })
  expect(await unsubscribe('<https://news.example/u>')).toEqual({
    ok: false,
    status: 'blocked_address',
  })
  expect(calls).toEqual([])
})

test('a non-2xx answer and a failing request are reported, not thrown', async () => {
  const refused = createUnsubscribe({
    fetch: recorder(404).fake,
    resolve: async () => ['93.184.216.34'],
  })
  expect(await refused('<https://news.example/u>')).toEqual({ ok: false, status: 'http_404' })
  const broken = createUnsubscribe({
    fetch: (async () => {
      throw new Error('socket hang up')
    }) as unknown as typeof fetch,
    resolve: async () => ['93.184.216.34'],
  })
  expect(await broken('<https://news.example/u>')).toEqual({ ok: false, status: 'request_failed' })
})

test('the mail core has no mail transport, and a delete only in the IMAP edits (the Gmail send calls: test/no-send.test.ts)', async () => {
  const transport = /nodemailer|createTransport|smtp|sendmail/i
  const removal = /\.messageDelete\(|\bEXPUNGE\b/i
  const offenders: string[] = []
  for await (const path of new Glob('src/**/*.ts').scan('.')) {
    const text = await Bun.file(path).text()
    // The one place that removes anything on Proton: the core's own draft, and the copy of a message in a gw label.
    if (transport.test(text) || (removal.test(text) && path !== 'src/write/imap-edits.ts')) {
      offenders.push(path)
    }
  }
  expect(offenders).toEqual([])
})
