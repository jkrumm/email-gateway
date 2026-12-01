import { Elysia, t } from 'elysia'
import { withBearerAuth } from '../auth'
import { env } from '../env'
import { TEMPLATE_IDS } from '../emails/registry'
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

const fppContactBody = t.Object({
  name: t.Nullable(t.String()),
  email: t.String({ format: 'email' }),
  subject: t.Nullable(t.String()),
  message: t.Nullable(t.String()),
})

const fppDailyAnalyticsBody = t.Object({
  votes: t.Number(),
  estimations: t.Number(),
  rooms: t.Number(),
  unique_users: t.Number(),
  page_views: t.Number(),
})

export function createFppRoutes({
  gate = gateSubmission,
  outbox = routeOutbox,
}: {
  gate?: typeof gateSubmission
  outbox?: RouteOutbox
} = {}) {
  return withBearerAuth(new Elysia())
    .post(
      '/fpp',
      async ({ body, headers, set }) => {
        const idempotency = readIdempotencyKey(headers['idempotency-key'])
        if (!idempotency.ok) {
          set.status = 422
          return INVALID_IDEMPOTENCY_KEY
        }

        // Two mails, two jobs: a confirmation the provider rejects never
        // blocks the receiver copy.
        await enqueueThroughGate({
          outbox,
          gate,
          route: '/fpp',
          key: idempotency.key,
          source: 'fpp',
          submission: body,
          mails: (subjectPrefix) => [
            {
              to: body.email,
              subject: 'Free-Planning-Poker.com - Contact Form Submission',
              templateId: TEMPLATE_IDS.fppSender,
              templateProps: body,
            },
            {
              to: env.RECEIVER_EMAIL,
              replyTo: replyToFor(body.name, body.email),
              subject: `${subjectPrefix}Free-Planning-Poker.com - Contact Form Submission`,
              templateId: TEMPLATE_IDS.fppReceiver,
              templateProps: body,
            },
          ],
        })

        set.status = 202
        return { message: 'FPP contact emails queued' }
      },
      { body: fppContactBody },
    )
    .post(
      '/fpp-daily-analytics',
      ({ body, headers, set }) => {
        const idempotency = readIdempotencyKey(headers['idempotency-key'])
        if (!idempotency.ok) {
          set.status = 422
          return INVALID_IDEMPOTENCY_KEY
        }

        const request = { route: '/fpp-daily-analytics', key: idempotency.key } as const
        if (!outbox.isRepeat(request)) {
          outbox.enqueue({
            ...request,
            mails: [
              {
                to: env.RECEIVER_EMAIL,
                subject: 'Free-Planning-Poker.com - Daily Analytics',
                templateId: TEMPLATE_IDS.fppDailyAnalytics,
                templateProps: body,
              },
            ],
          })
          log.info('Daily analytic emails queued', body)
        }

        // 200, not 202: fpp-analytics treats any status but 200 as a failure.
        return { message: 'Daily analytic emails queued' }
      },
      { body: fppDailyAnalyticsBody },
    )
}

export const fppRoutes = createFppRoutes()
