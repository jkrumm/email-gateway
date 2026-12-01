import type { Database } from 'bun:sqlite'
import type { JobQueue } from '../db/jobs'
import type { SendLogRepo } from '../db/send-log'
import type { SendJobPayload } from '../jobs/send'
import { sendProvider } from '../providers/send-registry'

export const DEFAULT_FROM = 'Free-Planning-Poker.com <no-reply@free-planning-poker.com>'

// The one send_log-insert + send-job-enqueue sequence every template send
// shares (the send routes through src/services/route-send.ts,
// src/services/agent-api.ts's agent sends, src/api/plugin.ts's test-send
// route). Both writes run inside one db.transaction(): they are two
// independent, non-transactional writes otherwise, so a crash between them
// would leave a send_log row with no job behind it while the caller already got
// back the jobId.
export interface EnqueueTemplateSendInput {
  templateId: string
  to: string
  subject: string
  templateProps: unknown
  requestedBy: string
  replyTo?: string
  from?: string
  // The mail carries a secret (an auth code): the job's errors are reduced to
  // a name and its payload is wiped when it ends.
  sensitiveSubject?: boolean
  // ISO time after which the job drops itself instead of sending.
  expiresAt?: string
}

export function enqueueTemplateSend(
  { db, jobs, sendLog }: { db: Database; jobs: JobQueue; sendLog: SendLogRepo },
  input: EnqueueTemplateSendInput,
): { sendLogId: string; jobId: string } {
  return db.transaction(() => {
    const sendLogId = crypto.randomUUID()
    sendLog.insertSendLog({
      id: sendLogId,
      templateId: input.templateId,
      recipients: [input.to],
      provider: sendProvider().id,
      requestedBy: input.requestedBy,
    })
    const jobId = jobs.enqueue({
      kind: 'send',
      payload: {
        id: sendLogId,
        from: input.from ?? DEFAULT_FROM,
        to: input.to,
        subject: input.subject,
        templateName: input.templateId,
        templateProps: input.templateProps,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(input.sensitiveSubject ? { sensitiveSubject: true, wipePayloadOnFinish: true } : {}),
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      } satisfies SendJobPayload,
      subjectKey: sendLogId,
    })
    return { sendLogId, jobId }
  })()
}
