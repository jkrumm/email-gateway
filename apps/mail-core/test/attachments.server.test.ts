/** Attachment bytes, text, search and the documents inbox, on a real Postgres filled by the sync from a fake IMAP server. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.ts'
import { createBlobStore, sha256Hex } from '../src/attachments/blobs.ts'
import { exportBatch, exportOne, type ExportDeps } from '../src/attachments/export.ts'
import { BOILERPLATE_NAME_SQL, isBoilerplateName } from '../src/attachments/kinds.ts'
import { createAttachmentFiles, type AttachmentFiles } from '../src/attachments/files.ts'
import { directShareWriter, type ShareWriter } from '../src/attachments/share.ts'
import { extractBatch, startLoop } from '../src/attachments/worker.ts'
import type { AccountConfig } from '../src/env.ts'
import { createLiveMail } from '../src/read/live.ts'
import { registerAccounts, runPass } from '../src/sync/scheduler.ts'
import { cleanupPorts } from './support/cleanup-ports.ts'
import { migratedDatabase, truncate, type TestDb } from './support/database.ts'
import { fakeMessage, FakeImap } from './support/fake-imap.ts'
import { failure } from './support/failure.ts'
import { buildPdf } from './support/pdf.ts'

const token = 'a'.repeat(40)
const account: AccountConfig = {
  provider: 'proton',
  address: 'owner@example.com',
  password: 'x',
  host: 'localhost',
  port: 1143,
  tls: 'starttls',
  tlsInsecure: true,
  tlsCert: undefined,
}
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000)

const invoicePdf = buildPdf([
  'Invoice number quokka-42 for services rendered',
  'Total due 99 EUR payable now',
])
const scanPdf = buildPdf(['A cover page with a real text layer', ''])

let db: TestDb
let work: string
let imap: FakeImap
let files: AttachmentFiles
let call: (path: string, init?: RequestInit) => Promise<Response>
let exporter: ExportDeps
let share: string
const ids: Record<string, number> = {}

function pdfMessage(
  messageId: string,
  subject: string,
  filename: string,
  bytes: Uint8Array,
  date = daysAgo(3),
) {
  return fakeMessage({
    messageId,
    subject,
    date,
    fromAddr: 'billing@example.com',
    attachments: [
      {
        ordinal: 1,
        part: '2',
        filename,
        contentType: 'application/pdf',
        size: bytes.length,
        inline: false,
      },
    ],
    parts: { '2': bytes },
  })
}

const listShare = async () => (await readdir(join(share, 'Eingang', 'Mail'))).toSorted()

/** The triage window: mail seen more than an hour ago no longer waits for a classification. */
const settle = () => db.sql`UPDATE messages SET first_seen_at = now() - interval '2 hours'`

async function sync() {
  await runPass(
    {
      sql: db.sql,
      accounts: [account],
      connect: imap.connect,
      intervalMs: 60_000,
      classifyWindowDays: 30,
      log: () => {},
      onHealth: () => {},
      now: () => Date.now(),
    },
    account,
  )
  const rows = await db.sql<
    { id: number; message_id: string }[]
  >`SELECT id, message_id FROM messages`
  for (const row of rows) ids[row.message_id] = row.id
}

beforeAll(async () => {
  db = await migratedDatabase()
  work = await mkdtemp(join(tmpdir(), 'mail-core-attachments-'))
  share = join(work, 'share')
  await Bun.write(join(share, '.keep'), '')
  imap = new FakeImap().folder('INBOX')
  const live = createLiveMail([account], imap.connect)
  files = createAttachmentFiles({ sql: db.sql, live, blobs: createBlobStore(join(work, 'cache')) })
  exporter = {
    sql: db.sql,
    files,
    writer: directShareWriter(share),
    horizonMonths: 24,
    log: () => {},
  }
  const app = createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`agent:${token}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: { sql: db.sql, live, files, exportOne: (target) => exportOne(exporter, target) },
    cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap }),
  })
  call = (path, init = {}) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}` },
      }),
    )
  await registerAccounts(db.sql, [account])
}, 60_000)
afterAll(async () => {
  await db.stop()
  await rm(work, { recursive: true, force: true })
})

describe('download and cache', () => {
  test('an attachment is fetched once, cached by hash and served with its sha256', async () => {
    imap.add(
      'INBOX',
      pdfMessage('inv-1@example.com', 'Rechnung 2026-11', 'rechnung.pdf', invoicePdf),
    )
    await sync()
    const id = ids['inv-1@example.com']
    const first = await call(`/messages/${id}/attachments/1`)
    expect(first.status).toBe(200)
    const bytes = new Uint8Array(await first.arrayBuffer())
    expect(bytes).toEqual(invoicePdf)
    expect(first.headers.get('x-content-sha256')).toBe(sha256Hex(invoicePdf))
    const [row] = await db.sql<
      { sha256: string }[]
    >`SELECT sha256 FROM attachments WHERE message_id = ${id ?? 0}`
    expect(row?.sha256).toBe(sha256Hex(invoicePdf))
    // The provider is not asked again: with the message gone from the fake server the cache still answers.
    const connects = imap.connects
    const second = await call(`/messages/${id}/attachments/1`)
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(invoicePdf)
    expect(imap.connects).toBe(connects)
    const list = (await (await call(`/messages/${id}/attachments`)).json()) as {
      attachments: { sha256: string; textStatus: string; exportStatus: string | null }[]
    }
    expect(list.attachments[0]).toMatchObject({
      sha256: sha256Hex(invoicePdf),
      textStatus: 'pending',
      exportStatus: null,
    })
  })

  test('a missing attachment is 404', async () => {
    expect((await call(`/messages/${ids['inv-1@example.com']}/attachments/9`)).status).toBe(404)
    expect((await call(`/messages/${ids['inv-1@example.com']}/attachments/9/text`)).status).toBe(
      404,
    )
  })
})

describe('text and search', () => {
  test('the worker reads the PDF; a word from it finds the message, with the attachment as the snippet', async () => {
    imap.add(
      'INBOX',
      pdfMessage('plain-1@example.com', 'Scan of the lease', 'lease.pdf', scanPdf, daysAgo(40)),
    )
    await sync()
    expect(await extractBatch(db.sql, { files, ocr: undefined }, 10)).toBe(2)
    const found = (await (await call('/search?q=quokka-42')).json()) as {
      total: number
      messages: { id: number; snippet: string }[]
    }
    expect(found.total).toBe(1)
    expect(found.messages[0]?.id).toBe(ids['inv-1@example.com'])
    expect(found.messages[0]?.snippet).toContain('rechnung.pdf')
    expect(found.messages[0]?.snippet).toContain('«quokka»')
    const byName = (await (await call('/search?q=rechnung.pdf')).json()) as { total: number }
    expect(byName.total).toBe(1)
    const text = (await (
      await call(`/messages/${ids['inv-1@example.com']}/attachments/1/text`)
    ).json()) as {
      untrusted: boolean
      status: string
      pages: number
      text: string
    }
    expect(text).toMatchObject({ untrusted: true, status: 'done', pages: 2 })
    expect(text.text).toContain('99 EUR')
    const scan = (await (
      await call(`/messages/${ids['plain-1@example.com']}/attachments/1/text`)
    ).json()) as {
      status: string
    }
    expect(scan.status).toBe('scan')
    expect(await extractBatch(db.sql, { files, ocr: undefined }, 10)).toBe(0)
  })

  test('the worker backs off a failing fetch and gives up on a vanished attachment', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'broken-1@example.com',
        'Broken',
        'broken.pdf',
        new TextEncoder().encode('not a pdf'),
      ),
    )
    await sync()
    expect(await extractBatch(db.sql, { files, ocr: undefined }, 10)).toBe(1)
    const [row] = await db.sql<{ text_status: string; text_attempts: number }[]>`
      SELECT text_status, text_attempts FROM attachments WHERE message_id = ${ids['broken-1@example.com'] ?? 0}
    `
    expect(row).toEqual({ text_status: 'pending', text_attempts: 1 })
    expect(await extractBatch(db.sql, { files, ocr: undefined }, 10)).toBe(0)
  })
})

describe('worker edge cases', () => {
  test('an attachment the provider no longer has is failed, not retried', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'gone-1@example.com',
        'Vanishing',
        'v.pdf',
        buildPdf(['A page that will vanish from the server']),
      ),
    )
    await sync()
    const unfetchable: AttachmentFiles = {
      pathOf: (sha256) => files.pathOf(sha256),
      fetch: async () => ({ kind: 'provider_missing' }),
    }
    expect(await extractBatch(db.sql, { files: unfetchable, ocr: undefined }, 10)).toBe(1)
    const [row] = await db.sql<{ text_status: string }[]>`
      SELECT text_status FROM attachments WHERE message_id = ${ids['gone-1@example.com'] ?? 0}
    `
    expect(row?.text_status).toBe('failed')
  })

  test('the loop keeps working, idles after a failed batch and stops on request', async () => {
    let calls = 0
    const loop = startLoop({
      name: 'test',
      work: async () => {
        calls += 1
        if (calls === 2) throw new Error('boom')
        return 1
      },
      idleMs: 60_000,
      log: () => {},
    })
    await Bun.sleep(50)
    await loop.stop()
    // one batch of work, then a failing one: the loop idles after it and the stop wakes it
    expect(calls).toBe(2)
  })
})

describe('documents inbox', () => {
  test('a document by its subject lands once with a sidecar; an identical one is a duplicate', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'inv-2@example.com',
        'Fwd: Rechnung 2026-11',
        'invoice-copy.pdf',
        invoicePdf,
        daysAgo(2),
      ),
    )
    imap.add(
      'INBOX',
      pdfMessage(
        'news-1@example.com',
        'Weekly digest',
        'flyer.pdf',
        buildPdf(['A flyer with offers and more offers']),
        daysAgo(2),
      ),
    )
    await sync()
    await settle()
    expect(await exportBatch(exporter, 10)).toBe(2)
    const names = await listShare()
    const sha = sha256Hex(invoicePdf)
    const written = names.filter((name) => !name.endsWith('.json'))
    expect(written).toHaveLength(1)
    expect(written[0]).toContain(sha.slice(0, 8))
    expect(names).toContain(`${written[0]}.json`)
    const sidecar = JSON.parse(
      await readFile(join(share, 'Eingang', 'Mail', `${written[0]}.json`), 'utf-8'),
    )
    expect(sidecar).toMatchObject({
      messageKey: expect.any(Number),
      account: 'owner@example.com',
      sha256: sha,
      subject: expect.stringContaining('Rechnung'),
      from: 'billing@example.com',
    })
    const rows = await db.sql<{ message_id: number; status: string; sha256: string }[]>`
      SELECT message_id, status, sha256 FROM attachment_exports ORDER BY status, message_id
    `
    expect(rows.map((row) => row.status)).toEqual(['duplicate', 'exported'])
    expect(new Set(rows.map((row) => row.sha256))).toEqual(new Set([sha]))
    // Nothing more to do, and a flyer without a document word was never taken.
    expect(await exportBatch(exporter, 10)).toBe(0)
    expect(await listShare()).toEqual(names)
    const flyer =
      await db.sql`SELECT 1 FROM attachment_exports WHERE message_id = ${ids['news-1@example.com'] ?? 0}`
    expect(flyer).toHaveLength(0)
  })

  test('the triage category invoice makes a document, a noise tier does not, and mail beyond the horizon waits', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'tri-1@example.com',
        'Your order',
        'order.pdf',
        buildPdf(['Order confirmation for the quokka plush']),
        daysAgo(1),
      ),
    )
    imap.add(
      'INBOX',
      pdfMessage(
        'tri-2@example.com',
        'Statement for you',
        'statement.pdf',
        buildPdf(['Marketing statement of promotions']),
        daysAgo(1),
      ),
    )
    imap.add(
      'INBOX',
      pdfMessage(
        'old-1@example.com',
        'Rechnung 2019',
        'old.pdf',
        buildPdf(['An invoice from a long time ago']),
        daysAgo(1200),
      ),
    )
    await sync()
    await settle()
    await db.sql`
      INSERT INTO classifications (message_id, status, category, tier)
      VALUES (${ids['tri-1@example.com'] ?? 0}, 'done', 'invoice', 'records'),
             (${ids['tri-2@example.com'] ?? 0}, 'done', 'marketing', 'noise')
      ON CONFLICT (message_id) DO UPDATE SET status = EXCLUDED.status, category = EXCLUDED.category, tier = EXCLUDED.tier
    `
    expect(await exportBatch(exporter, 10)).toBe(1)
    const reasons = await db.sql<{ message_id: number; reason: string }[]>`
      SELECT message_id, reason FROM attachment_exports WHERE message_id = ${ids['tri-1@example.com'] ?? 0}
    `
    expect([...reasons]).toEqual([{ message_id: ids['tri-1@example.com'] ?? 0, reason: 'triage' }])
    expect(await exportBatch({ ...exporter, horizonMonths: 600 }, 10)).toBe(1)
  })

  test('on request: the route exports any attachment once and says so for a repeat', async () => {
    const id = ids['news-1@example.com'] ?? 0
    const first = await call(`/messages/${id}/attachments/1/export`, { method: 'POST' })
    expect(first.status).toBe(200)
    expect(await first.json()).toMatchObject({
      status: 'exported',
      name: expect.stringContaining('flyer.pdf'),
    })
    const again = (await (
      await call(`/messages/${id}/attachments/1/export`, { method: 'POST' })
    ).json()) as {
      status: string
    }
    expect(again.status).toBe('exported')
    expect((await call('/messages/999999/attachments/1/export', { method: 'POST' })).status).toBe(
      404,
    )
    const list = (await (await call(`/messages/${id}/attachments`)).json()) as {
      attachments: { exportStatus: string }[]
    }
    expect(list.attachments[0]?.exportStatus).toBe('exported')
  })

  test('topic documents list what was filed', async () => {
    const topic = await db.sql<
      { id: number }[]
    >`INSERT INTO topics (title) VALUES ('Contract') RETURNING id`
    const topicId = topic[0]?.id ?? 0
    await db.sql`UPDATE messages SET topic_id = ${topicId} WHERE id IN (${ids['inv-1@example.com'] ?? 0}, ${ids['inv-2@example.com'] ?? 0})`
    const detail = (await (await call(`/topics/${topicId}`)).json()) as {
      documents: { messageId: number; status: string; sha256: string }[]
    }
    expect(detail.documents.map((item) => item.status).toSorted()).toEqual([
      'duplicate',
      'exported',
    ])
    expect(new Set(detail.documents.map((item) => item.sha256))).toEqual(
      new Set([sha256Hex(invoicePdf)]),
    )
  })

  test('a failing share is recorded with a backoff and retried until the attempts run out', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'fail-1@example.com',
        'Rechnung failing',
        'fail.pdf',
        buildPdf(['The failing share document page']),
        daysAgo(1),
      ),
    )
    await sync()
    await settle()
    const writer: ShareWriter = {
      put: async () => {
        throw new Error('share down')
      },
    }
    const broken = { ...exporter, writer }
    expect(await failure(exportBatch(broken, 10))).toBe('share down')
    const [row] = await db.sql<{ status: string; attempts: number }[]>`
      SELECT status, attempts FROM attachment_exports WHERE message_id = ${ids['fail-1@example.com'] ?? 0}
    `
    expect(row).toEqual({ status: 'failed', attempts: 1 })
    // Backed off: not a candidate again right away; once due, it goes through.
    expect(await exportBatch(exporter, 10)).toBe(0)
    await db.sql`UPDATE attachment_exports SET next_at = now() - interval '1 minute' WHERE status = 'failed'`
    expect(await exportBatch(exporter, 10)).toBe(1)
    const [done] = await db.sql<{ status: string }[]>`
      SELECT status FROM attachment_exports WHERE message_id = ${ids['fail-1@example.com'] ?? 0}
    `
    expect(done?.status).toBe('exported')
  })

  test('a provider that cannot be read is a 502 on request, recorded as a failed export', async () => {
    imap.add(
      'INBOX',
      pdfMessage(
        'down-1@example.com',
        'Rechnung offline',
        'down.pdf',
        buildPdf(['The provider is down for this one']),
      ),
    )
    await sync()
    const down: AttachmentFiles = {
      pathOf: (sha256) => files.pathOf(sha256),
      fetch: async () => {
        throw new Error('connection refused')
      },
    }
    const app = createApp({
      health: createHealth('abc1234'),
      tokens: parseTokens(`agent:${token}`, 'MAIL_CORE_TOKENS'),
      report: () => {},
      mail: {
        sql: db.sql,
        live: createLiveMail([account], imap.connect),
        files: down,
        exportOne: (target) => exportOne({ ...exporter, files: down }, target),
      },
      cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap }),
    })
    const id = ids['down-1@example.com'] ?? 0
    const response = await app.handle(
      new Request(`http://localhost/messages/${id}/attachments/1/export`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    expect(response.status).toBe(502)
    const [row] = await db.sql<{ status: string; reason: string }[]>`
      SELECT status, reason FROM attachment_exports WHERE message_id = ${id}
    `
    expect(row).toEqual({ status: 'failed', reason: 'request' })
  })

  test('terms by file name are skipped with their hash remembered, an invoice still lands, a request overrides', async () => {
    const termsPdf = buildPdf(['General terms and conditions of the supplier'])
    const otherInvoice = buildPdf(['Invoice number okapi-7 total 12 EUR'])
    imap.add(
      'INBOX',
      pdfMessage('terms-1@example.com', 'Rechnung 2026-12', 'AGB_2026.pdf', termsPdf),
    )
    imap.add(
      'INBOX',
      pdfMessage('terms-2@example.com', 'Rechnung 2026-12 Anhang', 'anhang.pdf', termsPdf),
    )
    imap.add(
      'INBOX',
      pdfMessage('inv-3@example.com', 'Rechnung 2026-12', 'rechnung-dezember.pdf', otherInvoice),
    )
    await sync()
    await settle()
    const before = await listShare()
    expect(await exportBatch(exporter, 10)).toBe(3)
    const statusOf = async (messageId: string) => {
      const [row] = await db.sql<{ status: string; name: string | null }[]>`
        SELECT status, name FROM attachment_exports WHERE message_id = ${ids[messageId] ?? 0}
      `
      return row
    }
    expect(await statusOf('terms-1@example.com')).toEqual({
      status: 'skipped_boilerplate',
      name: null,
    })
    // Same bytes under a harmless name: skipped by the remembered hash.
    expect(await statusOf('terms-2@example.com')).toEqual({
      status: 'skipped_boilerplate',
      name: null,
    })
    expect((await statusOf('inv-3@example.com'))?.status).toBe('exported')
    const added = (await listShare()).filter((name) => !before.includes(name))
    expect(added.filter((name) => !name.endsWith('.json'))).toHaveLength(1)
    expect(added.join()).toContain('rechnung-dezember.pdf')
    expect(await exportBatch(exporter, 10)).toBe(0)

    const listed = (await (
      await call(`/messages/${ids['terms-1@example.com']}/attachments`)
    ).json()) as { attachments: { exportStatus: string }[] }
    expect(listed.attachments[0]?.exportStatus).toBe('skipped_boilerplate')

    const requested = await call(`/messages/${ids['terms-1@example.com']}/attachments/1/export`, {
      method: 'POST',
    })
    expect(await requested.json()).toMatchObject({ status: 'exported' })
  })

  test('terms in a mail that is no document are skipped too, and their hash holds for a later invoice mail', async () => {
    const termsPdf = buildPdf(['Terms of the order shop, version two'])
    imap.add(
      'INBOX',
      pdfMessage('terms-3@example.com', 'Your order 4711', 'Terms.pdf', termsPdf, daysAgo(5)),
    )
    await sync()
    await settle()
    expect(await exportBatch(exporter, 10)).toBe(1)
    imap.add(
      'INBOX',
      pdfMessage('terms-4@example.com', 'Rechnung 2026-12-b', 'beilage.pdf', termsPdf, daysAgo(1)),
    )
    await sync()
    await settle()
    const before = await listShare()
    expect(await exportBatch(exporter, 10)).toBe(1)
    expect(await listShare()).toEqual(before)
    const rows = await db.sql<{ status: string }[]>`
      SELECT status FROM attachment_exports
      WHERE message_id IN (${ids['terms-3@example.com'] ?? 0}, ${ids['terms-4@example.com'] ?? 0})
    `
    expect(rows.map((row) => row.status)).toEqual(['skipped_boilerplate', 'skipped_boilerplate'])
  })

  test('the SQL and the TypeScript word list agree', async () => {
    const names = [
      'AGB.pdf',
      'Rechnung_AGB.pdf',
      'Geschäftsbedingungen.pdf',
      'Terms of Service.pdf',
      'magbe.pdf',
      'determs.pdf',
      'Privacy.pdf',
      'invoice.pdf',
      'Widerrufsrecht.pdf',
      'Cancellation.pdf',
      'Datenschutz.pdf',
      'Käuferagb.pdf',
      'Conditions.pdf',
    ]
    for (const name of names) {
      const [row] = await db.sql<
        { hit: boolean }[]
      >`SELECT ${name}::text ~* ${BOILERPLATE_NAME_SQL} AS hit`
      expect({ name, hit: row?.hit }).toEqual({ name, hit: isBoilerplateName(name) })
    }
  })

  test('without a configured inbox the export route is 503', async () => {
    const app = createApp({
      health: createHealth('abc1234'),
      tokens: parseTokens(`agent:${token}`, 'MAIL_CORE_TOKENS'),
      report: () => {},
      mail: {
        sql: db.sql,
        live: createLiveMail([account], imap.connect),
        files,
        exportOne: undefined,
      },
      cleanup: cleanupPorts({ sql: db.sql, accounts: [account], imap }),
    })
    const response = await app.handle(
      new Request('http://localhost/messages/1/attachments/1/export', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      }),
    )
    expect(response.status).toBe(503)
  })
})

test('truncate leaves the schema usable', async () => {
  await truncate(db.sql)
  expect(await db.sql`SELECT 1 FROM attachment_exports`).toHaveLength(0)
})
