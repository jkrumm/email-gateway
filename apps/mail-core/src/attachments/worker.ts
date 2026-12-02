/**
 * Reads the text of attachments in the background: PDFs and plain text, newest mail first, a bounded batch per turn.
 * It never keeps the bytes (the cache fills on download and export), only the hash and the text.
 */
import type { Sql } from '../db/client.ts'
import { errorCode } from '../sync/scheduler.ts'
import type { AttachmentFiles } from './files.ts'
import { extractAttachmentText, type Ocr } from './text.ts'

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = [10, 60, 360, 1440]

type Pending = {
  message_id: number
  ordinal: number
  content_type: string
  filename: string | null
}

export async function extractBatch(
  sql: Sql,
  deps: { files: AttachmentFiles; ocr: Ocr | undefined },
  limit: number,
): Promise<number> {
  const rows = await sql<Pending[]>`
    SELECT t.message_id, t.ordinal, t.content_type, t.filename
    FROM attachments t JOIN messages m ON m.id = t.message_id
    WHERE t.text_status = 'pending' AND t.text_next_at <= now() AND m.gone_at IS NULL
    ORDER BY m.date DESC NULLS LAST, t.message_id, t.ordinal
    LIMIT ${limit}
  `
  for (const row of rows) {
    try {
      const outcome = await deps.files.fetch(row.message_id, row.ordinal, { keep: false })
      if (outcome.kind !== 'found') {
        await setStatus(sql, row, 'failed')
        continue
      }
      const extracted = await extractAttachmentText(
        { bytes: outcome.file.bytes, contentType: row.content_type, filename: row.filename },
        deps.ocr,
      )
      if (!extracted) {
        await setStatus(sql, row, 'skipped')
        continue
      }
      await sql`
        UPDATE attachments SET text_status = ${extracted.status}, text_content = ${extracted.text},
          text_pages = ${extracted.pages}, text_extracted_at = now()
        WHERE message_id = ${row.message_id} AND ordinal = ${row.ordinal}
      `
    } catch (error) {
      await retryLater(sql, row, errorCode(error))
    }
  }
  return rows.length
}

const setStatus = (sql: Sql, row: Pending, status: 'skipped' | 'failed') =>
  sql`UPDATE attachments SET text_status = ${status} WHERE message_id = ${row.message_id} AND ordinal = ${row.ordinal}`

async function retryLater(sql: Sql, row: Pending, _code: string): Promise<void> {
  const [updated] = await sql<{ text_attempts: number }[]>`
    UPDATE attachments SET text_attempts = text_attempts + 1
    WHERE message_id = ${row.message_id} AND ordinal = ${row.ordinal} RETURNING text_attempts
  `
  const attempts = updated?.text_attempts ?? MAX_ATTEMPTS
  if (attempts >= MAX_ATTEMPTS) {
    await setStatus(sql, row, 'failed')
    return
  }
  const minutes = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60
  await sql`
    UPDATE attachments SET text_next_at = now() + make_interval(mins => ${minutes})
    WHERE message_id = ${row.message_id} AND ordinal = ${row.ordinal}
  `
}

export type Loop = { readonly stop: () => Promise<void> }

/** Calls `work` until it reports nothing done, then waits `idleMs` (or until stopped). */
export function startLoop(options: {
  readonly name: string
  readonly work: () => Promise<number>
  readonly idleMs: number
  /** a pause after a batch that did work, so a long backlog does not hammer the provider */
  readonly pauseMs?: number
  readonly log: (line: string) => void
}): Loop {
  const state = { stopped: false }
  let wake: (() => void) | undefined
  const run = (async () => {
    while (!state.stopped) {
      let worked = 0
      try {
        worked = await options.work()
      } catch (error) {
        options.log(`[${options.name}] batch failed (${errorCode(error)})`)
      }
      if (state.stopped) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, worked > 0 ? (options.pauseMs ?? 0) : options.idleMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  })()
  return {
    async stop() {
      state.stopped = true
      wake?.()
      await run
    },
  }
}
