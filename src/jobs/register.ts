import { hostname } from 'node:os'
import { defaultClaimedBy } from '../db/jobs'
import { mailDb } from '../db/mail-index'
import { jobQueue as queue } from './queue'
import { createJobRunner, startDrainLanes } from './runner'
import { createJevSubmissionHandler } from './jev'
import { registerSendJob } from './send'
import { createPruneSendBodiesHandler, enqueuePruneSendBodies } from './prune-send-bodies'
import { createSesAccountHandler, enqueueSesAccount } from './ses-account'
import { discardRetiredJobs } from './discard-retired'
import { log } from '../telemetry/log'

// Boot composition for every async source (docs/architecture.md §Jobs). A leased job is the "two containers, one
// SQLite" lock — no in-memory flags. The VPS process runs the send door's jobs only: `send`, `jev_submission`
// and the two housekeeping kinds. The mail sync and its enrichment run in the mail core on the mini.
const FIRST_RUN_DELAY_MS = 5_000
const POLL_INTERVAL_MS = 10_000
// Someone is waiting for a sign-in code.
const SEND_POLL_INTERVAL_MS = 1_000
// Housekeeping that needs no tighter cadence: the SES account snapshot every
// hour, the 30-day send-body retention once a day.
const SES_ACCOUNT_INTERVAL_MS = 60 * 60_000
const PRUNE_SEND_BODIES_INTERVAL_MS = 24 * 60 * 60_000

export function startJobSystem(): () => Promise<unknown> {
  if (process.env.NODE_ENV === 'test') return () => Promise.resolve()

  const claimedBy = defaultClaimedBy(hostname(), process.pid)
  const runner = createJobRunner({ db: mailDb, claimedBy, queue })

  // Once, before anything else claims (src/db/jobs.ts's reapOwnStaleClaims
  // doc comment — it has no claim-age check, so it must never run twice).
  runner.reapOwnStaleClaims()
  discardRetiredJobs(mailDb)

  runner.register('jev_submission', createJevSubmissionHandler())
  runner.register('prune_send_bodies', createPruneSendBodiesHandler())
  runner.register('ses_account', createSesAccountHandler())

  // Sends drain on their own lane: a drain runs one job at a time, oldest
  // first, so a mail behind a backlog of LLM jobs would wait for all of them.
  const sendRunner = createJobRunner({ db: mailDb, claimedBy, queue })
  registerSendJob(sendRunner)

  const stopLanes = startDrainLanes({
    send: { runner: sendRunner, intervalMs: SEND_POLL_INTERVAL_MS },
    background: { runner, intervalMs: POLL_INTERVAL_MS },
  })

  const firstRun = setTimeout(() => {
    // Guarded like the runner's own DB writes: an unguarded SQLITE_BUSY
    // (deploy overlap) would escape the timer and crash the process.
    const housekeeping: [string, () => void, number][] = [
      ['ses_account', () => enqueueSesAccount(queue), SES_ACCOUNT_INTERVAL_MS],
      ['prune_send_bodies', () => enqueuePruneSendBodies(queue), PRUNE_SEND_BODIES_INTERVAL_MS],
    ]
    for (const [kind, enqueue, intervalMs] of housekeeping) {
      const guarded = (): void => {
        try {
          enqueue()
        } catch (error) {
          log.error(`[jobs] failed to enqueue ${kind}`, { error })
        }
      }
      guarded()
      setInterval(guarded, intervalMs).unref()
    }
  }, FIRST_RUN_DELAY_MS)
  firstRun.unref()

  // No new job is claimed. The send in flight is awaited; a job on the other lane is cut at the exit (its lease
  // goes stale and another run takes it over).
  return () => {
    clearTimeout(firstRun)
    return stopLanes()
  }
}
