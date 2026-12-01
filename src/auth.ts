import { timingSafeEqual } from 'node:crypto'
import { Elysia } from 'elysia'
import { env } from './env'

// Shared by every bearer/basic-auth guard in this codebase (form routes,
// the admin UI, the /api/* layer) so token comparisons never leak timing.
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)

  if (bufA.length !== bufB.length) return false

  return timingSafeEqual(bufA, bufB)
}

function isValidBearer(token: string | undefined): boolean {
  if (!token) return false

  return timingSafeEqualStrings(token, env.SECRET_KEY)
}

// Shared by every bearer-checking guard (this file's, src/api/plugin.ts, src/mcp/plugin.ts):
// pulls the token out of an `Authorization: Bearer <token>` header, or
// undefined if the header is missing or a different scheme.
export function extractBearerToken(authorization: string | null | undefined): string | undefined {
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined
}

/**
 * Rejects unauthenticated requests on the given Elysia instance. Call before
 * adding routes so the guard applies to every route added afterwards on that
 * instance.
 */
export function withBearerAuth(app: Elysia) {
  return app.onBeforeHandle(({ headers, set }) => {
    if (!isValidBearer(extractBearerToken(headers.authorization))) {
      set.status = 401
      set.headers['WWW-Authenticate'] = `Bearer realm='sign', error="invalid_token"`
      return { message: 'Unauthorized' }
    }
    return undefined
  })
}
