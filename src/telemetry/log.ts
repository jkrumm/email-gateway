import { createLog } from 'basalt-server/telemetry'
import { emitOtelLog, SCOPE } from './otel'
import type { LogSeverity } from './otel-format'

export interface Logger {
  /** One console line and one log record. */
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
  /**
   * A queryable structured event (the stand-in for metrics): a stable `name` and
   * low-cardinality attributes, shipped as a log record only — no console line.
   * Never pass an address, subject, body, auth code or message id.
   */
  event(name: string, attributes?: Record<string, unknown>, severity?: LogSeverity): void
}

// An Error becomes the `error` attribute (the package turns it into exception.*), an object is the
// fields, anything else is kept under `meta`.
function fieldsFrom(meta: unknown): Record<string, unknown> {
  if (meta === undefined) return {}
  if (meta instanceof Error) return { error: meta }
  if (typeof meta === 'object' && meta !== null && !Array.isArray(meta)) {
    return meta as Record<string, unknown>
  }
  return { meta }
}

const logger = createLog({ scope: SCOPE })

export const log: Logger = {
  info: (message, meta) => logger.info(message, fieldsFrom(meta)),
  warn: (message, meta) => logger.warn(message, fieldsFrom(meta)),
  error: (message, meta) => logger.error(message, fieldsFrom(meta)),
  event: (name, attributes = {}, severity) => emitOtelLog(name, attributes, severity),
}
