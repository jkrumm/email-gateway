import { Elysia, t } from 'elysia'
import { bearer, parseTokens } from 'basalt-server/elysia'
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
  return new Elysia()
    .use(
      // SECRET_KEY opens the send routes only. The guard runs before routing for the whole app, so it
      // names the paths it covers; every other route keeps its own door.
      bearer({
        tokens: parseTokens(`send:${env.SECRET_KEY}`),
        publicPaths: [],
        guardedPrefixes: ['/fpp', '/fpp-daily-analytics'],
      }),
    )
    .post('/fpp', { body: fppContactBody }, async ({ body, headers, set }) => {
      const idempotency = readIdempotencyKey(headers['idempotency-key'])
      if (!idempotency.ok) {
        set.status = 422
        return INVALID_IDEMPOTENCY_KEY
      }

      // The receiver copy only. No model reads this form (src/spam/gate.ts), so a
      // copy to the typed address would mail any text to any stranger.
      await enqueueThroughGate({
        outbox,
        gate,
        route: '/fpp',
        key: idempotency.key,
        source: 'fpp',
        submission: body,
        mails: (subjectPrefix) => [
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
      // Callers saw this body when two mails were queued; it stays.
      return { message: 'FPP contact emails queued' }
    })
    .post('/fpp-daily-analytics', { body: fppDailyAnalyticsBody }, ({ body, headers, set }) => {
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

      set.status = 202
      return { message: 'Daily analytic emails queued' }
    })
}

export const fppRoutes = createFppRoutes()
