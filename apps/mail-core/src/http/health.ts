import type { Health } from 'basalt-server/lifecycle'
import { Elysia, t } from 'elysia'
import { Problem } from './problem.ts'

const report = { version: t.String(), reasons: t.Array(t.String()) }

const serving = t.Object({ status: t.Union([t.Literal('ok'), t.Literal('degraded')]), ...report })

const draining = t.Object({ status: t.Literal('draining'), ...report })

/** The lifecycle's report as a typed route: its own `response()` has no schema to declare. */
export function healthRoutes(health: Health) {
  return new Elysia().get(
    '/health',
    // Public, so the document's bearer requirement does not apply.
    { response: { 200: serving, 500: Problem, 503: draining }, detail: { security: [] } },
    ({ status }) => {
      const { status: state, version, reasons } = health.report()
      const body = { version, reasons: [...reasons] }
      return state === 'draining'
        ? status(503, { status: state, ...body })
        : status(200, { status: state, ...body })
    },
  )
}
