/**
 * RFC 8058 one-click unsubscribe: one POST to the https URL a List-Unsubscribe header names, `List-Unsubscribe=One-Click`
 * in the body. Nothing is ever mailed: a mailto target is listed in the report and left to the owner. The URL comes from
 * a message anyone could have sent, so it is held to a public https host before a request leaves the host.
 */
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export type UnsubscribeResult = { readonly ok: boolean; readonly status: string }
export type Unsubscribe = (header: string) => Promise<UnsubscribeResult>

const TIMEOUT_MS = 15_000

/** The first https target of a List-Unsubscribe header, when it is one a public host could serve. */
export function oneClickUrl(header: string): URL | undefined {
  for (const match of header.matchAll(/<([^>]+)>/g)) {
    const raw = match[1]?.trim() ?? ''
    if (!/^https:\/\//i.test(raw)) continue
    const url = URL.canParse(raw) ? new URL(raw) : undefined
    if (!url || url.username !== '' || url.password !== '') continue
    if (url.port !== '' && url.port !== '443') continue
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (isIP(host) !== 0 || !host.includes('.') || host === 'localhost') continue
    return url
  }
  return undefined
}

/** An IPv4-mapped IPv6 address in either spelling (::ffff:10.0.0.1 or ::ffff:a00:1) as its dotted IPv4. */
function mappedV4(address: string): string | undefined {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1]
  if (dotted) return dotted
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address)
  if (!hex) return undefined
  const high = Number.parseInt(hex[1] ?? '0', 16)
  const low = Number.parseInt(hex[2] ?? '0', 16)
  return [high >> 8, high & 255, low >> 8, low & 255].join('.')
}

/**
 * Private, loopback, link-local, carrier-grade (the tailnet) and other non-public IPv4 and IPv6 addresses, the
 * translation prefixes (NAT64 64:ff9b::/96, 6to4 2002::/16) included. The name is resolved here and again by fetch; a
 * rebinding answer cannot complete the TLS handshake for the sender's own host name, which is why the connection is not
 * pinned.
 */
export function isPrivateAddress(address: string): boolean {
  const value = mappedV4(address) ?? address
  if (isIP(value) === 4) {
    const [a = 0, b = 0] = value.split('.').map(Number)
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0)
    )
  }
  const lower = value.toLowerCase()
  return (
    lower === '::' ||
    lower === '::1' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('64:ff9b:') ||
    lower.startsWith('2002:') ||
    /^fe[89ab]/.test(lower)
  )
}

export type UnsubscribeDeps = {
  readonly fetch?: typeof fetch
  readonly resolve?: (host: string) => Promise<readonly string[]>
}

const resolveHost = async (host: string) =>
  (await lookup(host, { all: true })).map((entry) => entry.address)

export function createUnsubscribe(deps: UnsubscribeDeps = {}): Unsubscribe {
  const send = deps.fetch ?? fetch
  const resolve = deps.resolve ?? resolveHost
  return async (header) => {
    const url = oneClickUrl(header)
    if (!url) return { ok: false, status: 'no_https_target' }
    try {
      const addresses = await resolve(url.hostname)
      if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        return { ok: false, status: 'blocked_address' }
      }
      const response = await send(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'List-Unsubscribe=One-Click',
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const ok = response.status >= 200 && response.status < 300
      return { ok, status: ok ? 'sent' : `http_${response.status}` }
    } catch {
      return { ok: false, status: 'request_failed' }
    }
  }
}
