import { createHealth, type Health } from 'basalt-server/lifecycle'
import { Elysia, type AnyElysia } from 'elysia'
import { autoHead } from 'elysia/auto-head'
import { fppRoutes } from './routes/fpp'
import { jkrummContactRoutes } from './routes/jkrumm-contact'
import { sySerendipityRoutes } from './routes/sy-serendipity'
import { shutterflowRoutes } from './routes/shutterflow'
import { sySerendipityRequestsRoutes } from './routes/sy-serendipity-requests'
import { sesWebhookRoutes } from './routes/ses-webhook'
import { webRoutes } from './web/plugin'
import { apiRoutes } from './api/plugin'
import { env } from './env'
import { hostAllowed } from './host-gate'
import { requestTelemetry } from './telemetry/http'

export interface CreateAppOptions<
  TWeb extends AnyElysia = typeof webRoutes,
  TApi extends AnyElysia = typeof apiRoutes,
> {
  // Overrides env.MAIL_HOST; unset -> the gate is a no-op.
  mailHost?: string | undefined
  // Route-factory seams for tests: mount a configured web/api app instead of
  // the env-bound singletons without re-declaring the gate. The instance type
  // is generic so a configured seam keeps its concrete routes in `App`.
  web?: TWeb
  api?: TApi
  // Same for the SES webhook, which sits outside the gate. Typed concretely
  // (not generic like web/api): it is mounted before the `.guard`, and a
  // generic instance there leaks into the guard's hook typing and breaks it.
  ses?: typeof sesWebhookRoutes
  // The lifecycle's health (src/index.ts); unset -> a fresh one that reports ok and an unknown version.
  health?: Pick<Health, 'response'>
}

export function createApp<
  TWeb extends AnyElysia = typeof webRoutes,
  TApi extends AnyElysia = typeof apiRoutes,
>(options: CreateAppOptions<TWeb, TApi> = {}) {
  const mailHost = options.mailHost ?? env.MAIL_HOST
  const web = (options.web ?? webRoutes) as TWeb
  const api = (options.api ?? apiRoutes) as TApi
  const ses = options.ses ?? sesWebhookRoutes
  const health = options.health ?? createHealth(undefined)

  return (
    new Elysia()
      // First, so its global hooks cover every route below (skips /health).
      .use(requestTelemetry())
      // Elysia 2 answers a GET route's HEAD with 404; a HEAD probe of /health must stay 200.
      .use(autoHead())
      // Public (no bearer, reachable on the tunnel) for Uptime Kuma's liveness
      // check — never lists addresses or anything else that is personal data.
      .get('/health', () => health.response())
      .use(fppRoutes)
      .use(sySerendipityRoutes)
      // Public (no bearer): the static personal site cannot hold a secret.
      // Origin allow-list + honeypot + spam gate instead; see the route.
      .use(jkrummContactRoutes)
      // Read-only admin feed, its own key (SY_SERENDIPITY_READ_KEY); never
      // behind the MAIL_HOST gate, never opened by SECRET_KEY or API_KEY.
      .use(sySerendipityRequestsRoutes)
      // Shutterflow's auth codes; own bearer (SHUTTERFLOW_SECRET_KEY), unset 404s.
      .use(shutterflowRoutes)
      // SNS -> send_log delivery events. On the public door like the send
      // routes (SNS cannot reach the MAIL_HOST-gated surface); the SNS
      // signature is its only auth, and unset SES_SNS_TOPIC_ARN 404s it.
      .use(ses)
      // The console (/app) and the bearer API (/api) sit behind MAIL_HOST; the send
      // routes above and /health never do. A mismatching Host 404s these
      // routes entirely. A `.guard()` (not a separate plugin used via `.use`,
      // whose local hook does not propagate) is what scopes the check over both
      // sets.
      .guard(
        {
          beforeHandle: ({ request, set }) => {
            if (!hostAllowed(request.headers.get('host'), mailHost)) {
              set.status = 404
              return 'Not Found'
            }
            return undefined
          },
        },
        (gated) => gated.use(web).use(api),
      )
  )
}

export const app = createApp()

export type App = typeof app
