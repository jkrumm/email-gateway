import { Elysia, t } from 'elysia'
import { bearer, parseTokens } from 'basalt-server/elysia'
import { env } from '../env'
import { TEMPLATE_IDS } from '../emails/registry'
import { buildRequestSubject } from '../emails/sy-serendipity/request-subject'
import {
  enqueueThroughGate,
  INVALID_IDEMPOTENCY_KEY,
  readIdempotencyKey,
  routeOutbox,
  type RouteOutbox,
} from '../services/route-send'
import { gateSubmission } from '../spam/gate'
import { log } from '../telemetry/log'
import { replyToFor } from '../utils/reply-to'

// The confirmation goes to an address anyone can type into the public form, from
// a domain that also sends sign-in codes.
const CONFIRMATION_WINDOW_MS = 24 * 60 * 60_000
const CONFIRMATIONS_PER_WINDOW = 30

function admitConfirmation(outbox: RouteOutbox, email: string): boolean {
  try {
    const recipients = outbox.queuedRecipients({
      templateId: TEMPLATE_IDS.sySerendipityConfirmation,
      since: new Date(Date.now() - CONFIRMATION_WINDOW_MS),
    })
    const address = email.toLowerCase()
    const reason = recipients.some((recipient) => recipient.toLowerCase() === address)
      ? 'recipient_limit'
      : recipients.length >= CONFIRMATIONS_PER_WINDOW
        ? 'daily_limit'
        : null
    if (reason === null) return true
    log.warn('SY Serendipity confirmation skipped', { reason })
  } catch (error) {
    log.error('SY Serendipity confirmation skipped: the count failed', { error })
  }
  return false
}

const sySerendipityRequestBody = t.Object({
  firstName: t.Nullable(t.String({ maxLength: 200 })),
  lastName: t.Nullable(t.String({ maxLength: 200 })),
  email: t.String({ format: 'email' }),
  numberOfPeople: t.Nullable(t.String({ maxLength: 200 })),
  destination: t.Nullable(t.String({ maxLength: 200 })),
  duration: t.Nullable(t.String({ maxLength: 200 })),
  arrivalDate: t.Nullable(t.String({ maxLength: 200 })),
  departureDate: t.Nullable(t.String({ maxLength: 200 })),
  phone: t.Nullable(t.String({ maxLength: 200 })),
  message: t.Nullable(t.String({ maxLength: 2000 })),
})

export function createSySerendipityRoutes({
  gate = gateSubmission,
  outbox = routeOutbox,
}: {
  gate?: typeof gateSubmission
  outbox?: RouteOutbox
} = {}) {
  return new Elysia()
    .use(
      // SECRET_KEY opens /sy-serendipity only. GET /sy-serendipity/requests sits under the same prefix
      // with its own read key (src/routes/sy-serendipity-requests.ts), so it is public to this guard.
      bearer({
        tokens: parseTokens(`send:${env.SECRET_KEY}`),
        publicPaths: ['/sy-serendipity/requests'],
        guardedPrefixes: ['/sy-serendipity'],
      }),
    )
    .post('/sy-serendipity', { body: sySerendipityRequestBody }, async ({ body, headers, set }) => {
      const idempotency = readIdempotencyKey(headers['idempotency-key'])
      if (!idempotency.ok) {
        set.status = 422
        return INVALID_IDEMPOTENCY_KEY
      }

      // A string, not a Date: the props are stored as JSON on the job.
      const receivedAt = new Date().toISOString()
      const replyToName = [body.firstName, body.lastName].filter(Boolean).join(' ').trim()

      await enqueueThroughGate({
        outbox,
        gate,
        route: '/sy-serendipity',
        key: idempotency.key,
        source: 'sy-serendipity',
        submission: body,
        // The requester's receipt is its own job, never queued for a held
        // submission or past its limits, and its failure never blocks the
        // receiver mail.
        mails: (subjectPrefix) => [
          {
            to: env.SY_SERENDIPITY_RECEIVER_EMAIL,
            from: env.SY_SERENDIPITY_FROM_EMAIL,
            replyTo: replyToFor(replyToName, body.email),
            subject: `${subjectPrefix}${buildRequestSubject(body)}`,
            templateId: TEMPLATE_IDS.sySerendipityRequest,
            templateProps: { ...body, receivedAt },
          },
          {
            to: body.email,
            from: env.SY_SERENDIPITY_FROM_EMAIL,
            subject: 'Your charter request – Serendipity I',
            templateId: TEMPLATE_IDS.sySerendipityConfirmation,
            templateProps: { firstName: body.firstName },
            admit: () => admitConfirmation(outbox, body.email),
          },
        ],
      })

      set.status = 202
      return { message: 'Message received' }
    })
}

export const sySerendipityRoutes = createSySerendipityRoutes()
