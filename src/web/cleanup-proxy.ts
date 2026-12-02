// The owner's door to the mail core's cleanup API. The mail core accepts an execute call only from the caller named
// "session"; this app holds that token and forwards a request only when the signed /app session cookie is valid and,
// for a change, the request is same-origin. The bearer API key never reaches it: this route lives on the /app side, which
// only the cookie opens, so a leaked API key cannot run a batch through here.
import { isSameOrigin, isSessionValue } from '../session'

const UPSTREAM_TIMEOUT_MS = 20_000
const METHODS = new Set(['GET', 'POST', 'PATCH', 'DELETE'])
// Only what the cleanup routes use: letters, digits, dashes, underscores and the slashes between segments.
const SAFE_PATH = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/

export interface CleanupProxyOptions {
  baseUrl: string | undefined
  token: string | undefined
  fetch?: typeof fetch
  now?: () => number
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

export function createCleanupProxy(options: CleanupProxyOptions) {
  const send = options.fetch ?? fetch
  const now = options.now ?? Date.now
  return async (input: { request: Request; session: unknown; path: string }): Promise<Response> => {
    const { request } = input
    if (!isSessionValue(input.session, now())) return json(401, { error: 'unauthorized' })
    if (!options.baseUrl || !options.token) return json(503, { error: 'cleanup_unavailable' })
    if (!METHODS.has(request.method)) return json(405, { error: 'method_not_allowed' })
    if (request.method !== 'GET' && !isSameOrigin(request)) return json(403, { error: 'forbidden' })
    if (!SAFE_PATH.test(input.path)) return json(404, { error: 'not_found' })

    const target = new URL('/cleanup/' + input.path, options.baseUrl)
    target.search = new URL(request.url).search
    try {
      const body =
        request.method === 'GET' || request.method === 'DELETE' ? '' : await request.text()
      const upstream = await send(target, {
        method: request.method,
        headers: {
          authorization: 'Bearer ' + options.token,
          // Only with a body: the core's JSON parser has nothing to read in an execute or dismiss.
          ...(body === '' ? {} : { 'content-type': 'application/json' }),
        },
        body: body === '' ? undefined : body,
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      })
      return new Response(await upstream.text(), {
        status: upstream.status,
        headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
      })
    } catch {
      return json(502, { error: 'mail_core_unreachable' })
    }
  }
}
