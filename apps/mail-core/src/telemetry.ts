/** What this app says about itself to the telemetry bootstrap. */
import { hostname } from 'node:os'
import { parseOtlpHeaders, startTelemetry, type Telemetry } from 'basalt-server/telemetry'
import type { Env } from './env.ts'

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
