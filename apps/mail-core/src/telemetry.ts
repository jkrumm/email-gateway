/** What this app says about itself to the telemetry bootstrap. */
import { hostname } from 'node:os'
import { startTelemetry, type Telemetry } from 'basalt-server/telemetry'
import type { Env } from './env.ts'

/** OTEL_EXPORTER_OTLP_HEADERS: `name=value` pairs separated by commas, values percent-encoded. */
export function parseOtlpHeaders(value: string | undefined): Record<string, string> | undefined {
  if (!value) return undefined
  const pairs = value
    .split(',')
    .map((pair) => pair.split('='))
    .filter(
      (parts): parts is [string, string] =>
        parts.length === 2 && parts[0] !== '' && parts[1] !== undefined,
    )
  return Object.fromEntries(
    pairs.map(([name, raw]) => [name.trim(), decodeURIComponent(raw.trim())]),
  )
}

export function startAppTelemetry(env: Env): Telemetry {
  return startTelemetry({
    serviceName: 'mail-core',
    namespace: 'email-gateway',
    appEnv: env.appEnv,
    gitSha: env.version,
    hostName: env.hostLabel ?? hostname(),
    endpoint: env.otlpEndpoint,
    headers: parseOtlpHeaders(env.otlpHeaders),
  })
}
