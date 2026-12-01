import { Elysia, t } from 'elysia'
import { env } from '../env'
import { TEMPLATE_IDS } from '../emails/registry'
import { enqueueThroughGate, routeOutbox, type RouteOutbox } from '../services/route-send'
import { gateSubmission } from '../spam/gate'
import { splitCsv } from '../utils/csv'
import { replyToFor } from '../utils/reply-to'

const PATH = '/jkrumm-contact'

const jkrummContactBody = t.Object({
  name: t.Nullable(t.String({ maxLength: 200 })),
  email: t.String({ format: 'email', maxLength: 320 }),
  message: t.String({ minLength: 1, maxLength: 5000 }),
  // Honeypot: a real visitor never fills it.
  website: t.Optional(t.String()),
})

export interface JkrummContactDeps {
  // Allowed browser Origins; empty/undefined -> the route 404s.
  origins?: string[]
  gate?: typeof gateSubmission
  outbox?: RouteOutbox
  receiverEmail?: string
  fromEmail?: string
}

// The one send route with no bearer: the personal site is static, so it
// cannot hold SECRET_KEY. Its protections are the Origin allow-list, the
// honeypot, the spam gate and Traefik's rate limit. The Origin header is
// browser-enforced, not a secret — it stops other sites' visitors, not curl.
export function createJkrummContactRoutes({
  origins = splitCsv(env.JKRUMM_CONTACT_ORIGINS) ?? [],
  gate = gateSubmission,
  outbox = routeOutbox,
  receiverEmail = env.JKRUMM_CONTACT_RECEIVER_EMAIL ?? env.RECEIVER_EMAIL,
  fromEmail = env.JKRUMM_CONTACT_FROM_EMAIL,
}: JkrummContactDeps = {}) {
  const allowed = new Set(origins)
  const corsHeaders = (origin: string) => ({
    'access-control-allow-origin': origin,
    vary: 'Origin',
  })

  // onRequest runs before body validation, so a bad Origin is a 403 even with
  // an invalid body, and every response (422 included) carries the CORS
  // headers a browser needs to read it.
  return new Elysia()
    .onRequest(({ request, set }) => {
      if (new URL(request.url).pathname.replace(/\/+$/, '') !== PATH) return undefined
      if (request.method !== 'POST' && request.method !== 'OPTIONS') return undefined
      if (allowed.size === 0) return new Response('Not Found', { status: 404 })

      const origin = request.headers.get('origin')
      if (!origin || !allowed.has(origin)) {
        return new Response('Forbidden', { status: 403 })
      }

      Object.assign(set.headers, corsHeaders(origin))
      if (request.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: {
            ...corsHeaders(origin),
            'access-control-allow-methods': 'POST',
            'access-control-allow-headers': 'Content-Type',
            'access-control-max-age': '86400',
          },
        })
      }
      return undefined
    })
    .post(
      PATH,
      async ({ body, set }) => {
        // The same answer for a delivered, suppressed and honeypot submission.
        // The status is set only once nothing can fail: Elysia keeps an
        // already-set status on a thrown error.
        const accept = () => {
          set.status = 202
          return { message: 'Message received' }
        }
        if (body.website) return accept()

        const submission = {
          name: body.name,
          email: body.email,
          message: body.message,
        }
        // No Idempotency-Key here: a key an anonymous caller picks must not be
        // able to suppress someone else's mail.
        await enqueueThroughGate({
          outbox,
          gate,
          route: '/jkrumm-contact',
          key: null,
          source: 'jkrumm-contact',
          submission,
          mails: (subjectPrefix) => [
            {
              to: receiverEmail,
              from: fromEmail,
              replyTo: replyToFor(body.name, body.email),
              subject: `${subjectPrefix}jkrumm.com – Contact message`,
              templateId: TEMPLATE_IDS.jkrummContactReceiver,
              templateProps: submission,
            },
          ],
        })

        return accept()
      },
      { body: jkrummContactBody },
    )
}

export const jkrummContactRoutes = createJkrummContactRoutes()
