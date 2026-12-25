import type { Database } from 'bun:sqlite'
import type { JobQueue } from '../db/jobs'
import type { IdempotencyRepo } from '../db/idempotency'
import { idempotencyRepo, mailDb, sendLogRepo } from '../db/mail-index'
import type { SendLogRepo } from '../db/send-log'
import { jobQueue } from '../jobs/queue'
import type { gateSubmission } from '../spam/gate'
import { log } from '../telemetry/log'
import { enqueueTemplateSend, type EnqueueTemplateSendInput } from './template-send'

// What the send routes do instead of calling the provider: queue one `send`
// job per mail, once per Idempotency-Key. No network call happens here.

export type SendRoute =
  | '/fpp'
  | '/fpp-daily-analytics'
  | '/shutterflow'
  | '/sy-serendipity'
  | '/jkrumm-contact'

export type RouteMail = Omit<EnqueueTemplateSendInput, 'requestedBy'> & {
  // Asked inside the enqueue transaction, so a limit counted here cannot be
  // passed by a concurrent request. False drops this mail alone; it must not
  // throw, or no mail of the request is queued.
  admit?: () => boolean
}

interface RouteRequest {
  route: SendRoute
  // Null: the request carried no key (or the route ignores it).
  key: string | null
}

const IDEMPOTENCY_KEY = /^[\x20-\x7e]{1,255}$/

export const INVALID_IDEMPOTENCY_KEY = { message: 'Invalid Idempotency-Key' }

export function readIdempotencyKey(
  header: string | undefined,
): { ok: true; key: string | null } | { ok: false } {
  if (header === undefined) return { ok: true, key: null }
  return IDEMPOTENCY_KEY.test(header) ? { ok: true, key: header } : { ok: false }
}

export function createRouteOutbox({
  db,
  jobs,
  sendLog,
  idempotency,
}: {
  db: Database
  jobs: JobQueue
  sendLog: SendLogRepo
  idempotency: IdempotencyRepo
}) {
  function isRepeat({ route, key }: RouteRequest): boolean {
    return key !== null && idempotency.find(route, key) !== null
  }

  // The key row, the send_log rows and the jobs of one request commit together
  // or not at all. Of two concurrent requests with one key, the loser of the
  // (route, key) claim enqueues nothing.
  function enqueue({ route, key, mails }: RouteRequest & { mails: RouteMail[] }): void {
    db.transaction(() => {
      if (key !== null && !idempotency.claim(route, key)) return
      const admitted = mails.filter((mail) => mail.admit?.() ?? true)
      const sendIds = admitted.map(
        (mail) =>
          enqueueTemplateSend({ db, jobs, sendLog }, { ...mail, requestedBy: 'route' }).sendLogId,
      )
      if (key !== null) idempotency.recordSendIds(route, key, sendIds)
    }).immediate()
  }

  // A suppressed submission keeps its key too, so a repeat neither runs the
  // classifier again nor gets delivered the second time. Fail open: the caller
  // must get the same answer as for a delivered one.
  function rememberSuppressed({ route, key }: RouteRequest): void {
    if (key === null) return
    try {
      idempotency.claim(route, key)
    } catch (error) {
      log.error('Failed to record the idempotency key of a suppressed submission', {
        error,
        route,
      })
    }
  }

  // The recipients of the `send` jobs of one template queued since `since`,
  // whatever became of them.
  function queuedRecipients({ templateId, since }: { templateId: string; since: Date }): string[] {
    return db
      .query<{ recipient: string }, [string, string]>(
        `SELECT json_extract(payload_json, '$.to') AS recipient FROM jobs
         WHERE kind = 'send' AND created_at >= ?
           AND CASE WHEN json_valid(payload_json)
                 THEN json_extract(payload_json, '$.templateName') END = ?`,
      )
      .all(since.toISOString(), templateId)
      .map((row) => row.recipient)
  }

  return { isRepeat, enqueue, rememberSuppressed, queuedRecipients }
}

export type RouteOutbox = ReturnType<typeof createRouteOutbox>

export const routeOutbox: RouteOutbox = createRouteOutbox({
  db: mailDb,
  jobs: jobQueue,
  sendLog: sendLogRepo,
  idempotency: idempotencyRepo,
})

// A contact-form route's whole send: the repeat check runs before the spam
// gate, and the gate's delivery is the enqueue.
export async function enqueueThroughGate({
  outbox,
  gate,
  route,
  key,
  source,
  submission,
  mails,
}: RouteRequest & {
  outbox: RouteOutbox
  gate: typeof gateSubmission
  source: Parameters<typeof gateSubmission>[0]['source']
  submission: Parameters<typeof gateSubmission>[0]['submission']
  mails: (subjectPrefix: string) => RouteMail[]
}): Promise<void> {
  if (outbox.isRepeat({ route, key })) return

  const { delivered } = await gate({
    source,
    submission,
    deliver: async ({ subjectPrefix }) => {
      outbox.enqueue({ route, key, mails: mails(subjectPrefix) })
    },
  })
  if (!delivered) outbox.rememberSuppressed({ route, key })
}
