/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import { bearer, requestSpan, type NamedToken } from 'basalt-server/elysia'
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import { calendarRoutes, oauthRoutes, OAUTH_PATHS, type GoogleDeps } from './http/google.ts'
import { eventWriteRoutes, writeRoutes, type WritePorts } from './http/writes.ts'
import { healthRoutes } from './http/health.ts'
import { cleanupRoutes, type CleanupPorts } from './http/cleanup.ts'
import { mailRoutes, type MailPorts } from './http/mail.ts'
import { openApiRoutes } from './http/openapi.ts'
import { triageRoutes, type TriagePorts } from './http/triage.ts'
import { errorProblem } from './http/problem.ts'

export type AppDeps = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  readonly mail: MailPorts
  readonly cleanup: CleanupPorts
  /** The triage status, the backfill and the digest; the routes are absent without it. */
  readonly triage?: TriagePorts | undefined
  /** Drafts, labels, flags and calendar events, behind the write keys; the routes are absent without it. */
  readonly writes?: WritePorts | undefined
  /** Present where the Google OAuth client is configured: the consent routes and the calendar. */
  readonly google?: GoogleDeps | undefined
  readonly report: (error: unknown) => void
}

/** The only paths that need no token; each is compared whole. The consent flow joins them where Google is configured. */
const PUBLIC_PATHS = ['/health'] as const

export function createApp(deps: AppDeps) {
  const { google, writes } = deps
  const app = new Elysia()
    .use(requestSpan({ ignorePaths: ['/health'] }))
    .onError(({ error }) => errorProblem(error, deps.report))
    .use(
      bearer({
        tokens: deps.tokens,
        publicPaths: google ? [...PUBLIC_PATHS, ...OAUTH_PATHS] : PUBLIC_PATHS,
      }),
    )
    .use(healthRoutes(deps.health))
    .use(mailRoutes(deps.mail))
    .use(cleanupRoutes(deps.cleanup))
    .use(deps.triage ? triageRoutes(deps.triage) : new Elysia())
    .use(writes ? writeRoutes(writes) : new Elysia())
    .use(google ? oauthRoutes(google.auth) : new Elysia())
    .use(google ? calendarRoutes(google.calendar) : new Elysia())
    .use(
      google && writes
        ? eventWriteRoutes({ writers: writes.writers, sql: writes.sql, calendar: google.calendar })
        : new Elysia(),
    )
  return app.use(openApiRoutes(() => app))
}

export type App = ReturnType<typeof createApp>
