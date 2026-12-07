/** The pure parts: environment, folder choice, identity, header parsing, telemetry headers, error codes. */
import { expect, test } from 'bun:test'
import type { FetchMessageObject } from 'imapflow'
import { accountId, parseEnv } from '../src/env.ts'
import { sameGoogleAccount } from '../src/google/auth.ts'
import { plainTextToHtml } from '../src/write/html.ts'
import { buildMime, isAddress, isHeaderSafe } from '../src/write/mime.ts'
import { gmailLabelName, isLabelName, protonLabelFolder } from '../src/write/names.ts'
import { selectFolders } from '../src/sync/folders.ts'
import { identityOf } from '../src/sync/identity.ts'
import { attachmentsOf, headerValue, toHeaderRecord } from '../src/sync/imap.ts'
import { parseBody } from '../src/sync/bodies.ts'
import { errorCode } from '../src/sync/scheduler.ts'
import { containsPattern } from '../src/read/queries.ts'
import { createUnitBudget } from '../src/sync/gmail/budget.ts'
import { fakeMessage } from './support/fake-imap.ts'

const base = { DATABASE_URL: 'postgres:///mail', MAIL_CORE_TOKENS: `agent:${'a'.repeat(32)}` }

test('every numbered Proton credential becomes an account, with no cap, and Gmail after them', () => {
  const env = parseEnv({
    ...base,
    IMAP_HOST: 'bridge.example.com',
    IMAP_USER: 'a@example.com',
    IMAP_PASSWORD: 'p1',
    IMAP_USER_2: 'b@example.com',
    IMAP_PASSWORD_2: 'p2',
    IMAP_USER_7: 'c@example.com',
    IMAP_PASSWORD_7: 'p7',
    GMAIL_IMAP_USER: 'd@example.org',
    GMAIL_IMAP_APP_PASSWORD: 'g',
    IMAP_TLS_INSECURE: 'true',
  })
  expect(
    env.accounts.map(
      (account) => `${account.provider}:${account.address}:${account.port}:${account.tls}`,
    ),
  ).toEqual([
    'proton:a@example.com:1143:starttls',
    'proton:b@example.com:1143:starttls',
    'proton:c@example.com:1143:starttls',
    'gmail:d@example.org:993:implicit',
  ])
  expect(env.accounts[0]?.tlsInsecure).toBe(true)
  expect(env.llm).toBeUndefined()
  expect(env.port).toBe(7742)
  expect(accountId({ provider: 'proton', address: 'A@Example.com' })).toBe('proton:a@example.com')
})

test('the environment refuses what cannot run', () => {
  expect(() => parseEnv({ ...base, IMAP_HOST: 'h', IMAP_USER: 'a@example.com' })).toThrow(
    'IMAP_PASSWORD',
  )
  expect(() => parseEnv({ ...base, GMAIL_IMAP_USER: 'a@example.com' })).toThrow(
    'GMAIL_IMAP_APP_PASSWORD',
  )
  expect(() => parseEnv({ DATABASE_URL: 'x' })).toThrow('MAIL_CORE_TOKENS')
  expect(() => parseEnv({ ...base, APP_ENV: 'prod', GIT_SHA: 'unknown' })).toThrow('GIT_SHA')
  expect(
    parseEnv({
      ...base,
      LLM_BASE_URL: 'https://llm.example.com/v1',
      LLM_API_KEY: 'k',
      LLM_MODEL: 'm',
    }).llm,
  ).toEqual({
    wire: 'openai-compatible',
    effort: 'low',
    baseUrl: 'https://llm.example.com/v1',
    apiKey: 'k',
    model: 'm',
    concurrency: 16,
  })
  const llm = { ...base, LLM_BASE_URL: 'https://llm.example.com', LLM_API_KEY: 'k', LLM_MODEL: 'm' }
  expect(parseEnv({ ...llm, LLM_WIRE: 'anthropic', LLM_EFFORT: 'medium' }).llm).toMatchObject({
    wire: 'anthropic',
    effort: 'medium',
  })
  expect(() => parseEnv({ ...llm, LLM_WIRE: 'gemini' })).toThrow('LLM_WIRE')
  expect(() => parseEnv({ ...llm, LLM_EFFORT: 'max' })).toThrow('LLM_EFFORT')
  expect(
    parseEnv({
      ...base,
      LLM_BASE_URL: 'https://llm.example.com/v1',
      LLM_API_KEY: 'k',
      LLM_MODEL: 'm',
      LLM_CONCURRENCY: '4',
    }).llm?.concurrency,
  ).toBe(4)
})

test('attachment settings: a cache under the home directory, export off without DOCUMENTS_DIR, OCR switchable', () => {
  const env = parseEnv(base)
  expect(env.attachmentCacheDir.endsWith('/.mail-core/attachments')).toBe(true)
  expect(env.documentsDir).toBeUndefined()
  expect(env.exportHorizonMonths).toBe(24)
  expect(env.ocrBin).toBe('ocrmypdf')
  const set = parseEnv({
    ...base,
    ATTACHMENT_CACHE_DIR: '/example/cache',
    DOCUMENTS_DIR: '/example/documents',
    EXPORT_HORIZON_MONTHS: '12',
    OCR_BIN: 'off',
    HC_BIN: '/example/hc',
  })
  expect(set).toMatchObject({
    attachmentCacheDir: '/example/cache',
    documentsDir: '/example/documents',
    exportHorizonMonths: 12,
    ocrBin: undefined,
    hcBin: '/example/hc',
  })
})

test('folder choice: Proton skips All Mail and Starred, Gmail takes All Mail, Spam and Trash', () => {
  const listed = [
    { path: 'INBOX', specialUse: '\\Inbox', noSelect: false },
    { path: 'All Mail', specialUse: '\\All', noSelect: false },
    { path: 'Starred', specialUse: '\\Flagged', noSelect: false },
    { path: 'Folders', specialUse: undefined, noSelect: true },
    { path: 'Labels/Bank', specialUse: undefined, noSelect: false },
    { path: 'Archive', specialUse: '\\Archive', noSelect: false },
  ]
  expect(selectFolders('proton', listed).map((folder) => folder.path)).toEqual([
    'INBOX',
    'Archive',
    'Labels/Bank',
  ])
  const gmail = [
    { path: 'INBOX', specialUse: undefined, noSelect: false },
    { path: '[Gmail]/Alle Nachrichten', specialUse: '\\All', noSelect: false },
    { path: '[Gmail]/Spam', specialUse: '\\Junk', noSelect: false },
    { path: '[Gmail]/Papierkorb', specialUse: '\\Trash', noSelect: false },
    { path: '[Gmail]/Gesendet', specialUse: '\\Sent', noSelect: false },
  ]
  expect(selectFolders('gmail', gmail).map((folder) => folder.path)).toEqual([
    '[Gmail]/Alle Nachrichten',
    '[Gmail]/Spam',
    '[Gmail]/Papierkorb',
  ])
  expect(() => selectFolders('gmail', [gmail[0]!])).toThrow('All')
})

test('identity: Gmail id, else Message-ID, else a hash equal for copies', () => {
  const record = { ...fakeMessage(), uid: 1 }
  expect(identityOf({ ...record, gmailMessageId: '42', messageId: 'x@example.com' })).toBe('gm:42')
  expect(identityOf({ ...record, messageId: 'x@example.com' })).toBe('mid:x@example.com')
  expect(identityOf(record)).toMatch(/^hash:[0-9a-f]{64}$/)
  expect(identityOf({ ...record, uid: 9 })).toBe(identityOf(record))
})

test('header records from an imapflow fetch', () => {
  const headers = Buffer.from(
    'References: <a@example.com>\r\n <b@example.com>\r\nList-Id: News <news.example.com>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n',
  )
  const fetched = {
    seq: 1,
    uid: 7,
    size: 1234,
    flags: new Set(['\\Seen', '\\Recent']),
    envelope: {
      date: new Date('2026-11-01T00:00:00Z'),
      subject: 'Hi',
      messageId: '<m@example.com>',
      inReplyTo: '<b@example.com>',
      from: [{ name: 'Ann', address: 'Ann@Example.com' }],
      to: [{ address: 'owner@example.com' }],
      cc: [],
    },
    headers,
    labels: new Set(['\\Inbox']),
    emailId: '99',
    threadId: '77',
    bodyStructure: {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/plain' },
        {
          part: '2',
          type: 'application/pdf',
          disposition: 'attachment',
          dispositionParameters: { filename: 'a.pdf' },
          size: 10,
        },
        { part: '3', type: 'image/png', disposition: 'inline', parameters: { name: 'logo.png' } },
        { part: '4', type: 'message/rfc822' },
      ],
    },
  } as unknown as FetchMessageObject
  const record = toHeaderRecord(fetched)
  expect(record).toMatchObject({
    uid: 7,
    flags: ['\\Seen'],
    fromAddr: 'ann@example.com',
    fromName: 'Ann',
    messageId: 'm@example.com',
    inReplyTo: 'b@example.com',
    references: ['a@example.com', 'b@example.com'],
    listId: 'News <news.example.com>',
    listUnsubscribePost: true,
    gmailMessageId: '99',
    gmailThreadId: '77',
    gmailLabels: ['\\Inbox'],
  })
  expect(
    record.attachments.map((attachment) => [
      attachment.part,
      attachment.filename,
      attachment.inline,
    ]),
  ).toEqual([
    ['2', 'a.pdf', false],
    ['3', 'logo.png', true],
    ['4', null, false],
  ])
  expect(headerValue(headers, 'list-unsubscribe')).toBeUndefined()
  expect(attachmentsOf(undefined)).toEqual([])
})

test('bodies: text part, else text from HTML; NUL removed', async () => {
  const html = await parseBody(
    new TextEncoder().encode(
      'Subject: x\r\nContent-Type: text/html\r\n\r\n<p>Hello&nbsp;<b>world</b></p><style>p{}</style>\r\n',
    ),
  )
  expect(html.text).toBe('Hello world')
  const text = await parseBody(
    new TextEncoder().encode('Subject: x\r\nContent-Type: text/plain\r\n\r\nplain\u0000 text\r\n'),
  )
  expect(text.text?.trim()).toBe('plain text')
})

test('small helpers', () => {
  expect(errorCode({ authenticationFailed: true })).toBe('authentication_failed')
  expect(errorCode({ code: 'ECONNREFUSED' })).toBe('ECONNREFUSED')
  expect(errorCode(new TypeError('x'))).toBe('TypeError')
  expect(errorCode('x')).toBe('unknown')
  expect(containsPattern('50%_off\\')).toBe('%50\\%\\_off\\\\%')
})

test('the unit budget waits for its share of the minute, and stops waiting when the pass is stopping', async () => {
  // 600 units a minute: a ten-second wait buys 60 units.
  const waits: number[] = []
  const budget = createUnitBudget({
    unitsPerMinute: 600,
    sleep: async (ms) => {
      waits.push(ms)
    },
  })
  expect(await budget.take(600, () => false)).toBe(true)
  expect(waits).toEqual([])
  expect(await budget.take(60, () => false)).toBe(true)
  expect(waits).toEqual([6_000])
  expect(await budget.take(1_000, () => true)).toBe(false)
  expect(waits).toEqual([6_000, 100_000])
})

test('MAIL_CORE_WRITE_KEYS names the keys that may write, and a name without a token stops the boot', () => {
  const tokens = `agent:${'a'.repeat(32)},writer:${'w'.repeat(32)}`
  expect(parseEnv({ ...base, MAIL_CORE_TOKENS: tokens }).writeKeys.size).toBe(0)
  expect([
    ...parseEnv({ ...base, MAIL_CORE_TOKENS: tokens, MAIL_CORE_WRITE_KEYS: ' writer, ' }).writeKeys,
  ]).toEqual(['writer'])
  expect(() =>
    parseEnv({ ...base, MAIL_CORE_TOKENS: tokens, MAIL_CORE_WRITE_KEYS: 'writer,typo' }),
  ).toThrow('MAIL_CORE_WRITE_KEYS')
})

test('label names are lower case words, and each provider gets its own spelling of the gw namespace', () => {
  for (const name of ['needs-me', 'a', '2026', 'x'.repeat(40)]) expect(isLabelName(name)).toBe(true)
  for (const name of ['', 'Needs', 'a/b', '-x', 'a b', '..', 'x'.repeat(41), 'gw/x', 'ä']) {
    expect(isLabelName(name)).toBe(false)
  }
  expect(protonLabelFolder('needs-me')).toBe('Labels/gw-needs-me')
  expect(gmailLabelName('needs-me')).toBe('gw/needs-me')
})

test('a draft source has CRLF headers, an encoded subject, a base64 body and the reply headers', () => {
  const raw = buildMime({
    from: 'me@example.com',
    to: ['a@example.com', 'b@example.com'],
    cc: ['c@example.com'],
    subject: 'Grüße aus Köln, ein sehr langer Betreff mit vielen Wörtern darin',
    body: 'Zeile 1\nZeile 2 — ünïcode',
    messageId: '<gw-1@example.com>',
    inReplyTo: '<p@example.com>',
    references: Array.from({ length: 12 }, (_, n) => `<ref-number-${n}@example.com>`),
    date: new Date('2026-12-02T12:00:00Z'),
  })
  const [head] = raw.split('\r\n\r\n') as [string]
  expect(head).toContain('To: a@example.com, b@example.com\r\nCc: c@example.com')
  expect(head).toContain('Date: Wed, 02 Dec 2026 12:00:00 +0000')
  expect(head).toContain('In-Reply-To: <p@example.com>')
  expect(head).not.toMatch(/[^\r]\n/)
  expect(head.split('\r\n').every((line) => line.length <= 78)).toBe(true)
  const subject = /Subject: ((?:.|\r\n )*)/.exec(head)![1]!.replaceAll('\r\n ', ' ')
  expect(subject.split(' ').every((word) => /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(word))).toBe(
    true,
  )
  expect(
    Buffer.from(
      subject
        .split(' ')
        .map((word) => Buffer.from(word.slice(10, -2), 'base64').toString())
        .join(''),
    ).toString(),
  ).toBe('Grüße aus Köln, ein sehr langer Betreff mit vielen Wörtern darin')
  const [, text] = raw.split(`--${/boundary="([^"]+)"/.exec(raw)![1]}`) as [string, string]
  expect(partOf(text).payload).toBe('Zeile 1\r\nZeile 2 — ünïcode')
})

/** One part of a multipart body: its header block and its base64 payload, decoded. */
function partOf(chunk: string): { readonly head: string; readonly payload: string } {
  const [head, encoded] = chunk.replace(/^\r\n/, '').split('\r\n\r\n') as [string, string]
  return { head, payload: Buffer.from(encoded.replaceAll('\r\n', ''), 'base64').toString() }
}

test('a draft is multipart/alternative: the plain part as before, then a generated HTML part', () => {
  const long = 'x'.repeat(120)
  const body = `Hallo Anna,\n\nhier die Punkte:\n- eins & <zwei>\n- drei\n\nin dieser Reihenfolge:\n1. erstens\n2. zweitens\n\n${long}`
  const raw = buildMime({
    from: 'me@example.com',
    to: ['a@example.com'],
    cc: [],
    subject: 'Test',
    body,
    messageId: '<gw-2@example.com>',
    date: new Date('2026-12-07T12:00:00Z'),
  })
  const boundary = /boundary="([^"]+)"/.exec(raw)![1]!
  expect(raw).toContain('Content-Type: multipart/alternative;\r\n boundary="')
  const [, plain, html, end] = raw.split(`--${boundary}`) as [string, string, string, string]
  expect(partOf(plain).head).toContain('Content-Type: text/plain; charset=utf-8')
  expect(partOf(plain).payload).toBe(body.replaceAll('\n', '\r\n'))
  expect(partOf(html).head).toContain('Content-Type: text/html; charset=utf-8')
  const page = partOf(html).payload
  expect(page).toContain('<p>Hallo Anna,</p>')
  expect(page).toContain(
    '<p>hier die Punkte:</p><ul><li>eins &amp; &lt;zwei&gt;</li><li>drei</li></ul>',
  )
  expect(page).toContain('<p>in dieser Reihenfolge:</p><ol><li>erstens</li><li>zweitens</li></ol>')
  expect(page).toContain(`<p>${long}</p>`)
  expect(end).toBe('--\r\n')
})

test('plain text to HTML: paragraphs, line breaks, both list kinds, escapes and a list start number', () => {
  expect(plainTextToHtml('Eins\nzwei\n\n- a\n- <b>\n\n2. x\n3. y\n\nDone & dusted')).toBe(
    '<div style="font-family: Arial, Helvetica, sans-serif; font-size: 14px; line-height: 1.5; color: #222">' +
      '<p>Eins<br>zwei</p><ul><li>a</li><li>&lt;b&gt;</li></ul>' +
      '<ol start="2"><li>x</li><li>y</li></ol><p>Done &amp; dusted</p></div>',
  )
})

test('what can sit in a header or a recipient list is checked, so a value cannot add a header', () => {
  expect(isHeaderSafe('a subject')).toBe(true)
  for (const value of ['a\r\nBcc: x@example.com', 'a\nb', 'a\rb', 'a\u0000b']) {
    expect(isHeaderSafe(value)).toBe(false)
  }
  expect(isAddress('a.b+c@sub.example.com')).toBe(true)
  for (const value of [
    'a@b',
    'a b@example.com',
    'a@example.com, b@example.com',
    '"x"@example.com',
    '<a@example.com>',
    'a@@example.com',
  ]) {
    expect(isAddress(value)).toBe(false)
  }
})

test('one Google account under gmail.com and googlemail.com: dots, case and a +tag do not name another mailbox', () => {
  expect(sameGoogleAccount({ a: 'owner@gmail.com', b: 'owner@googlemail.com' })).toBe(true)
  expect(sameGoogleAccount({ a: 'O.W.N.E.R+news@GoogleMail.com', b: 'owner@gmail.com' })).toBe(true)
  expect(sameGoogleAccount({ a: 'owner@example.org', b: 'Owner@Example.ORG' })).toBe(true)
  const different: [string, string][] = [
    ['owner@gmail.com', 'owner2@gmail.com'],
    ['owner@gmail.com', 'owner@example.org'],
    ['owner@example.org', 'owner+tag@example.org'],
    ['owner@example.org', 'owner@googlemail.com'],
    ['owner@gmail.com', 'gmail.com'],
  ]
  for (const [a, b] of different) expect(sameGoogleAccount({ a, b })).toBe(false)
})
