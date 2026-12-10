import { classifySubmission, shouldSuppress } from './classify'
import { getJevConfig } from '../llm/jev'
import { mailSubmissionsRepo } from '../db/mail-index'
import { jobQueue } from '../jobs/queue'
import type { ClassificationResult } from './classify'
import type {
  InsertSubmissionInput,
  MailSubmissionsRepo,
  SubmissionSource,
} from '../db/mail-submissions'
import { log } from '../telemetry/log'

// Callers of the gated routes abort: /fpp after 7s (fpp-api and FPP v1),
// /sy-serendipity after 10s. Waiting for the full classifySubmission call
// (bounded only by its 30-min hang guard) would time them out. This deadline
// makes the delivery decision fail open instead; the classification keeps
// running in the background and updates the row recorded at delivery.
// Delivery runs after it inside the same request, so it must stay well below
// the shortest caller timeout: a caller that aborts reports a failure for a
// delivered mail, and the user's retry sends it twice.
export const CLASSIFY_DECISION_DEADLINE_MS = 5_000

// Sources whose form text goes to no model, neither the classifier nor Jev.
// Free Planning Poker's /privacy names who reads its contact form, and no
// processing terms are recorded for the LLM endpoint. Every such submission is
// delivered, so its route must not mail an address the sender typed.
const UNCLASSIFIED_SOURCES: ReadonlySet<SubmissionSource> = new Set(['fpp'])

const UNCLASSIFIED: ClassificationResult = {
  verdict: 'legit',
  confidence: 0,
  reason: 'Not classified: this source goes to no model',
  model: null,
}

type Submissions = Pick<MailSubmissionsRepo, 'insertSubmission' | 'updateVerdict'>

// The new `submissions` table (src/db/mail-submissions.ts) has no
// jevPending/queue concept on the row itself — that state lives in `jobs`
// (kind `jev_submission`, subject_key = the row id) instead.
// Returns the new row's id, or null when the write failed.
type Persist = (input: Omit<InsertSubmissionInput, 'llmLatencyMs'>) => string | null

// Replaces the old kickJevWorker() nudge: enqueues a durable `jev_submission`
// job for the row insertSubmission() just created, instead of an in-memory
// drain-queue kick.
function defaultEnqueueJevSubmission(id: string): void {
  jobQueue.enqueue({
    kind: 'jev_submission',
    payload: { id },
    subjectKey: id,
  })
}

export async function gateSubmission({
  source,
  submission,
  deliver,
  classify = classifySubmission,
  submissions = mailSubmissionsRepo,
  jevEnabled = () => getJevConfig() !== null,
  enqueueJevSubmission = defaultEnqueueJevSubmission,
  deadlineMs = CLASSIFY_DECISION_DEADLINE_MS,
}: {
  source: SubmissionSource
  submission: Record<string, string | number | null>
  deliver: (opts: { subjectPrefix: string }) => Promise<void>
  classify?: typeof classifySubmission
  submissions?: Submissions
  jevEnabled?: () => boolean
  enqueueJevSubmission?: (id: string) => void
  deadlineMs?: number
}): Promise<{ delivered: boolean }> {
  const unclassified = UNCLASSIFIED_SOURCES.has(source)
  let llmLatencyMs: number | null = null

  // A DB write here must never turn an already-delivered (or intentionally
  // suppressed) submission into a 500 for the caller — that would make a
  // Netlify/Cloudflare retry and send a duplicate email. Log and move on.
  // Jev is shadow-only and never on this path: the row is queued as a
  // `jev_submission` job (src/jobs/jev.ts), which retries until it has a
  // verdict.
  //
  // The insert and the enqueue are deliberately NOT one transaction: an
  // earlier version wrapped both so an enqueue failure could never leave a
  // submission row with no job behind it — but that means a failure in the
  // non-authoritative, shadow-only Jev enqueue rolls back and discards the
  // AUTHORITATIVE, already-delivered submission record too, inverting the
  // fail-open invariant above (a missing Jev job is invisible and harmless;
  // a missing submission row is a real, silent loss). The submission commits
  // on its own; the enqueue is its own best-effort step, logged and moved on
  // if it fails.
  const persist: Persist = (input) => {
    let created: { id: string }
    try {
      created = submissions.insertSubmission({ ...input, llmLatencyMs })
    } catch (error) {
      log.error('Failed to record submission', {
        error,
        source: input.source,
        verdict: input.verdict,
        delivered: input.delivered,
      })
      return null
    }

    if (unclassified || !jevEnabled()) return created.id
    try {
      enqueueJevSubmission(created.id)
    } catch (error) {
      log.error('Failed to enqueue jev_submission', {
        error,
        id: created.id,
      })
    }
    return created.id
  }

  if (unclassified) {
    return handleClassified({ source, submission, deliver, persist, verdict: UNCLASSIFIED })
  }

  const startedAt = Date.now()
  const classification = classify({ source, submission }).then((verdict) => {
    llmLatencyMs = Date.now() - startedAt
    return verdict
  })

  let timer: ReturnType<typeof setTimeout>
  const deadline = new Promise<{ kind: 'deadline' }>((resolve) => {
    timer = setTimeout(() => resolve({ kind: 'deadline' }), deadlineMs)
  })

  const winner = await Promise.race([
    classification.then((verdict) => ({ kind: 'classified' as const, verdict }) as const),
    deadline,
  ])

  if (winner.kind === 'classified') {
    clearTimeout(timer!)
    return handleClassified({
      source,
      submission,
      deliver,
      persist,
      verdict: winner.verdict,
    })
  }

  // Deadline won: fail open. The classification is still running — never
  // abort it, just stop waiting on it.
  log.info(`${source} submission: classification deadline hit, delivering`)

  // The row is written as soon as delivery is settled, never after the
  // classification: the verdict is only held in memory, and a restart (every
  // deploy) before it lands must not lose the record of a delivered mail.
  const recordThenAwaitVerdict = ({
    delivered,
    reasonSuffix,
  }: {
    delivered: boolean
    reasonSuffix: string
  }): void => {
    // Until the verdict lands the row reads like any other fail-open one:
    // legit, confidence 0, no model.
    const id = persist({
      source,
      verdict: 'legit',
      confidence: 0,
      reason: `Decided after deadline: no classifier verdict recorded${reasonSuffix}`,
      model: null,
      delivered,
      submission,
    })

    void classification
      // oxlint-disable-next-line promise/always-return -- terminal then: the catch below records the failure, nothing reads the value
      .then((verdict) => {
        const late = {
          verdict: verdict.verdict,
          confidence: verdict.confidence,
          reason: `Decided after deadline: ${verdict.reason}${reasonSuffix}`,
          model: verdict.model,
        }
        // The first write failed: this is the second chance to record it.
        if (id === null) persist({ source, ...late, delivered, submission })
        else submissions.updateVerdict(id, { ...late, llmLatencyMs })
        log.info(
          `${source} submission: late verdict verdict=${verdict.verdict} confidence=${verdict.confidence}`,
        )
      })
      .catch((error) => {
        log.error('Failed to record the verdict after the deadline', {
          source,
          error,
        })
      })
  }

  try {
    await deliver({ subjectPrefix: '' })
  } catch (error) {
    recordThenAwaitVerdict({ delivered: false, reasonSuffix: ' · delivery failed' })
    throw error
  }

  recordThenAwaitVerdict({ delivered: true, reasonSuffix: '' })
  return { delivered: true }
}

async function handleClassified({
  source,
  submission,
  deliver,
  persist,
  verdict,
}: {
  source: SubmissionSource
  submission: Record<string, string | number | null>
  deliver: (opts: { subjectPrefix: string }) => Promise<void>
  persist: Persist
  verdict: ClassificationResult
}): Promise<{ delivered: boolean }> {
  if (shouldSuppress(verdict)) {
    persist({
      source,
      verdict: verdict.verdict,
      confidence: verdict.confidence,
      reason: verdict.reason,
      model: verdict.model,
      delivered: false,
      submission,
    })
    log.info(
      `${source} submission suppressed: verdict=${verdict.verdict} confidence=${verdict.confidence}`,
    )
    return { delivered: false }
  }

  const subjectPrefix = verdict.verdict !== 'legit' ? '[Possible spam] ' : ''

  try {
    await deliver({ subjectPrefix })
  } catch (error) {
    persist({
      source,
      verdict: verdict.verdict,
      confidence: verdict.confidence,
      reason: `${verdict.reason} · delivery failed`,
      model: verdict.model,
      delivered: false,
      submission,
    })
    throw error
  }

  persist({
    source,
    verdict: verdict.verdict,
    confidence: verdict.confidence,
    reason: verdict.reason,
    model: verdict.model,
    delivered: true,
    submission,
  })
  log.info(`${source} submission delivered: verdict=${verdict.verdict}`)
  return { delivered: true }
}
