/**
 * Hands the documents among the attachments to the Dokumente inbox. Which are documents: a PDF the triage called an
 * invoice, or one whose file name or subject names a kind of document. Each lands once, by its hash: a second identical
 * attachment is recorded as a duplicate and writes nothing. Terms, cancellation and privacy pages (by file name, or by a
 * hash seen under such a name) are recorded as `skipped_boilerplate` and never written; an export on request is exempt.
 * The share is written through `ShareWriter`.
 */
import type { Sql } from '../db/client.ts'
import type { AttachmentFiles } from './files.ts'
import { BOILERPLATE_NAME_SQL, isBoilerplateName, MAX_ATTACHMENT_BYTES } from './kinds.ts'
import type { ShareFile, ShareWriter } from './share.ts'
import { errorCode } from '../sync/scheduler.ts'

export type ExportReason = 'triage' | 'rule' | 'request'

/** Words that make an attachment a document when the triage has not called its message an invoice (POSIX alternation). */
const DOCUMENT_PATTERN =
  'rechnung|invoice|beleg|quittung|receipt|kontoauszug|statement|vertrag|contract|steuer|bescheid|mahnung|abrechnung|police|policy'

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = [5, 30, 180, 1440]

export type Item = { messageId: number; ordinal: number; reason: ExportReason }
export type Candidate = Item & { reason: 'triage' | 'rule' }

/**
 * Attachments to export next: newest first, within the horizon, not yet exported, tried fewer than MAX_ATTEMPTS times.
 * Boilerplate-named PDFs are included from any mail: exportItems records them as skipped, which keeps their hash.
 */
async function candidates(
  sql: Sql,
  options: { horizonMonths: number; limit: number },
): Promise<Candidate[]> {
  const rows = await sql<{ message_id: number; ordinal: number; reason: 'triage' | 'rule' }[]>`
    SELECT t.message_id, t.ordinal,
      CASE WHEN c.status = 'done' AND c.category = 'invoice' THEN 'triage' ELSE 'rule' END AS reason
    FROM attachments t
    JOIN messages m ON m.id = t.message_id
    LEFT JOIN classifications c ON c.message_id = m.id
    LEFT JOIN attachment_exports e ON e.message_id = t.message_id AND e.ordinal = t.ordinal
    WHERE m.gone_at IS NULL
      AND NOT t.inline
      AND (t.size IS NULL OR t.size <= ${MAX_ATTACHMENT_BYTES})
      AND (t.content_type = 'application/pdf'
        OR (t.content_type = 'application/octet-stream' AND lower(coalesce(t.filename, '')) LIKE '%.pdf'))
      AND m.date >= now() - make_interval(months => ${options.horizonMonths})
      -- the triage has spoken (or never will: no model, or mail older than its window)
      AND (c.message_id IS NULL OR c.status <> 'pending' OR m.first_seen_at < now() - interval '1 hour')
      AND (
        (
          coalesce(c.tier, '') <> 'noise'
          AND (
            (c.status = 'done' AND c.category = 'invoice')
            OR coalesce(t.filename, '') ~* ${DOCUMENT_PATTERN}
            OR m.subject ~* ${DOCUMENT_PATTERN}
          )
        )
        -- boilerplate is a candidate in any mail, so its hash is remembered before a copy turns up in an invoice mail
        OR coalesce(t.filename, '') ~* ${BOILERPLATE_NAME_SQL}
      )
      AND (e.message_id IS NULL OR (e.status = 'failed' AND e.attempts < ${MAX_ATTEMPTS} AND e.next_at <= now()))
    ORDER BY m.date DESC NULLS LAST, t.message_id, t.ordinal
    LIMIT ${options.limit}
  `
  return rows.map((row) => ({
    messageId: row.message_id,
    ordinal: row.ordinal,
    reason: row.reason,
  }))
}

type Meta = {
  message_id: number
  ordinal: number
  identity: string
  account: string
  provider: string
  mid: string | null
  subject: string
  from_addr: string
  date: Date | null
  filename: string | null
  content_type: string
  size: number | null
}

async function metaOf(sql: Sql, items: readonly Item[]): Promise<Map<string, Meta>> {
  const found = new Map<string, Meta>()
  for (const item of items) {
    const [row] = await sql<Meta[]>`
      SELECT t.message_id, t.ordinal, m.identity, a.address AS account, a.provider, m.message_id AS mid,
        m.subject, m.from_addr, m.date, t.filename, t.content_type, t.size
      FROM attachments t JOIN messages m ON m.id = t.message_id JOIN accounts a ON a.id = m.account_id
      WHERE t.message_id = ${item.messageId} AND t.ordinal = ${item.ordinal} AND m.gone_at IS NULL
    `
    if (row) found.set(`${item.messageId}/${item.ordinal}`, row)
  }
  return found
}

/** A file name safe on the share: the base name, letters, digits and `._-`, at most 120 characters, extension kept. */
export function safeName(filename: string | null, fallback: string): string {
  const base = (filename ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .normalize('NFC')
    .replaceAll(/[^\p{L}\p{N}._-]+/gu, '_')
    .replaceAll(/_{2,}/g, '_')
    .replace(/^[._]+/, '')
  if (cleaned === '') return fallback
  const dot = cleaned.lastIndexOf('.')
  const extension = dot > 0 ? cleaned.slice(dot).slice(0, 12) : ''
  const stem = (dot > 0 ? cleaned.slice(0, dot) : cleaned).slice(0, 120 - extension.length)
  return `${stem}${extension}`
}

export function inboxName(
  meta: Pick<Meta, 'date' | 'filename' | 'ordinal'>,
  sha256: string,
): string {
  const day = meta.date ? meta.date.toISOString().slice(0, 10) : '0000-00-00'
  return `${day}-${sha256.slice(0, 8)}-${safeName(meta.filename, `attachment-${meta.ordinal}.pdf`)}`
}

export type ExportDeps = {
  readonly sql: Sql
  readonly files: AttachmentFiles
  readonly writer: ShareWriter
  readonly horizonMonths: number
  readonly log: (line: string) => void
}

export type ExportOutcome =
  | {
      readonly status: 'exported' | 'duplicate'
      readonly sha256: string
      readonly name: string | null
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'provider_missing' }
  | { readonly status: 'fetch_failed' }
  | { readonly status: 'too_large' }

/** The attachments among `items` written (or recognised as written before), in one share call. */
async function exportItems(
  deps: ExportDeps,
  items: readonly Item[],
): Promise<Map<string, ExportOutcome>> {
  const { sql } = deps
  const outcomes = new Map<string, ExportOutcome>()
  const meta = await metaOf(sql, items)
  type Staged = { key: string; reason: ExportReason; meta: Meta; sha256: string }
  const staged: Staged[] = []
  for (const item of items) {
    const key = `${item.messageId}/${item.ordinal}`
    const row = meta.get(key)
    if (!row) {
      outcomes.set(key, { status: 'not_found' })
      continue
    }
    const [done] = await sql<
      { sha256: string; status: 'exported' | 'duplicate'; name: string | null }[]
    >`
      SELECT sha256, status, name FROM attachment_exports
      WHERE message_id = ${item.messageId} AND ordinal = ${item.ordinal} AND status IN ('exported', 'duplicate')
    `
    if (done) {
      outcomes.set(key, { status: done.status, sha256: done.sha256, name: done.name })
      continue
    }
    if (row.size !== null && row.size > MAX_ATTACHMENT_BYTES) {
      outcomes.set(key, { status: 'too_large' })
      continue
    }
    try {
      const fetched = await deps.files.fetch(item.messageId, item.ordinal)
      if (fetched.kind !== 'found') {
        outcomes.set(key, { status: fetched.kind })
        if (fetched.kind === 'provider_missing')
          await recordFailure(sql, item, item.reason, 'provider_missing')
        continue
      }
      staged.push({ key, reason: item.reason, meta: row, sha256: fetched.file.sha256 })
    } catch (error) {
      await recordFailure(sql, item, item.reason, errorCode(error))
      outcomes.set(key, { status: 'fetch_failed' })
    }
  }

  // Boilerplate is dropped, its hash remembered; identical bytes: the first of them is written, every other one
  // (here or exported before) is a duplicate.
  const toWrite: Staged[] = []
  const names = new Map<string, string>()
  // A hash named like boilerplate anywhere in this batch is boilerplate for every copy of it, whatever the order.
  const boilerplate = new Set(
    staged
      .filter((entry) => entry.reason !== 'request' && isBoilerplateName(entry.meta.filename))
      .map((entry) => entry.sha256),
  )
  for (const entry of staged) {
    if (
      entry.reason !== 'request' &&
      (boilerplate.has(entry.sha256) || (await isKnownBoilerplate(sql, entry.sha256)))
    ) {
      await record(sql, entry, 'skipped_boilerplate', null)
      continue
    }
    const written = await sql<{ name: string | null }[]>`
      SELECT name FROM attachment_exports WHERE sha256 = ${entry.sha256} AND status = 'exported'
    `
    const before = written[0]?.name ?? names.get(entry.sha256)
    if (before !== undefined) {
      await record(sql, entry, 'duplicate', before)
      outcomes.set(entry.key, { status: 'duplicate', sha256: entry.sha256, name: before })
      continue
    }
    const name = inboxName(entry.meta, entry.sha256)
    names.set(entry.sha256, name)
    toWrite.push(entry)
  }
  if (toWrite.length === 0) return outcomes

  const shareFiles: ShareFile[] = toWrite.map((entry) => ({
    name: names.get(entry.sha256) ?? '',
    source: deps.files.pathOf(entry.sha256),
    sidecar: sidecarOf(entry.meta, entry.sha256, entry.reason),
  }))
  try {
    await deps.writer.put(shareFiles)
  } catch (error) {
    for (const entry of toWrite) {
      await recordFailure(
        sql,
        { messageId: entry.meta.message_id, ordinal: entry.meta.ordinal },
        entry.reason,
        errorCode(error),
      )
    }
    throw error
  }
  for (const entry of toWrite) {
    const name = names.get(entry.sha256) ?? null
    await record(sql, entry, 'exported', name)
    outcomes.set(entry.key, { status: 'exported', sha256: entry.sha256, name })
  }
  return outcomes
}

/** Whether these bytes were skipped before under a boilerplate file name. */
async function isKnownBoilerplate(sql: Sql, sha256: string): Promise<boolean> {
  const rows = await sql`
    SELECT 1 FROM attachment_exports WHERE sha256 = ${sha256} AND status = 'skipped_boilerplate' LIMIT 1
  `
  return rows.length > 0
}

function sidecarOf(meta: Meta, sha256: string, reason: ExportReason) {
  return {
    source: 'mail-core',
    reason,
    messageKey: meta.message_id,
    identity: meta.identity,
    account: meta.account,
    messageId: meta.mid,
    subject: meta.subject,
    from: meta.from_addr,
    date: meta.date ? meta.date.toISOString() : null,
    attachment: {
      ordinal: meta.ordinal,
      filename: meta.filename,
      contentType: meta.content_type,
      size: meta.size,
    },
    sha256,
  }
}

async function record(
  sql: Sql,
  entry: { meta: Meta; sha256: string; reason: ExportReason },
  status: 'exported' | 'duplicate' | 'skipped_boilerplate',
  name: string | null,
): Promise<void> {
  await sql`
    INSERT INTO attachment_exports (message_id, ordinal, sha256, status, reason, name)
    VALUES (${entry.meta.message_id}, ${entry.meta.ordinal}, ${entry.sha256}, ${status}, ${entry.reason}, ${name})
    ON CONFLICT (message_id, ordinal) DO UPDATE SET
      sha256 = EXCLUDED.sha256, status = EXCLUDED.status, name = EXCLUDED.name, error = NULL, updated_at = now()
  `
}

async function recordFailure(
  sql: Sql,
  item: { messageId: number; ordinal: number },
  reason: ExportReason,
  code: string,
): Promise<void> {
  await sql`
    INSERT INTO attachment_exports (message_id, ordinal, status, reason, attempts, error, next_at)
    VALUES (${item.messageId}, ${item.ordinal}, 'failed', ${reason}, 1, ${code},
      now() + make_interval(mins => ${BACKOFF_MINUTES[0] ?? 5}))
    ON CONFLICT (message_id, ordinal) DO UPDATE SET
      attempts = attachment_exports.attempts + 1, error = EXCLUDED.error, updated_at = now(),
      next_at = now() + make_interval(
        mins => (${sql.array([...BACKOFF_MINUTES])}::int[])[least(attachment_exports.attempts + 1, ${BACKOFF_MINUTES.length})]
      )
    WHERE attachment_exports.status = 'failed'
  `
}

/** One turn of the continuous export: the next candidates, in a batch. Returns how many it tried. */
export async function exportBatch(deps: ExportDeps, limit: number): Promise<number> {
  const next = await candidates(deps.sql, { horizonMonths: deps.horizonMonths, limit })
  if (next.length === 0) return 0
  const outcomes = await exportItems(deps, next)
  const written = [...outcomes.values()].filter((outcome) => outcome.status === 'exported').length
  if (written > 0) deps.log(`[export] ${written} documents handed to the inbox`)
  return next.length
}

/** One attachment on request (API, CLI), whatever its kind of message: the same pipeline, no rule check. */
export async function exportOne(
  deps: ExportDeps,
  target: { messageId: number; ordinal: number },
): Promise<ExportOutcome> {
  const key = `${target.messageId}/${target.ordinal}`
  const outcomes = await exportItems(deps, [{ ...target, reason: 'request' }])
  return outcomes.get(key) ?? { status: 'not_found' }
}
