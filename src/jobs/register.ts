import { hostname } from 'node:os'
import { defaultClaimedBy } from '../db/jobs'
import { mailDb } from '../db/mail-index'
import { enqueueSyncTick, jobQueue as queue } from './queue'
import { createJobRunner, startDrainLoop } from './runner'
import { createClassifyHandler } from './classify'
import { createJevMessageHandler, createJevSubmissionHandler } from './jev'
import { registerSendJob } from './send'
import { createPruneSendBodiesHandler, enqueuePruneSendBodies } from './prune-send-bodies'
import { createSesAccountHandler, enqueueSesAccount } from './ses-account'
import { discardResendJobs } from './discard-resend'
import {
  createAssignTopicHandler,
  createTopicBackfillHandler,
  createTopicSummaryHandler,
  enqueueAssignTopic,
  ensureTopicBackfill,
} from './topics'
import { createSyncTickHandler, mailboxesToIngest } from '../sync/composition'
import { configuredProviders } from '../providers/from-env'
import type { MailProvider, Unsubscribe } from '../providers/port'
import { log } from '../telemetry/log'
import { errorName } from '../telemetry/otel-format'
import { mailboxRole } from '../utils/mailboxes'

// Boot composition for every async source (docs/architecture.md §Jobs),
// replacing src/sync/index.ts's startSync, src/enrich/worker.ts's
// startEnrichmentWorker and src/jev/worker.ts's startJevWorker. A leased job
// is the "two containers, one SQLite" lock now — no in-memory flags.
const SYNC_INTERVAL_MS = 5 * 60_000
const FIRST_RUN_DELAY_MS = 5_000
const POLL_INTERVAL_MS = 10_000
// Someone is waiting for a sign-in code.
const SEND_POLL_INTERVAL_MS = 1_000
// Housekeeping that needs no tighter cadence: the SES account snapshot every
// hour, the 30-day send-body retention once a day.
const SES_ACCOUNT_INTERVAL_MS = 60 * 60_000
const PRUNE_SEND_BODIES_INTERVAL_MS = 24 * 60 * 60_000
// IDLE can fire several events in a burst (e.g. a multi-message deliver); the
// job system's own claim already prevents duplicate concurrent ticks, so this
// only needs to collapse a burst into roughly one enqueue.
const IDLE_DEBOUNCE_MS = 5_000
// Each watch() holds a dedicated IMAP connection (Bridge limits them), so an
// account watches at most this many mailboxes.
const MAX_WATCHED_MAILBOXES = 2

export function startJobSystem(): () => void {
  if (process.env.NODE_ENV === 'test') return () => {}

  const claimedBy = defaultClaimedBy(hostname(), process.pid)
  const runner = createJobRunner({ db: mailDb, claimedBy, queue })

  // Once, before anything else claims (src/db/jobs.ts's reapOwnStaleClaims
  // doc comment — it has no claim-age check, so it must never run twice).
  runner.reapOwnStaleClaims()
  discardResendJobs(mailDb)

  const enqueueClassify = (key: string): void => {
    queue.enqueue({ kind: 'classify', payload: { key }, subjectKey: key })
  }
  const enqueueJevMessage = (key: string): void => {
    queue.enqueue({ kind: 'jev_message', payload: { key }, subjectKey: key })
  }
  // No dedupe against an already-pending sync_tick: src/db/jobs.ts's
  // enqueue() has no kind-level uniqueness, but the handler is idempotent
  // (re-lists from the saved cursor), so an occasional duplicate pending row
  // just means one tick's work runs twice in a row — cheaper than adding a
  // pre-enqueue existence check for a case the job system already makes safe.
  const tick = (): void => enqueueSyncTick(queue)

  // The sync tick drains on its own lane too: the queue claims oldest first, so
  // a tick queued behind a classify backlog (a backfill enqueues thousands)
  // waited for all of it and no mail was listed meanwhile.
  const syncRunner = createJobRunner({ db: mailDb, claimedBy, queue })
  // New mail is not handed to `classify`: the mail core on the mini classifies and
  // files every account, so enrichment, topics and message-level Jev here had no
  // reader. Passing { enqueueClassify } turns all three back on.
  syncRunner.register('sync_tick', createSyncTickHandler())
  runner.register(
    'classify',
    createClassifyHandler({
      enqueueJevMessage,
      enqueueAssignTopic: (key) => enqueueAssignTopic(queue, { key }),
    }),
  )
  runner.register('assign_topic', createAssignTopicHandler())
  runner.register('topic_summary', createTopicSummaryHandler())
  runner.register('topic_backfill', createTopicBackfillHandler({ queue, enqueueClassify }))
  runner.register('jev_message', createJevMessageHandler())
  runner.register('jev_submission', createJevSubmissionHandler())
  runner.register('prune_send_bodies', createPruneSendBodiesHandler())
  runner.register('ses_account', createSesAccountHandler())

  // Sends drain on their own lane: a drain runs one job at a time, oldest
  // first, so a mail behind a backlog of LLM jobs would wait for all of them.
  const sendRunner = createJobRunner({ db: mailDb, claimedBy, queue })
  registerSendJob(sendRunner)

  // Guarded like the housekeeping below: a busy database at boot must not stop
  // the process, and the next boot tries again.
  try {
    ensureTopicBackfill(mailDb, queue)
  } catch (error) {
    log.error('[jobs] failed to enqueue topic_backfill', { error })
  }

  const stopLoops = [
    startDrainLoop(runner, POLL_INTERVAL_MS),
    startDrainLoop(syncRunner, POLL_INTERVAL_MS),
    startDrainLoop(sendRunner, SEND_POLL_INTERVAL_MS),
  ]

  const firstRun = setTimeout(() => {
    tick()
    const tickTimer = setInterval(tick, SYNC_INTERVAL_MS)
    tickTimer.unref()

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

  void wireImapIdle(tick)

  // A job that runs when the drain starts finishes or is cut at the exit (its lease goes stale and another run takes
  // it over); no new one is claimed.
  return () => {
    clearTimeout(firstRun)
    for (const stop of stopLoops) stop()
  }
}

// watch() kicks a (debounced) sync_tick per configured IMAP mailbox that
// reports idle capability. Returns the Unsubscribe for each mailbox watched
// (unused by wireImapIdle below — the process only ever stops by exiting),
// so a future caller that does need to stop watching has it without a
// signature change.
// One provider's own capabilities check + mailbox watches — factored out so
// wireImapIdle can run every provider's setup concurrently instead of one
// provider's slow/half-open connect delaying every account after it in the
// list (real-time IDLE coverage for those accounts would otherwise wait out
// imapflow's own connect timeout first).
async function wireProviderIdle(
  provider: MailProvider,
  enqueueTick: () => void,
): Promise<Unsubscribe[]> {
  if (!provider.watch) return []

  const capabilities = await provider.capabilities().catch((error) => {
    log.error('[imap] failed to read capabilities for watch()', {
      error,
    })
    return null
  })
  if (!capabilities?.idle) return []

  const unsubscribes: Unsubscribe[] = []
  // Each watch holds its own IMAP connection, so a discovered list (a dozen
  // Bridge folders per address) is not watched whole: INBOX is first in it and
  // Gmail's list is the one All Mail, so the first few cover where new mail
  // lands; the 5-minute tick reaches the rest. An explicit short list is
  // watched as given.
  let mailboxes: string[]
  try {
    mailboxes = (await mailboxesToIngest(provider)).slice(0, MAX_WATCHED_MAILBOXES)
  } catch (error) {
    log.error('[imap] failed to resolve mailboxes for watch()', { error: errorName(error) })
    return []
  }
  for (const mailbox of mailboxes) {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null
    const onChange = (): void => {
      if (debounceTimer) clearTimeout(debounceTimer)
      debounceTimer = setTimeout(enqueueTick, IDLE_DEBOUNCE_MS)
      debounceTimer.unref()
    }

    try {
      const unsubscribe = await provider.watch(mailbox, onChange)
      unsubscribes.push(unsubscribe)
      log.info(`[imap] watching ${mailboxRole(mailbox)} for changes (IDLE)`)
    } catch (error) {
      // Role and error name only: the raw folder path and the error text can
      // carry personal data, and this line is shipped as a telemetry record.
      log.error(`[imap] failed to start watch() on ${mailboxRole(mailbox)}`, {
        error: errorName(error),
      })
    }
  }
  return unsubscribes
}

async function wireImapIdle(enqueueTick: () => void): Promise<void> {
  const providers = configuredProviders()
  const results = await Promise.allSettled(
    providers.map((provider) => wireProviderIdle(provider, enqueueTick)),
  )
  // wireProviderIdle already catches/logs every failure it can attribute to
  // a specific provider's capabilities()/watch() call — this only catches
  // something unexpected escaping it outright (e.g. defaultMailboxesFor's
  // own env parsing throwing), which allSettled would otherwise swallow
  // with no signal at all.
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      log.error(`[imap] wireProviderIdle failed unexpectedly for ${providers[index]!.id}`, {
        error: result.reason,
      })
    }
  })
  // Every returned Unsubscribe is intentionally left uncollected here — the
  // process only ever stops by exiting, per wireProviderIdle's own doc
  // comment, so there is nothing that would ever call one.
}
