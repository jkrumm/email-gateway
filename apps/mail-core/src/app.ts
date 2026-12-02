/** The Elysia root: the error answer, the guard, the routes. Everything arrives as an argument. */
import { bearer, requestSpan, type NamedToken } from 'basalt-server/elysia'
import type { Health } from 'basalt-server/lifecycle'
import { Elysia } from 'elysia'
import { healthRoutes } from './http/health.ts'
import { mailRoutes, type MailPorts } from './http/mail.ts'
import { openApiRoutes } from './http/openapi.ts'
import { errorProblem } from './http/problem.ts'

export type AppDeps = {
  readonly health: Health
  readonly tokens: readonly NamedToken[]
  readonly mail: MailPorts
  readonly report: (error: unknown) => void
}

/** The only paths that need no token; each is compared whole. */
const PUBLIC_PATHS = ['/health'] as const

export function createApp(deps: AppDeps) {
  const app = new Elysia()
    .use(requestSpan({ ignorePaths: ['/health'] }))
    .onError(({ error }) => errorProblem(error, deps.report))
    .use(bearer({ tokens: deps.tokens, publicPaths: PUBLIC_PATHS }))
    .use(healthRoutes(deps.health))
    .use(mailRoutes(deps.mail))
  return app.use(openApiRoutes(() => app))
}

export type App = ReturnType<typeof createApp>
