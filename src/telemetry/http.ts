import { trace } from 'basalt-server/telemetry'
import { requestSpan } from 'basalt-server/elysia'
import { Elysia } from 'elysia'
import { errorName } from './otel-format'

// requestSpan marks a 5xx span as failed but records nothing about what was thrown. An Elysia error
// carries its status in `status`, a thrown `status(...)` in `code`; anything else is a 500.
function isServerFault(error: unknown): boolean {
  const carried = error as { status?: unknown; code?: unknown } | null
  const status = [carried?.status, carried?.code].find((value) => typeof value === 'number')
  return status === undefined || status >= 500
}

/**
 * basalt-server's `requestSpan` (one server span per request, named by the route pattern, continuing an
 * inbound `traceparent`), plus the error type of a thrown 5xx: never its message or stack, which can
 * echo the mail being handled. `.use` it before every route.
 */
export function requestTelemetry() {
  return (
    new Elysia()
      // The liveness probe fires every few seconds; a span per probe is pure noise.
      .use(requestSpan({ ignorePaths: ['/health'] }))
      .onError('global', ({ error }) => {
        if (!isServerFault(error)) return
        trace.getActiveSpan()?.addEvent('exception', { 'exception.type': errorName(error) })
      })
  )
}
