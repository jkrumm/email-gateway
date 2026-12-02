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

export class GoogleError extends Error {
  readonly code:
    | 'rate_limited'
    | 'provider_unavailable'
    | 'unauthorized'
    | 'forbidden'
    | 'google_error'
  readonly status: number
  constructor(status: number) {
    super(`google: HTTP ${status}`)
    this.name = 'GoogleError'
    this.status = status
    if (status === 429) this.code = 'rate_limited'
    // Status 0: the request never got an answer (a socket error, a reset, a body that was no JSON).
    else if (status === 0 || status >= 500) this.code = 'provider_unavailable'
    else if (status === 401) this.code = 'unauthorized'
    else if (status === 403) this.code = 'forbidden'
    else this.code = 'google_error'
  }
}
