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
import { createSql } from './db/client.ts'
import type { Env } from './env.ts'
import { createLiveMail } from './read/live.ts'
import { connectImap, type ImapConnect } from './sync/imap.ts'
import { registerAccounts, startSync, type SyncLoop } from './sync/scheduler.ts'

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
}

const CLASSIFY_IDLE_MS = 30_000
const ATTACHMENT_IDLE_MS = 60_000
const ATTACHMENT_PAUSE_MS = 1_000
const TEXT_BATCH = 4
const EXPORT_BATCH = 10

export async function compose(env: Env, options: ComposeOptions): Promise<Composed> {
  const sql = createSql(env.databaseUrl)
  const connect = options.connect ?? connectImap
  await registerAccounts(sql, env.accounts)
  let sync: SyncLoop | undefined
  let classify: ClassifyLoop | undefined
  const loops: Loop[] = []
  const live = createLiveMail(env.accounts, connect)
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
    },
    start: () => {
      sync = startSync({
        sql,
        accounts: env.accounts,
        connect,
        intervalMs: env.syncIntervalMs,
        classifyWindowDays: env.classifyWindowDays,
        log: options.log,
        onHealth: (failing) =>
          options.health.setReason('sync', failing > 0 ? 'account_failing' : null),
      })
      if (env.llm) {
        classify = startClassifier({
          sql,
          classifier: createLlmClassifier(env.llm),
          idleMs: CLASSIFY_IDLE_MS,
          log: options.log,
        })
      } else {
        options.log('classification off: LLM_BASE_URL, LLM_API_KEY and LLM_MODEL are not all set')
      }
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
      { name: 'classify', run: async () => classify?.stop() },
      { name: 'attachments', run: async () => Promise.all(loops.map((loop) => loop.stop())) },
      { name: 'database', run: () => sql.end({ timeout: 5 }) },
    ],
  }
}
