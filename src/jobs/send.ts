import { renderTemplate, type SendProvider } from '../providers/send-port'
import { sendProviderByName } from '../providers/send-registry'
import {
  sendBodiesRepo as defaultSendBodies,
  sendLogRepo as defaultSendLog,
} from '../db/mail-index'
import type { SendBodiesRepo } from '../db/send-bodies'
import { SEND_CLAIM_STALE_MS, type SendLogRepo } from '../db/send-log'
import { findTemplateEntry, renderTemplateElement } from '../emails/registry'
import { storeSendBody } from '../utils/send-body'
import { emitSendResult } from '../utils/send-result'
import { isRateLimitError } from './rate-limit'
import type { JobHandler, JobRunner } from './runner'
import { log } from '../telemetry/log'
import { errorName } from '../telemetry/otel-format'

// The `send` job kind (docs/architecture.md §Jobs: "sends become jobs"): the
// send routes, template test-send and agent `POST /api/sends` insert the
// send_log row and enqueue this job with its id. The only caller of the
// provider.
export interface SendJobPayload {
  // The send_log row id, already inserted by the caller before enqueueing.
  id: string
  from: string
  to: string
  replyTo?: string
  subject: string
  // A React element can't survive payload_json — the registered template's
  // id and the props to render it with are stored instead (src/emails/
  // registry.ts), and re-rendered here.
  templateName: string
  templateProps: unknown
  // The mail carries a secret: a failure is re-thrown as its name only, so it
  // reaches neither jobs.last_error, a log line nor a span.
  sensitiveSubject?: boolean
  // ISO time after which the mail is worthless (an expired auth code).
  expiresAt?: string
  // Read by src/db/jobs.ts: overwrite this payload when the job ends.
  wipePayloadOnFinish?: boolean
}

// Keeps what the runner classifies on (the name, and that it was a rate limit),
// drops everything that could echo the mail.
function redactedSendError(error: unknown): Error {
  const name = errorName(error)
  const safe = new Error(
    isRateLimitError(error) ? 'send failed (rate limit)' : `send failed: ${name}`,
  )
  safe.name = name
  return safe
}

export function createSendHandler({
  providerByName = sendProviderByName,
  sendLog = defaultSendLog,
  sendBodies = defaultSendBodies,
  now = () => new Date(),
}: {
  providerByName?: (name: string) => SendProvider | null
  sendLog?: Pick<SendLogRepo, 'recordProviderResult' | 'getSendLog' | 'claimSend' | 'releaseSend'>
  sendBodies?: Pick<SendBodiesRepo, 'save'>
  now?: () => Date
} = {}): JobHandler {
  async function run(input: SendJobPayload): Promise<void> {
    // Idempotency guard: provider.send runs before recordProviderResult's
    // UPDATE. If that UPDATE throws (e.g. SQLITE_BUSY during the
    // two-container deploy overlap), the runner's at-least-once retry would
    // otherwise call send() again and duplicate the customer email. A row
    // already recorded as sent means this job is already done in every way
    // that matters — skip straight to success. Any recorded provider message
    // id counts, not only status "sent": the SES event webhook may have
    // advanced the row to "delivered", and a provider without an idempotency
    // key (SES) would send the mail a second time.
    const existing = sendLog.getSendLog(input.id)
    if (existing?.providerMessageId) return

    // The provider was chosen at enqueue time (enqueueTemplateSend) and
    // stored on the row, so a row written under another provider name is
    // never rerouted to this one.
    if (!existing) {
      throw new Error(`send job ${input.id}: no send_log row`)
    }

    // The retry ladder reaches 24 h; a code mail after its expiry is noise.
    // Returning marks the job done.
    if (input.expiresAt && now() >= new Date(input.expiresAt)) {
      sendLog.recordProviderResult(input.id, { status: 'failed', lastEvent: 'expired' })
      log.info(`[jobs] send job ${input.id} expired, dropped`)
      return
    }
    const provider = providerByName(existing.provider)
    if (!provider) {
      throw new Error(`send job ${input.id}: unknown provider "${existing.provider}"`)
    }

    const entry = findTemplateEntry(input.templateName)
    if (!entry) {
      throw new Error(`send job ${input.id}: unknown template "${input.templateName}"`)
    }

    const { html, text } = await renderTemplate(renderTemplateElement(entry, input.templateProps))

    // The read above and the send below race when two containers overlap on
    // a deploy: both could see no provider message id and both send, which a
    // provider without an idempotency key (SES) cannot refuse. Claim the row
    // atomically first. Not claimed means another worker is mid-send (a fresh
    // claim) — throw so the runner retries later; never report success for a
    // send this worker did not make. A claim older than SEND_CLAIM_STALE_MS
    // belongs to a crashed worker and is taken over.
    //
    // Accepted gap: the claim stops two LIVE workers from both sending. It
    // does not cover an ambiguous outcome — SES accepted the message but the
    // response or the recordProviderResult write was lost — which can send
    // again once the claim goes stale (SEND_CLAIM_STALE_MS), because SES has
    // no idempotency key.
    const staleBefore = new Date(Date.now() - SEND_CLAIM_STALE_MS).toISOString()
    const claim = sendLog.claimSend(input.id, staleBefore)
    if (!claim) {
      throw new Error(`send job ${input.id}: another worker holds the send claim, retrying later`)
    }

    // The claim above and the provider-message-id guard at the top of run()
    // are the only protection against a second send for this row. SES ignores
    // the idempotencyKey passed here (src/providers/ses/send.ts), so it does
    // not stop a duplicate; the accepted gap above applies.
    let providerMessageId: string
    try {
      ;({ providerMessageId } = await provider.send({
        from: input.from,
        to: input.to,
        replyTo: input.replyTo,
        subject: input.subject,
        html,
        text,
        idempotencyKey: input.id,
        tags: { template: input.templateName, source: existing.requestedBy },
      }))
    } catch (error) {
      // Nothing was sent: hand the claim back so the retry can take it.
      sendLog.releaseSend(input.id, claim)
      emitSendResult({
        template: input.templateName,
        source: existing.requestedBy,
        status: 'failed',
      })
      throw error
    }
    emitSendResult({
      template: input.templateName,
      source: existing.requestedBy,
      status: 'sent',
    })

    // A write failure here must never propagate: the email already sent, so
    // the runner's at-least-once retry on a thrown error would call send()
    // again and duplicate it. The claim is still held and no provider message
    // id was recorded, so a retry is refused until the claim goes stale; after
    // that it can send again (the accepted gap above).
    try {
      sendLog.recordProviderResult(input.id, {
        providerMessageId,
        status: 'sent',
      })
    } catch (error) {
      log.error('Failed to record send_log provider result', {
        error,
        id: input.id,
      })
    }

    // Fail-open like the write above: the mail is out, a body that cannot be
    // kept never fails the job.
    storeSendBody({
      sendBodies,
      sendId: input.id,
      rendered: { html, text },
      templateId: input.templateName,
      templateProps: input.templateProps,
    })
  }

  return async (payload) => {
    const input = payload as SendJobPayload
    try {
      await run(input)
    } catch (error) {
      if (!input.sensitiveSubject) throw error
      throw redactedSendError(error)
    }
  }
}

// The one wiring of the `send` kind: the handler, and the write that makes a
// send which spent every attempt read `failed` instead of queued forever. The
// alert for it is the runner's own `job.failed` event.
export function registerSendJob(
  runner: Pick<JobRunner, 'register'>,
  {
    sendLog = defaultSendLog,
    ...deps
  }: Omit<NonNullable<Parameters<typeof createSendHandler>[0]>, 'sendLog'> & {
    sendLog?: SendLogRepo
  } = {},
): void {
  runner.register('send', createSendHandler({ ...deps, sendLog }), {
    onTerminalFailure: (payload) => sendLog.markSendFailed((payload as SendJobPayload).id),
  })
}
