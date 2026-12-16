import { requestSpan } from 'basalt-server/elysia'
import { Elysia } from 'elysia'

// Vite writes the hashed SPA files here and @elysia/static registers each one as its own route, so
// each deploy would add span names (`GET /app/assets/<name>-<hash>.js`). The file requests carry
// nothing a span adds; /app, the SPA fallback, /app/favicon.svg, the session routes and the API stay traced.
const HASHED_ASSET_PREFIX = '/app/assets/'

/**
 * basalt-server's `requestSpan` (one server span per request, except `/health` and everything under
 * `/app/assets/`, the SPA build's hashed files, so a probe of a missing file there is not spanned either;
 * named by the route pattern, continuing an inbound `traceparent`). A thrown 5xx gets its error type, the class name, never its message or stack, which can
 * echo the mail being handled. `ignoreRemoteUnsampled`: the public door records every request, even one whose caller
 * marked the trace unsampled. `.use` it before every route.
 */
export function requestTelemetry() {
  return new Elysia().use(
    requestSpan({
      // The liveness probe fires every few seconds; a span per probe is pure noise.
      ignorePaths: ['/health'],
      shouldTrace: (request) => !new URL(request.url).pathname.startsWith(HASHED_ASSET_PREFIX),
      // Any caller may send a traceparent to the public door; an unsampled one must not silence its spans.
      ignoreRemoteUnsampled: true,
    }),
  )
}
