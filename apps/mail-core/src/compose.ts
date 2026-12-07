/** The composition root: the pool, the live provider reads, the sync loop and the classifier, and their release order. */
import type { Health } from 'basalt-server/lifecycle'
import type { AppDeps } from './app.ts'
import { createBlobStore } from './attachments/blobs.ts'
import { exportBatch, exportOne, type ExportDeps } from './attachments/export.ts'
import { createAttachmentFiles } from './attachments/files.ts'
import { createOcrmypdf } from './attachments/ocr.ts'
import { hcShareWriter } from './attachments/share.ts'
import { extractBatch, startLoop, type Loop } from './attachments/worker.ts'
import { createLlmClassifier } from './classify/model.ts'
import { startClassifier, type ClassifyLoop } from './classify/worker.ts'
import { createCalendar } from './calendar/google.ts'
import { failInterrupted } from './cleanup/batches.ts'
import { createBackground } from './cleanup/execute.ts'
import { createUnsubscribe, type Unsubscribe } from './cleanup/unsubscribe.ts'
import { createSql } from './db/client.ts'
import type { Env } from './env.ts'
import { createGoogleAuth } from './google/auth.ts'
import { createLiveMail } from './read/live.ts'
import { createGmailApi } from './sync/gmail/api.ts'
import { createGmailTransport } from './sync/gmail/transport.ts'
import { connectImap, type ImapConnect } from './sync/imap.ts'
import { registerAccounts, startSync, type SyncLoop } from './sync/scheduler.ts'
import { imapEdits } from './write/imap-edits.ts'
import { imapWriter } from './write/imap-writer.ts'
import { createMailWriter, type ImapWriter } from './write/mail-writer.ts'
import { createProviderEdits, type ImapEdits } from './write/provider.ts'

export type Step = { readonly name: string; run(): Promise<unknown> }

export type Composed = {
  readonly deps: AppDeps
  readonly start: () => void
  readonly release: readonly Step[]
}

export type ComposeOptions = {
  readonly health: Health
  readonly report: (error: unknown) => void
  readonly log: (line: string) => void
  /** replaces the IMAP connection; for tests */
  readonly connect?: ImapConnect
  /** replaces fetch for every Google call; for tests */
  readonly fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** replaces the IMAP leg of the provider write path; for tests */
  readonly writer?: ImapWriter
  /** replaces the IMAP leg of drafts, labels and flags; for tests */
  readonly edits?: ImapEdits
  /** replaces the one-click unsubscribe request; for tests */
  readonly unsubscribe?: Unsubscribe
}

const CLASSIFY_IDLE_MS = 30_000
const ATTACHMENT_IDLE_MS = 60_000
const ATTACHMENT_PAUSE_MS = 1_000
const TEXT_BATCH = 4
const EXPORT_BATCH = 10

export async function compose(env: Env, options: ComposeOptions): Promise<Composed> {
  const sql = createSql(env.databaseUrl)
  const connect = options.connect ?? connectImap
  const background = createBackground()
  // A failure in here returns no release steps for the lifecycle to run, so the pool is closed here.
  try {
    await registerAccounts(sql, env.accounts)
    await failInterrupted(sql)
  } catch (error) {
    await sql.end({ timeout: 5 })
    throw error
  }
  const google = env.google && {
    auth: createGoogleAuth({
      sql,
      config: env.google,
      accountId: `gmail:${env.google.account}`,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    }),
  }
  const gmailApi =
    google &&
    createGmailApi({
      accessToken: (fresh) => google.auth.accessToken(fresh),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    })
  const gmail =
    google && gmailApi ? createGmailTransport({ sql, auth: google.auth, api: gmailApi }) : undefined
  const writer = createMailWriter({
    imap: options.writer ?? imapWriter,
    gmail: google && gmailApi ? { accountId: google.auth.accountId, api: gmailApi } : undefined,
  })
  const provider = createProviderEdits({
    imap: options.edits ?? imapEdits,
    gmail: google && gmailApi ? { accountId: google.auth.accountId, api: gmailApi } : undefined,
  })
  let sync: SyncLoop | undefined
  let classify: ClassifyLoop | undefined
  const loops: Loop[] = []
  const live = createLiveMail(
    env.accounts,
    connect,
    google && gmailApi ? { accountId: google.auth.accountId, api: gmailApi } : undefined,
  )
  const files = createAttachmentFiles({ sql, live, blobs: createBlobStore(env.attachmentCacheDir) })
  const ocr = env.ocrBin
    ? createOcrmypdf({ bin: env.ocrBin, languages: env.ocrLanguages })
    : undefined
  const exporter: ExportDeps | undefined = env.documentsDir
    ? {
        sql,
        files,
        writer: hcShareWriter({ root: env.documentsDir, hc: env.hcBin }),
        horizonMonths: env.exportHorizonMonths,
        log: options.log,
      }
    : undefined
  return {
    deps: {
      health: options.health,
      tokens: env.tokens,
      report: options.report,
      mail: {
        sql,
        live,
        files,
        exportOne: exporter ? (target) => exportOne(exporter, target) : undefined,
      },
      google: google && {
        auth: google.auth,
        calendar: createCalendar({
          accessToken: (fresh) => google.auth.accessToken(fresh),
          ...(options.fetch ? { fetch: options.fetch } : {}),
        }),
      },
      writes: {
        writers: env.writeKeys,
        sql,
        drafts: { sql, accounts: env.accounts, provider },
      },
      triage: { sql, writers: env.writeKeys, now: () => new Date() },
      cleanup: {
        sql,
        background,
        execute: {
          sql,
          accounts: env.accounts,
          writer,
          unsubscribe: options.unsubscribe ?? createUnsubscribe(),
          log: options.log,
        },
      },
    },
    start: () => {
      sync = startSync({
        sql,
        accounts: env.accounts,
        connect,
        gmail,
        writer,
        intervalMs: env.syncIntervalMs,
        classifyWindowDays: env.classifyWindowDays,
        log: options.log,
        onHealth: (failing) =>
          options.health.setReason('sync', failing > 0 ? 'account_failing' : null),
      })
      if (!env.llm) {
        options.log(
          'model off: LLM_BASE_URL, LLM_API_KEY and LLM_MODEL are not all set; the rules still run',
        )
      } else {
        const effort = env.llm.wire === 'anthropic' ? `, effort ${env.llm.effort}` : ''
        options.log(`model on: ${env.llm.model} over the ${env.llm.wire} wire${effort}`)
      }
      classify = startClassifier({
        sql,
        classifier: env.llm ? createLlmClassifier(env.llm) : undefined,
        concurrency: env.llm?.concurrency,
        labels: {
          sql,
          accounts: env.accounts,
          provider,
          enabled: env.triageLabels,
          windowDays: env.triageLabelDays,
          pauses: new Map(),
        },
        idleMs: CLASSIFY_IDLE_MS,
        log: options.log,
      })
      loops.push(
        startLoop({
          name: 'attachment-text',
          work: () => extractBatch(sql, { files, ocr }, TEXT_BATCH),
          idleMs: ATTACHMENT_IDLE_MS,
          pauseMs: ATTACHMENT_PAUSE_MS,
          log: options.log,
        }),
      )
      if (exporter) {
        loops.push(
          startLoop({
            name: 'attachment-export',
            work: () => exportBatch(exporter, EXPORT_BATCH),
            idleMs: ATTACHMENT_IDLE_MS,
            pauseMs: ATTACHMENT_PAUSE_MS,
            log: options.log,
          }),
        )
      } else {
        options.log('document export off: DOCUMENTS_DIR is not set')
      }
      options.log(`sync started for ${env.accounts.length} accounts`)
    },
    release: [
      { name: 'sync', run: async () => sync?.stop() },
      { name: 'cleanup', run: () => background.drain() },
      { name: 'classify', run: async () => classify?.stop() },
      { name: 'attachments', run: async () => Promise.all(loops.map((loop) => loop.stop())) },
      { name: 'database', run: () => sql.end({ timeout: 5 }) },
    ],
  }
}
