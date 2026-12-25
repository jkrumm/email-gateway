import { render } from '@react-email/render'
import type { Database } from 'bun:sqlite'
import { Elysia, t } from 'elysia'
import { bearer, parseTokens, readSignedCookie } from 'basalt-server/elysia'
import { env } from '../env'
import { isSameOrigin, isSessionValue, SESSION_COOKIE, sessionSecret } from '../session'
import {
  mailDb as defaultMailDb,
  mailSubmissionsRepo as defaultMailSubmissions,
  sendBodiesRepo as defaultSendBodies,
  sendLogRepo as defaultSendLog,
  sesAccountRepo as defaultSesAccount,
  templatesRepo as defaultTemplates,
} from '../db/mail-index'
import { toOpenAPISchema } from '@elysia/openapi'
import type { MailSubmissionsRepo } from '../db/mail-submissions'
import type { SendBodiesRepo } from '../db/send-bodies'
import type { SendLogRepo } from '../db/send-log'
import type { SesAccountRepo } from '../db/ses-account'
import type { TemplatesRepo } from '../db/templates'
import { findTemplateEntry, renderTemplateElement } from '../emails/registry'
import { jobQueue as defaultJobQueue } from '../jobs/queue'
import type { JobQueue } from '../db/jobs'
import { sesClient } from '../providers/send-registry'
import {
  createSesSuppressions,
  isSuppressionNotFound,
  type SesSuppressions,
} from '../providers/ses/suppressions'
import { enqueueTemplateSend } from '../services/template-send'
import { log } from '../telemetry/log'

// The browser door: the signed /app session cookie, same-origin only. bearer() asks this only when no valid bearer
// token is presented. readSignedCookie answers undefined for a tampered, unsigned or foreign-secret cookie, so a
// forged cookie is refused with 401 and never throws.
function browserSession(
  request: Request,
  session: { secret: string; now?: (() => number) | undefined },
): string | undefined {
  if (!isSameOrigin(request)) return undefined
  const value = readSignedCookie(request, { name: SESSION_COOKIE, secrets: session.secret })
  return isSessionValue(value, (session.now ?? Date.now)()) ? 'app-session' : undefined
}

// src/db/mail-submissions.ts's and src/db/send-log.ts's cursor decoders throw this message on a malformed cursor. The
// cursor arrives straight from a `?cursor=` query param validated only as an opaque string, so a garbage value
// would otherwise surface as an unhandled 500 instead of a clean 400.
function isInvalidCursorError(error: unknown): boolean {
  return error instanceof Error && error.message === 'Invalid cursor'
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000

function defaultSince(): string {
  return new Date(Date.now() - THIRTY_DAYS_MS).toISOString()
}

function toIsoString(value: string): string | undefined {
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

// Accepts "1" or "true" as true, "0" or "false" as false — a plain t.BooleanString() only accepts "true"/"false".
// Anything else (a typo like "tru", an empty string) is treated as "no filter" rather than coerced to false, which
// would silently turn `?delivered=tru` into a real `delivered: false` filter.
function parseFlag(value: string | undefined): boolean | undefined {
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return undefined
}

const sendBody = t.Object({
  templateId: t.String(),
  to: t.String({ format: 'email' }),
  // Required: a bare t.Unknown() would accept an omitted field, and
  // src/jobs/send.ts's renderTemplateElement then defaults to the template's
  // previewProps — silently mailing demo content to a real recipient.
  templateProps: t.Record(t.String(), t.Unknown()),
  subject: t.Optional(t.String()),
  replyTo: t.Optional(t.String({ format: 'email' })),
})

const statsQuery = t.Object({
  since: t.Optional(t.String()),
})

const submissionsListQuery = t.Object({
  verdict: t.Optional(t.Union([t.Literal('legit'), t.Literal('spam'), t.Literal('marketing')])),
  source: t.Optional(
    t.Union([t.Literal('fpp'), t.Literal('sy-serendipity'), t.Literal('jkrumm-contact')]),
  ),
  delivered: t.Optional(t.String()),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, multipleOf: 1 })),
  cursor: t.Optional(t.String()),
})

const sendLogListQuery = t.Object({
  templateId: t.Optional(t.String()),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100, multipleOf: 1 })),
  cursor: t.Optional(t.String()),
})

const sendStatsQuery = t.Object({
  days: t.Optional(t.Numeric({ minimum: 1, maximum: 90 })),
})

const DEFAULT_SEND_STATS_DAYS = 30

const suppressionsListQuery = t.Object({
  reason: t.Optional(t.Union([t.Literal('BOUNCE'), t.Literal('COMPLAINT')])),
  cursor: t.Optional(t.String()),
})

// `width` is advisory only: the client uses it to frame its own preview, so
// the server validates it as a number and otherwise ignores it.
const templatePreviewQuery = t.Object({
  width: t.Optional(t.Numeric()),
})

export function createApiRoutes({
  apiKey,
  session,
  db = defaultMailDb,
  mailSubmissions = defaultMailSubmissions,
  jobs = defaultJobQueue,
  templates = defaultTemplates,
  sendLog = defaultSendLog,
  sendBodies = defaultSendBodies,
  sesAccount = defaultSesAccount,
  suppressions = createSesSuppressions({ client: sesClient() }),
}: {
  apiKey: string | undefined
  // When set, a same-origin request carrying the /app session cookie is
  // accepted as an alternative to the bearer — that is how the browser client
  // reads data. The bearer contract for agents is unchanged.
  session?: { secret: string; now?: (() => number) | undefined } | undefined
  // The write connection the send/test-send transaction helper wraps; defaults
  // to the production mail.sqlite singleton and matches the repos above.
  db?: Database
  mailSubmissions?: MailSubmissionsRepo
  jobs?: JobQueue
  templates?: TemplatesRepo
  sendLog?: SendLogRepo
  sendBodies?: SendBodiesRepo
  sesAccount?: SesAccountRepo
  suppressions?: SesSuppressions
}) {
  const configured = apiKey !== undefined || session !== undefined

  const api = new Elysia({ prefix: '/api' })
    // Neither door is configured: /api does not exist, so it answers 404 before bearer() asks for a token. Registered
    // first, so it runs ahead of the guard below. A plugin's onRequest runs for every request, so it looks at the path.
    .onRequest(({ request }) => {
      const { pathname } = new URL(request.url)
      if (configured || (pathname !== '/api' && !pathname.startsWith('/api/'))) return undefined
      return new Response(JSON.stringify({ error: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })
    })
    .use(
      bearer({
        tokens: apiKey === undefined ? [] : parseTokens(`api:${apiKey}`),
        publicPaths: [],
        guardedPrefixes: ['/api'],
        ...(session
          ? { authenticate: (request: Request) => browserSession(request, session) }
          : {}),
      }),
    )
    .post('/sends', { body: sendBody }, ({ body, set }) => {
      const entry = findTemplateEntry(body.templateId)
      if (!entry) {
        set.status = 404
        return { error: 'not_found' }
      }

      const { sendLogId, jobId } = enqueueTemplateSend(
        { db, jobs, sendLog },
        {
          templateId: entry.id,
          to: body.to,
          subject: body.subject ?? `Message: ${entry.name}`,
          templateProps: body.templateProps,
          requestedBy: 'agent',
          replyTo: body.replyTo,
        },
      )

      return { enqueued: true, sendLogId, jobId }
    })
    .get('/submissions', { query: submissionsListQuery }, ({ query, set }) => {
      try {
        return mailSubmissions.listSubmissions({
          verdict: query.verdict,
          source: query.source,
          delivered: parseFlag(query.delivered),
          limit: query.limit,
          cursor: query.cursor,
        })
      } catch (error) {
        if (!isInvalidCursorError(error)) throw error
        set.status = 400
        return { error: 'invalid_cursor' }
      }
    })
    .get('/templates', () => templates.listTemplates())
    .get(
      '/templates/:id/preview',
      { params: t.Object({ id: t.String() }), query: templatePreviewQuery },
      async ({ params, set }) => {
        const entry = findTemplateEntry(params.id)
        if (!entry) {
          set.status = 404
          return { error: 'not_found' }
        }

        const html = await render(renderTemplateElement(entry))
        set.headers['content-type'] = 'text/html; charset=utf-8'
        // Belt-and-suspenders against the client's own iframe sandboxing:
        // this response is safe to load directly (a bookmark, a middle-click
        // "open in new tab" on the raw-HTML link) regardless of how it's
        // reached, not just when embedded through the sandboxed iframe.
        set.headers['content-security-policy'] = 'sandbox'
        // Cloudflare's Email Address Obfuscation rewrites addresses in HTML
        // responses into a script the sandbox blocks, so the preview showed
        // "[email protected]". `no-transform` and `email_off` are its
        // opt-outs; the markers must sit inside <html> (React Email emits no
        // <body> for these templates), outside it they were ignored.
        set.headers['cache-control'] = 'no-store, no-transform'
        return html
          .replace('</head>', '</head><!--email_off-->')
          .replace(/<\/html>\s*$/i, '<!--/email_off--></html>')
      },
    )
    .post(
      '/templates/:id/test-send',
      { params: t.Object({ id: t.String() }) },
      ({ params, set }) => {
        const entry = findTemplateEntry(params.id)
        if (!entry) {
          set.status = 404
          return { error: 'not_found' }
        }

        const { sendLogId, jobId } = enqueueTemplateSend(
          { db, jobs, sendLog },
          {
            templateId: entry.id,
            to: env.RECEIVER_EMAIL,
            subject: `Test send: ${entry.name}`,
            templateProps: entry.previewProps,
            requestedBy: 'test-send',
          },
        )
        templates.recordTestSend(entry.id)

        return { enqueued: true, sendLogId, jobId }
      },
    )
    .get('/send-log', { query: sendLogListQuery }, ({ query, set }) => {
      try {
        return sendLog.listSendLog({
          templateId: query.templateId,
          limit: query.limit,
          cursor: query.cursor,
        })
      } catch (error) {
        if (!isInvalidCursorError(error)) throw error
        set.status = 400
        return { error: 'invalid_cursor' }
      }
    })
    .get('/sends/stats', { query: sendStatsQuery }, ({ query }) =>
      sendLog.getSendStats({ days: query.days ?? DEFAULT_SEND_STATS_DAYS }),
    )
    .get('/sends/:id', { params: t.Object({ id: t.String() }) }, ({ params, set }) => {
      const entry = sendLog.getSendLog(params.id)
      if (!entry) {
        set.status = 404
        return { error: 'not_found' }
      }

      // Null once the 30-day retention pruned it (or it was never stored).
      const stored = sendBodies.get(entry.id)
      return {
        ...entry,
        events: sendLog.listSendEvents(entry.id),
        body: stored
          ? {
              html: stored.html,
              text: stored.text,
              storedAt: stored.createdAt,
            }
          : null,
      }
    })
    .get('/ses/account', ({ set }) => {
      const snapshot = sesAccount.get()
      if (!snapshot) {
        // The hourly ses_account job has not run yet.
        set.status = 404
        return { error: 'not_found' }
      }
      return snapshot
    })
    .get('/ses/suppressions', { query: suppressionsListQuery }, async ({ query, set }) => {
      try {
        return await suppressions.list({
          reason: query.reason,
          cursor: query.cursor,
        })
      } catch (error) {
        log.warn('ses suppressions list failed', {
          reason: error instanceof Error ? error.name : 'unknown',
        })
        set.status = 502
        return { error: 'ses_unavailable' }
      }
    })
    .delete(
      '/ses/suppressions/:email',
      { params: t.Object({ email: t.String({ format: 'email' }) }) },
      async ({ params, set }) => {
        try {
          await suppressions.remove(params.email)
        } catch (error) {
          if (isSuppressionNotFound(error)) {
            set.status = 404
            return { error: 'not_found' }
          }
          log.warn('ses suppression removal failed', {
            reason: error instanceof Error ? error.name : 'unknown',
          })
          set.status = 502
          return { error: 'ses_unavailable' }
        }
        return { ok: true }
      },
    )
    .get('/stats', { query: statsQuery }, ({ query, set }) => {
      // Stored timestamps are ISO strings compared as text, so `since` is normalised to that shape.
      const since = query.since === undefined ? defaultSince() : toIsoString(query.since)
      if (since === undefined) {
        set.status = 422
        return { error: 'invalid_since' }
      }
      return {
        jevComparison: mailSubmissions.getJevComparison({ since }),
        // Every job kind combined — src/db/jobs.ts's counts() has no per-kind breakdown.
        jobs: jobs.counts(),
      }
    })
    .get('/jobs/:id', { params: t.Object({ id: t.String() }) }, ({ params, set }) => {
      const job = jobs.getJob(params.id)
      if (!job) {
        set.status = 404
        return { error: 'not_found' }
      }
      return job
    })

  // The OpenAPI document of this API, behind the same auth: JSON only, no UI (a UI would load its
  // script from a CDN). The plugin's `provider: null` mounts no route on Elysia 2, so the route is
  // ours and the plugin only supplies the schema.
  return api.get('/openapi/json', { detail: { hide: true } }, () => ({
    openapi: '3.1.2',
    info: { title: 'email-gateway API', version: '1' },
    ...toOpenAPISchema(api),
  }))
}

const apiSessionSecret = sessionSecret(env.ADMIN_PASSWORD, env.COOKIE_SECRET)

export const apiRoutes = createApiRoutes({
  apiKey: env.API_KEY,
  session: apiSessionSecret ? { secret: apiSessionSecret } : undefined,
})
