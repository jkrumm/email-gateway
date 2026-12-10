import type { MailSubmissionsRepo } from '../db/mail-submissions'
import { mailSubmissionsRepo as defaultMailSubmissions } from '../db/mail-index'
import { getJevConfig } from '../llm/jev'
import { UNCLASSIFIED_SOURCES } from '../spam/classify'
import { judgeSubmissionWithJev as defaultJudgeSubmission } from '../spam/jev-judge'
import type { JobHandler } from './runner'
import { log } from '../telemetry/log'

export interface JevSubmissionJobPayload {
  id: string
}

// The `jev_submission` job: replaces src/jev/worker.ts's submission drain
// loop. Only success writes a result — a thrown error (a Jev 429 included)
// is the job runner's retry signal (src/jobs/runner.ts now classifies it via
// isRateLimitError and parks it without spending an attempt).
export function createJevSubmissionHandler({
  submissions = defaultMailSubmissions,
  judgeSubmission = defaultJudgeSubmission,
  config = () => getJevConfig(),
}: {
  submissions?: Pick<MailSubmissionsRepo, 'getSubmission' | 'saveJevResult'>
  judgeSubmission?: typeof defaultJudgeSubmission
  config?: () => ReturnType<typeof getJevConfig>
} = {}): JobHandler {
  return async (payload) => {
    const { id } = payload as JevSubmissionJobPayload

    const submission = submissions.getSubmission(id)
    if (!submission) {
      log.info(`[jev_submission] submission ${id} not found — skipping`)
      return
    }

    // A job queued before the source was taken off the models.
    if (UNCLASSIFIED_SOURCES.has(submission.source)) return

    const jevConfig = config()
    if (!jevConfig) {
      // Defensive: enqueue-time already gates on Jev being configured, so
      // this only fires if config vanished between enqueue and claim.
      log.info('[jev_submission] Jev not configured — skipping')
      return
    }

    // Non-null assertion targets the resolved value, not the Promise itself
    // (postfix `!` binds tighter than `await`) — safe here because the
    // `!jevConfig` guard above already rules out judgeSubmission()'s only
    // null-returning case.
    const result = (await judgeSubmission({
      source: submission.source,
      submission: submission.submission,
      config: jevConfig,
    }))!

    submissions.saveJevResult(id, {
      verdict: result.verdict,
      confidence: result.confidence,
      probabilities: result.probabilities,
      latencyMs: result.latencyMs,
      model: result.model,
    })
  }
}
