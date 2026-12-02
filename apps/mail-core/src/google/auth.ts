/**
 * Google OAuth for the one configured Google account: the consent redirect (PKCE, one-shot state), the code exchange,
 * the encrypted refresh token and the access token the Gmail and Calendar adapters send. A refresh Google refuses with
 * invalid_grant marks the credential invalid once; nothing retries until a new consent replaces it.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Sql } from '../db/client.ts'
import type { GoogleConfig } from '../env.ts'
import { decryptToken, encryptToken } from './crypto.ts'
import { GoogleError, ReauthRequired } from './errors.ts'
import { asJson } from './json.ts'

/** Exactly what the owner's consent screen grants; mail-writes uses gmail.modify and calendar.events too. */
export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.modify',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'openid',
  'email',
] as const

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_URL = 'https://oauth2.googleapis.com/token'
const STATE_TTL_MS = 10 * 60_000
const MAX_PENDING_STATES = 20
/** An access token is renewed this long before it expires. */
const EXPIRY_MARGIN_MS = 60_000

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export type CompleteResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly reason:
        | 'denied'
        | 'state'
        | 'exchange'
        | 'no_refresh_token'
        | 'no_email'
        | 'wrong_account'
    }

export interface GoogleAuth {
  /** The account row the credential belongs to. */
  readonly accountId: string
  /** The Google consent URL for a new flow. */
  authorizeUrl(): string
  /** The browser came back: `code` and `state` from the redirect, or `error` when the owner declined. */
  complete(input: {
    readonly code: string | undefined
    readonly state: string | undefined
    readonly error: string | undefined
  }): Promise<CompleteResult>
  /** A valid access token. Throws ReauthRequired when there is no usable credential. */
  accessToken(options?: { readonly fresh?: boolean }): Promise<string>
  /** True while a stored credential has not been refused. */
  credentialValid(): Promise<boolean>
}

export type GoogleAuthDeps = {
  readonly sql: Sql
  readonly config: GoogleConfig
  readonly accountId: string
  readonly fetch?: FetchLike
  readonly now?: () => number
}

type Pending = { readonly verifier: string; readonly expiresAt: number }

const challengeOf = (verifier: string) => createHash('sha256').update(verifier).digest('base64url')

/** The claims of an id_token that came straight from Google's token endpoint over TLS. */
function emailOf(idToken: unknown): { email: string; verified: boolean } | undefined {
  if (typeof idToken !== 'string') return undefined
  const payload = idToken.split('.')[1]
  if (!payload) return undefined
  try {
    const { email, email_verified: verified } = asJson(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    )
    if (typeof email !== 'string') return undefined
    return { email: email.toLowerCase(), verified: verified === true || verified === 'true' }
  } catch {
    return undefined
  }
}

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

/** Consumer Gmail: one mailbox under both domains, where dots and a +tag in the local part name no other mailbox. */
function canonicalAddress(address: string): string {
  const lower = address.toLowerCase()
  const at = lower.lastIndexOf('@')
  if (at < 0) return lower
  const local = lower.slice(0, at)
  const domain = lower.slice(at + 1)
  if (!GMAIL_DOMAINS.has(domain)) return lower
  return `${local.replace(/\+.*/, '').replaceAll('.', '')}@gmail.com`
}

/** Whether two addresses name the same Google account: Gmail's rules for gmail.com and googlemail.com, case-folding elsewhere. */
export function sameGoogleAccount({ a, b }: { readonly a: string; readonly b: string }): boolean {
  return canonicalAddress(a) === canonicalAddress(b)
}

export function createGoogleAuth(deps: GoogleAuthDeps): GoogleAuth {
  const { sql, config, accountId } = deps
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))
  const now = deps.now ?? Date.now
  const pending = new Map<string, Pending>()
  let cached: { token: string; expiresAt: number } | undefined
  let refreshing: Promise<string> | undefined

  const token = async (body: Record<string, string>) => {
    const response = await doFetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...body,
      }),
    }).catch(() => {
      throw new GoogleError(0)
    })
    return { response, body: asJson(await response.json().catch(() => ({}))) }
  }

  const refresh = async (): Promise<string> => {
    const [row] = await sql<{ refresh_token: string; invalid_at: Date | null }[]>`
      SELECT refresh_token, invalid_at FROM google_credentials WHERE account_id = ${accountId}
    `
    if (!row) throw new ReauthRequired('not_connected')
    if (row.invalid_at) throw new ReauthRequired('invalid_grant')
    const { response, body } = await token({
      grant_type: 'refresh_token',
      refresh_token: decryptToken(row.refresh_token, config.tokenKey),
    })
    if (!response.ok) {
      if (response.status === 400 && body['error'] === 'invalid_grant') {
        await sql`UPDATE google_credentials SET invalid_at = now(), updated_at = now() WHERE account_id = ${accountId}`
        cached = undefined
        throw new ReauthRequired('invalid_grant')
      }
      throw new GoogleError(response.status)
    }
    const access = body['access_token']
    const lifetime = typeof body['expires_in'] === 'number' ? body['expires_in'] : 3600
    if (typeof access !== 'string') throw new GoogleError(502)
    cached = { token: access, expiresAt: now() + lifetime * 1000 }
    await sql`UPDATE google_credentials SET last_refresh_at = now() WHERE account_id = ${accountId}`
    return access
  }

  return {
    accountId,
    authorizeUrl() {
      for (const [state, entry] of pending) if (entry.expiresAt <= now()) pending.delete(state)
      // Drop the oldest flow before an unbounded number of them can pile up.
      for (const state of pending.keys()) {
        if (pending.size < MAX_PENDING_STATES) break
        pending.delete(state)
      }
      const state = randomBytes(32).toString('base64url')
      const verifier = randomBytes(48).toString('base64url')
      pending.set(state, { verifier, expiresAt: now() + STATE_TTL_MS })
      const query = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: config.redirectUrl,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'false',
        login_hint: config.account,
        state,
        code_challenge: challengeOf(verifier),
        code_challenge_method: 'S256',
      })
      return `${AUTH_URL}?${query.toString()}`
    },
    async complete({ code, state, error }) {
      const flow = state ? pending.get(state) : undefined
      // A state is good for one return, whatever it brings.
      if (state) pending.delete(state)
      if (!flow || flow.expiresAt <= now()) return { ok: false, reason: 'state' }
      if (error || !code) return { ok: false, reason: 'denied' }
      const { response, body } = await token({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUrl,
        code_verifier: flow.verifier,
      })
      if (!response.ok) return { ok: false, reason: 'exchange' }
      const identity = emailOf(body['id_token'])
      if (!identity?.verified) return { ok: false, reason: 'no_email' }
      if (!sameGoogleAccount({ a: identity.email, b: config.account })) {
        return { ok: false, reason: 'wrong_account' }
      }
      const refreshToken = body['refresh_token']
      if (typeof refreshToken !== 'string' || refreshToken === '') {
        return { ok: false, reason: 'no_refresh_token' }
      }
      const scopes = typeof body['scope'] === 'string' ? body['scope'] : ''
      await sql`
        INSERT INTO google_credentials (account_id, refresh_token, scopes)
        VALUES (${accountId}, ${encryptToken(refreshToken, config.tokenKey)}, ${scopes})
        ON CONFLICT (account_id) DO UPDATE SET refresh_token = EXCLUDED.refresh_token, scopes = EXCLUDED.scopes,
          invalid_at = NULL, updated_at = now()
      `
      const access = body['access_token']
      const lifetime = typeof body['expires_in'] === 'number' ? body['expires_in'] : 3600
      cached =
        typeof access === 'string'
          ? { token: access, expiresAt: now() + lifetime * 1000 }
          : undefined
      return { ok: true }
    },
    async accessToken(options) {
      if (!options?.fresh && cached && cached.expiresAt - EXPIRY_MARGIN_MS > now())
        return cached.token
      refreshing ??= refresh().finally(() => {
        refreshing = undefined
      })
      return refreshing
    },
    async credentialValid() {
      const [row] = await sql<{ ok: boolean }[]>`
        SELECT invalid_at IS NULL AS ok FROM google_credentials WHERE account_id = ${accountId}
      `
      return row?.ok === true
    },
  }
}
