import { Elysia, t } from 'elysia'
import { withBearerAuth } from '../auth'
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
import { replyToFor } from '../utils/reply-to'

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
  return withBearerAuth(new Elysia()).post(
    '/sy-serendipity',
    async ({ body, headers, set }) => {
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
        // submission, and its failure never blocks the receiver mail.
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
          },
        ],
      })

      set.status = 202
      return { message: 'Message received' }
    },
    { body: sySerendipityRequestBody },
  )
}

export const sySerendipityRoutes = createSySerendipityRoutes()
