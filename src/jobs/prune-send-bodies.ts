import type { IdempotencyRepo } from '../db/idempotency'
import { reclaimFreePages } from '../db/reclaim'
import { pruneLegacyStore } from '../db/legacy-prune'
import type { MailSubmissionsRepo } from '../db/mail-submissions'
import type { SendBodiesRepo } from '../db/send-bodies'
import { SEND_BODY_RETENTION_MS } from '../db/send-bodies'
import type { SendLogRepo } from '../db/send-log'
import {
  idempotencyRepo as defaultIdempotency,
  mailDb,
  mailSubmissionsRepo as defaultSubmissions,
  sendBodiesRepo as defaultSendBodies,
  sendLogRepo as defaultSendLog,
} from '../db/mail-index'
import type { JobQueue } from '../db/jobs'
import { jobQueue as defaultJobs } from './queue'
import type { JobHandler } from './runner'
import { log } from '../telemetry/log'

// How long a submission (the form's text) and a send_log row (the recipient)
// are kept. Free Planning Poker's /privacy states this period.
export const RECORD_RETENTION_MS = 180 * 24 * 60 * 60_000

// The `prune_send_bodies` job kind, the store's whole retention. It deletes the
// rendered mail kept for review once it is older than SEND_BODY_RETENTION_MS
// (30 days), and with it (same cutoff) the send_events timeline, the
// Idempotency-Keys and the payloads of finished send jobs (the mail's props).
// Submissions and send_log rows go after RECORD_RETENTION_MS (180 days), in the
// old store too. Enqueued daily by src/jobs/register.ts; deleting twice is
// harmless, so the at-least-once retry needs no guard.
export function createPruneSendBodiesHandler({
  sendBodies = defaultSendBodies,
  sendLog = defaultSendLog,
  idempotency = defaultIdempotency,
  submissions = defaultSubmissions,
  pruneLegacy = pruneLegacyStore,
  jobs = defaultJobs,
  reclaim = () => reclaimFreePages(mailDb),
  now = () => new Date(),
}: {
  sendBodies?: Pick<SendBodiesRepo, 'pruneOlderThan'>
  sendLog?: Pick<SendLogRepo, 'pruneEventsOlderThan' | 'pruneOlderThan'>
  idempotency?: Pick<IdempotencyRepo, 'pruneOlderThan'>
  submissions?: Pick<MailSubmissionsRepo, 'pruneOlderThan'>
  pruneLegacy?: (iso: string) => number
  jobs?: Pick<JobQueue, 'wipeFinishedPayloads'>
  reclaim?: () => void
  now?: () => Date
} = {}): JobHandler {
  return async () => {
    const cutoff = new Date(now().getTime() - SEND_BODY_RETENTION_MS).toISOString()
    const pruned = sendBodies.pruneOlderThan(cutoff)
    if (pruned > 0) log.info(`[jobs] pruned ${pruned} stored send bodies`)
    const prunedEvents = sendLog.pruneEventsOlderThan(cutoff)
    if (prunedEvents > 0) {
      log.info(`[jobs] pruned ${prunedEvents} send events`)
    }
    const prunedKeys = idempotency.pruneOlderThan(cutoff)
    if (prunedKeys > 0) log.info(`[jobs] pruned ${prunedKeys} idempotency keys`)
    const wiped = jobs.wipeFinishedPayloads({ kind: 'send', finishedBefore: cutoff })
    if (wiped > 0) log.info(`[jobs] wiped ${wiped} send job payloads`)

    const recordCutoff = new Date(now().getTime() - RECORD_RETENTION_MS).toISOString()
    const prunedSubmissions = submissions.pruneOlderThan(recordCutoff)
    if (prunedSubmissions > 0) log.info(`[jobs] pruned ${prunedSubmissions} submissions`)
    const prunedSends = sendLog.pruneOlderThan(recordCutoff)
    if (prunedSends > 0) log.info(`[jobs] pruned ${prunedSends} send log rows`)
    const prunedLegacy = pruneLegacy(recordCutoff)
    if (prunedLegacy > 0) log.info(`[jobs] pruned ${prunedLegacy} rows of the old store`)
    // Last: the WAL still holds what the deletes above removed.
    reclaim()
  }
}

// One shared enqueue so the timer and any future caller agree on the
// subjectKey, like src/jobs/queue.ts's enqueueSyncTick.
export function enqueuePruneSendBodies(queue: JobQueue): void {
  queue.enqueue({
    kind: 'prune_send_bodies',
    payload: {},
    subjectKey: 'prune',
  })
}
