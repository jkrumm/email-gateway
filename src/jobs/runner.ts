import type { Database } from 'bun:sqlite'
import {
  createJobQueue,
  JOB_STALE_CLAIM_MS,
  type JobClaim,
  type JobFailOutcome,
  type JobQueue,
} from '../db/jobs'
import { SpanStatusCode } from 'basalt-server/telemetry'
import { log as logger } from '../telemetry/log'
import { traceIdFromJobId, withRootSpan } from '../telemetry/otel'
import { errorName } from '../telemetry/otel-format'
import { errorMessage } from '../utils/error'
import { isRateLimitError } from './rate-limit'

// A handler may be re-run in full for a job it already completed if the
// completion write itself fails (DB busy during the RollHook deploy
// overlap) or if its claim is stolen mid-run — both are no-ops that leave
// the job claimed-but-pending rather than surfacing an error. Every handler
// must therefore be safe to run more than once for the same payload.
export type JobHandler = (payload: unknown) => Promise<void>

export interface JobHandlerOptions {
  // Called once with the payload when a job has spent its last attempt and is
  // recorded `failed`, so a kind can write that into its own domain state. A
  // throw is logged and dropped: the job stays failed, nothing re-runs it.
  onTerminalFailure?: (payload: unknown) => void
}

export interface JobRunner {
  register(kind: string, handler: JobHandler, options?: JobHandlerOptions): void
  // Releases this host's dead-process claims. Call once at boot, before the
  // runner starts claiming.
  reapOwnStaleClaims(): number
  // Claims and runs one due job among the registered kinds. Returns whether
  // a job ran. No timeout on the handler call itself — a slow handler is not
  // a stuck one (rules/agent-limits.md); handlers that call an LLM use
  // src/jobs/idle-watchdog.ts for their own liveness check. The claim is
  // renewed periodically while the handler runs, so a call outliving
  // JOB_STALE_CLAIM_MS keeps its claim instead of being taken over mid-run.
  runOnce(now?: Date): Promise<boolean>
  // Runs registered jobs until none are due. Returns how many ran. Re-reads
  // the clock for every iteration (unless `now` is fixed by the caller, as
  // tests do) so a job failing late in a long drain still gets its backoff
  // computed against the current time, not a stale start time. `stopping` is
  // asked before every claim; once true, no further job is claimed.
  drain(now?: Date, stopping?: () => boolean): Promise<number>
}

// Comfortably inside JOB_STALE_CLAIM_MS so a renewal always lands well before
// the claim would otherwise go stale.
const DEFAULT_RENEW_INTERVAL_MS = Math.floor(JOB_STALE_CLAIM_MS / 3)

// The claim renewal's timer, injectable so a test can fire a renewal on demand
// instead of waiting on real elapsed time (same seam as idle-watchdog.ts).
// Production uses the runtime's interval, unref'd so it never holds the process.
export type RenewTimerHandle = { unref?: () => unknown }

export interface RenewTimers {
  set: (fire: () => void, ms: number) => RenewTimerHandle
  clear: (handle: RenewTimerHandle) => void
}

const runtimeRenewTimers: RenewTimers = {
  set: (fire, ms) => {
    const timer = setInterval(fire, ms)
    if (typeof timer.unref === 'function') timer.unref()
    return timer
  },
  clear: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

// Keeps a claim alive for as long as its handler runs, by periodically
// re-writing claimed_at. Every write here (and every other DB write this
// module makes) is guarded: a throw would otherwise escape as an unhandled
// timer error and crash the whole process, exactly during the deploy-overlap
// DB contention this module exists to survive. A missed renewal just risks a
// stale takeover, never a crash.
function startClaimRenewal({
  queue,
  claim,
  intervalMs,
  timers,
}: {
  queue: JobQueue
  claim: JobClaim
  intervalMs: number
  timers: RenewTimers
}): { currentToken: () => string; stop: () => void } {
  let claimToken = claim.claimToken
  const timer = timers.set(() => {
    try {
      const renewed = queue.renewClaim({ id: claim.id, claimToken })
      if (renewed) {
        claimToken = renewed
      } else {
        // Claim already lost (stale takeover) — nothing left to renew.
        timers.clear(timer)
      }
    } catch (error) {
      logger.error(`[jobs] failed to renew claim for ${claim.kind} job ${claim.id}`, { error })
    }
  }, intervalMs)

  return { currentToken: () => claimToken, stop: () => timers.clear(timer) }
}

// Records the handler's outcome. A DB error here must not abort the rest of
// drain()'s loop (mirrors src/jev/worker.ts's drainQueue keeping outcome
// writes outside the judged work's own try/catch) — log and move on. A
// `false` return from the queue means the claim was already lost (most
// likely a renewal that stopped succeeding for the whole stale window): some
// other process may be running or may re-run this job, a silent
// double-execution risk worth surfacing even though there's nothing left for
// this call to do about it.
function recordOutcome({
  write,
  claim,
  verb,
}: {
  write: () => boolean
  claim: JobClaim
  verb: 'done' | 'failed'
}): void {
  try {
    if (!write()) {
      logger.error(
        `[jobs] ${claim.kind} job ${claim.id} ${verb}, but its claim was already lost — may run again elsewhere`,
      )
    }
  } catch (error) {
    logger.error(`[jobs] failed to record ${claim.kind} job ${claim.id} as ${verb}`, { error })
  }
}

// How a failed run ended, as the job span's `outcome`: parked on the rate-limit
// ladder, scheduled for another attempt, or out of attempts (or its failure
// could not be recorded).
type FailedJobOutcome = 'rate_limited' | 'retry' | 'error'

// Records a failed handler's outcome. Rate-limited failures are common and
// expected under a sustained upstream 429 — logging the full error object
// (with stack) for every one of them, every ~1-40 minutes per parked job,
// is pure noise at volume (2026-09-28: ~48 log lines per attempt, ~40k
// lines/hour during the incident this fixes) and buries the one number an
// operator actually needs. A genuine, non-rate-limit failure keeps the full
// object — that one really is worth the detail.
function recordFailOutcome({
  queue,
  claim,
  renewal,
  error,
  log,
  onTerminalFailure,
}: {
  queue: JobQueue
  claim: JobClaim
  renewal: { currentToken: () => string }
  error: unknown
  log: (message: string, meta?: unknown) => void
  onTerminalFailure?: ((payload: unknown) => void) | undefined
}): FailedJobOutcome {
  const rateLimited = isRateLimitError(error)
  const failNow = new Date()
  let outcome: JobFailOutcome
  try {
    outcome = queue.fail({
      id: claim.id,
      claimToken: renewal.currentToken(),
      error: errorMessage(error),
      now: failNow,
      rateLimited,
    })
  } catch (writeError) {
    // Same reasoning as recordOutcome: a DB error here must not abort the
    // rest of drain()'s loop — log and move on.
    log(`[jobs] failed to record ${claim.kind} job ${claim.id} as failed`, {
      error: writeError,
    })
    return 'error'
  }

  if (!outcome.ok) {
    log(
      `[jobs] ${claim.kind} job ${claim.id} failed, but its claim was already lost — may run again elsewhere`,
    )
    return 'error'
  }

  if (outcome.rateLimited) {
    if (error instanceof Error && error.name === 'SendingPausedException') {
      logger.warn(
        `[jobs] SES sending is paused (${error.name}) — ${claim.kind} job ${claim.id} parked`,
      )
    }
    const retrySeconds = outcome.nextAttemptAt
      ? Math.max(
          0,
          Math.round((new Date(outcome.nextAttemptAt).getTime() - failNow.getTime()) / 1000),
        )
      : 0
    log(
      `[jobs] ${claim.kind} ${claim.id} rate-limited, retry in ${retrySeconds}s (rate_limits=${outcome.rateLimits})`,
    )
    logger.event('job.rate_limited', {
      kind: claim.kind,
      rate_limits: outcome.rateLimits,
    })
    return 'rate_limited'
  }

  log(`[jobs] ${claim.kind} job ${claim.id} failed`, { error })
  // No next attempt means the job is out of attempts and now terminally failed.
  const failure = outcome.nextAttemptAt ? 'retry' : 'error'
  logger.event('job.failed', {
    kind: claim.kind,
    outcome: failure,
    attempt: claim.attempts + 1,
  })
  if (failure === 'error') {
    try {
      onTerminalFailure?.(claim.payload)
    } catch (hookError) {
      log(`[jobs] terminal-failure hook for ${claim.kind} job ${claim.id} failed`, {
        error: hookError,
      })
    }
  }
  return failure
}

export function createJobRunner({
  db,
  claimedBy,
  queue = createJobQueue({ db, claimedBy }),
  renewIntervalMs = DEFAULT_RENEW_INTERVAL_MS,
  renewTimers = runtimeRenewTimers,
  log = logger.error,
}: {
  db: Database
  claimedBy: string
  queue?: JobQueue
  renewIntervalMs?: number
  renewTimers?: RenewTimers
  // Injectable so a test can assert on the exact log line without spyOn
  // (repo convention) — defaults to the telemetry logger's error in production.
  log?: (message: string, meta?: unknown) => void
}): JobRunner {
  if (renewIntervalMs >= JOB_STALE_CLAIM_MS) {
    throw new Error(
      `renewIntervalMs (${renewIntervalMs}ms) must be below JOB_STALE_CLAIM_MS (${JOB_STALE_CLAIM_MS}ms), or a claim would go stale before it is ever renewed`,
    )
  }

  const handlers = new Map<string, JobHandler>()
  const terminalHooks = new Map<string, (payload: unknown) => void>()

  function register(
    kind: string,
    handler: JobHandler,
    { onTerminalFailure }: JobHandlerOptions = {},
  ): void {
    if (handlers.has(kind)) {
      throw new Error(`a handler is already registered for job kind "${kind}"`)
    }
    handlers.set(kind, handler)
    if (onTerminalFailure) terminalHooks.set(kind, onTerminalFailure)
  }

  function claimForHandlers(kinds: string[], now: Date): JobClaim | null {
    try {
      return queue.claimNext({ kinds, now })
    } catch (error) {
      // Same reasoning as recordOutcome: a DB error here (SQLITE_BUSY during
      // the deploy overlap) must not abort drain()'s loop — report no job
      // ran this pass and let the next scheduled pass retry.
      logger.error(`[jobs] failed to claim a job`, { error })
      return null
    }
  }

  async function runOnce(now = new Date()): Promise<boolean> {
    const kinds = [...handlers.keys()]
    if (kinds.length === 0) return false

    const claim = claimForHandlers(kinds, now)
    if (!claim) return false

    const handler = handlers.get(claim.kind)!

    // Each run is its own root span: a job is not a continuation of whatever
    // enqueued it, and the trace id derives from the job id.
    return withRootSpan(
      {
        traceId: traceIdFromJobId(claim.id),
        name: `job.${claim.kind}`,
        attrs: { 'job.kind': claim.kind, 'job.attempt': claim.attempts + 1 },
      },
      async (span) => {
        const renewal = startClaimRenewal({
          queue,
          claim,
          intervalMs: renewIntervalMs,
          timers: renewTimers,
        })

        try {
          await handler(claim.payload)
        } catch (error) {
          renewal.stop()
          const outcome = recordFailOutcome({
            queue,
            claim,
            renewal,
            error,
            log,
            onTerminalFailure: terminalHooks.get(claim.kind),
          })
          // The type only, never the message or stack: they can echo the mail the handler was working on.
          span.setAttributes({ outcome, 'error.type': errorName(error) })
          span.setStatus({ code: SpanStatusCode.ERROR })
          return true
        }

        renewal.stop()
        recordOutcome({
          claim,
          verb: 'done',
          write: () =>
            queue.complete({
              id: claim.id,
              claimToken: renewal.currentToken(),
              now: new Date(),
            }),
        })
        span.setAttributes({ outcome: 'ok' })
        return true
      },
    )
  }

  async function drain(now?: Date, stopping: () => boolean = () => false): Promise<number> {
    let count = 0
    while (!stopping() && (await runOnce(now))) count++
    return count
  }

  return {
    register,
    reapOwnStaleClaims: () => queue.reapOwnStaleClaims(),
    runOnce,
    drain,
  }
}

// Drains a runner now and on every interval. The returned stop ends claiming at
// once and resolves when the job in flight has finished; it never rejects.
//
// The guard keeps a new tick from starting a second drain() while the previous
// one is still running a long handler (an LLM call, not bounded by a
// wall-clock ceiling per rules/agent-limits.md). Without it, concurrent
// jev_submission claims lose the queue's only implicit
// throttle on LLM call concurrency (the 2026-09-28 Jev 429 incident
// src/db/jobs.ts's own comment cites).
export function startDrainLoop(
  runner: Pick<JobRunner, 'drain'>,
  intervalMs: number,
): () => Promise<unknown> {
  let inFlight: Promise<unknown> | undefined
  let stopped = false
  const poll = (): void => {
    if (inFlight) return
    inFlight = runner
      .drain(undefined, () => stopped)
      .catch((error: unknown) => {
        logger.error('[jobs] drain failed', { error })
      })
      .finally(() => {
        inFlight = undefined
      })
  }
  poll()
  const timer = setInterval(poll, intervalMs)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
    return inFlight ?? Promise.resolve()
  }
}

type DrainLane = { runner: Pick<JobRunner, 'drain'>; intervalMs: number }

// The send lane and everything else. Stop ends claiming on both, then waits for
// the send lane only: a cut send blocks its claim for JOB_STALE_CLAIM_MS or
// goes out twice, while an LLM job can outlast any drain deadline.
export function startDrainLanes({
  send,
  background,
}: {
  send: DrainLane
  background: DrainLane
}): () => Promise<unknown> {
  const stopBackground = startDrainLoop(background.runner, background.intervalMs)
  const stopSend = startDrainLoop(send.runner, send.intervalMs)
  return () => {
    void stopBackground()
    return stopSend()
  }
}
