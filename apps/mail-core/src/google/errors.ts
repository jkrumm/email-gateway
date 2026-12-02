import { asJson, list } from './json.ts'

/**
 * What the Google adapters throw. `code` is a short class name: the sync loop records it as the account's last_error,
 * and a provider's own message is never kept because it can carry an address.
 */
export class ReauthRequired extends Error {
  readonly code = 'reauth_required'
  /** 'not_connected': no consent yet; 'invalid_grant': Google refused the stored token. */
  readonly reason: 'not_connected' | 'invalid_grant'
  constructor(reason: 'not_connected' | 'invalid_grant') {
    super(`google: ${reason}`)
    this.name = 'ReauthRequired'
    this.reason = reason
  }
}

/** Google answers a per-user quota with 403 and one of these reasons, not with 429. */
const RATE_LIMIT_REASONS = new Set(['rateLimitExceeded', 'userRateLimitExceeded'])

export class GoogleError extends Error {
  /** Google's own reason token (accessNotConfigured, rateLimitExceeded, ...), when it named one. */
  readonly reason: string | undefined
  readonly code:
    | 'rate_limited'
    | 'provider_unavailable'
    | 'unauthorized'
    | 'forbidden'
    | 'google_error'
  readonly status: number
  constructor(status: number, reason?: string) {
    super(`google: HTTP ${status}`)
    this.name = 'GoogleError'
    this.status = status
    this.reason = reason
    if (
      status === 429 ||
      (status === 403 && reason !== undefined && RATE_LIMIT_REASONS.has(reason))
    ) {
      this.code = 'rate_limited'
    }
    // Status 0: the request never got an answer (a socket error, a reset, a body that was no JSON).
    else if (status === 0 || status >= 500) this.code = 'provider_unavailable'
    else if (status === 401) this.code = 'unauthorized'
    else if (status === 403) this.code = 'forbidden'
    else this.code = 'google_error'
  }
}

/**
 * The error for a refused Google call. Google's reason token tells a missing scope from a switched-off API from a
 * quota; its message is dropped because it can carry an address, and a token that is no plain word is dropped too.
 */
export async function googleFailure(response: Response): Promise<GoogleError> {
  const body = asJson(await response.json().catch(() => ({})))
  const error = asJson(body['error'])
  const candidates = [asJson(list(error['errors'])[0])['reason'], error['status']]
  const reason = candidates.find(
    (value): value is string => typeof value === 'string' && /^[A-Za-z_]{1,64}$/.test(value),
  )
  return new GoogleError(response.status, reason)
}
