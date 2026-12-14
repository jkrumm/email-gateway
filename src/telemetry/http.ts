import { requestSpan } from 'basalt-server/elysia'
import { Elysia } from 'elysia'

/**
 * basalt-server's `requestSpan` (one server span per request, named by the route pattern, continuing an
 * inbound `traceparent`). A thrown 5xx gets its error type, the class name, never its message or stack, which can
 * echo the mail being handled. `ignoreRemoteUnsampled`: the public door records every request, even one whose caller
 * marked the trace unsampled. `.use` it before every route.
 */
export function requestTelemetry() {
  return new Elysia().use(
    requestSpan({
      // The liveness probe fires every few seconds; a span per probe is pure noise.
      ignorePaths: ['/health'],
      // Any caller may send a traceparent to the public door; an unsampled one must not silence its spans.
      ignoreRemoteUnsampled: true,
    }),
  )
}
