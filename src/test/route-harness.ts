// The send routes' queue over an in-memory store, with a fake provider behind
// the real send job: a route test sees what a request queued, then drains it.
import { createIdempotencyRepo } from '../db/idempotency'
import { createJobQueue } from '../db/jobs'
import { openMailDatabase } from '../db/mail-client'
import { createSendBodiesRepo } from '../db/send-bodies'
import { createSendLogRepo } from '../db/send-log'
import { createJobRunner } from '../jobs/runner'
import { createSendHandler, type SendJobPayload } from '../jobs/send'
import type { SendProvider } from '../providers/send-port'
import { createRouteOutbox } from '../services/route-send'
import type { gateSubmission } from '../spam/gate'
import { createFakeSendProvider, type FakeSendProvider } from './fake-send-provider'

export interface JobRow {
  kind: string
  status: string
  payload_json: string
  last_error: string | null
}

export function createRouteHarness({ provider }: { provider?: SendProvider | undefined } = {}) {
  const db = openMailDatabase(':memory:')
  const jobs = createJobQueue({ db, claimedBy: 'test:1' })
  const sendLog = createSendLogRepo(db)
  const idempotency = createIdempotencyRepo(db)
  const outbox = createRouteOutbox({ db, jobs, sendLog, idempotency })
  const fake: FakeSendProvider = createFakeSendProvider()
  const runner = createJobRunner({ db, claimedBy: 'test:1', queue: jobs })
  runner.register(
    'send',
    createSendHandler({
      providerByName: () => provider ?? fake,
      sendLog,
      sendBodies: createSendBodiesRepo(db),
    }),
  )

  const jobRows = () =>
    db
      .query<JobRow, []>('SELECT kind, status, payload_json, last_error FROM jobs ORDER BY rowid')
      .all()
  const payloads = () => jobRows().map((row) => JSON.parse(row.payload_json) as SendJobPayload)
  const sendRows = () => sendLog.listSendLog({ limit: 100 }).data

  return { db, jobs, sendLog, idempotency, outbox, fake, runner, jobRows, payloads, sendRows }
}

// A gate that decides at once: delivers, or holds the submission as spam.
export function createFakeGate({ deliver = true }: { deliver?: boolean } = {}) {
  const calls: Parameters<typeof gateSubmission>[0][] = []
  const gate = (async (input) => {
    calls.push(input)
    if (deliver) await input.deliver({ subjectPrefix: '' })
    return { delivered: deliver }
  }) as typeof gateSubmission
  return { gate, calls }
}
