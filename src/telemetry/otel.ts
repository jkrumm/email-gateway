import {
  context,
  createLog,
  SpanStatusCode,
  startRootSpan,
  trace,
  type Attributes,
  type Span,
} from 'basalt-server/telemetry'
import { errorName, severityFor, toAttributes, type LogSeverity } from './otel-format'

// What this server adds to basalt-server/telemetry's API: the job root span and the log record. Other spans are the
// package's `withSpan` or the tracer's own. Redaction is the processors in start.ts. Without a registered provider
// (dev) nothing is recorded. Counters travel as named structured log events (log.ts's `event`): the dashboards and
// alerts are ClickStack tiles over spans and logs.

export const SCOPE = 'email-gateway'

/**
 * Derive a 32-hex OTel trace id from a job id when it is UUID-shaped (dashes stripped), so a
 * job's trace joins its `jobs` row on a value that already exists. Any other id gets a fresh
 * random trace id.
 */
export function traceIdFromJobId(jobId: string): string {
  const hex = jobId.replace(/-/g, '').toLowerCase()
  return /^(?!0{32})[0-9a-f]{32}$/.test(hex) ? hex : crypto.randomUUID().replace(/-/g, '')
}

/**
 * Run `fn` inside a new ROOT span with an explicit trace id (see `traceIdFromJobId`), active for
 * the spans and logs below it. A throw marks it failed by the error's type only and is rethrown.
 */
export function withRootSpan<T>(
  { traceId, name, attrs = {} }: { traceId: string; name: string; attrs?: Attributes },
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const span = startRootSpan(trace.getTracer(SCOPE), name, { traceId, attributes: attrs })
  return context.with(trace.setSpan(context.active(), span), async () => {
    try {
      return await fn(span)
    } catch (error) {
      span.setAttribute('error.type', errorName(error))
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw error
    } finally {
      span.end()
    }
  })
}

// Record only, no console line: the line is the caller's. Emits in the context active at the call.
const otelLog = createLog({ scope: SCOPE, console: false })

/**
 * Emits one log record, linked to the active span so the line is reachable from its trace.
 * `body` is the event name or log message, the fields travel as attributes. Severity is
 * classified from the name/fields unless the caller states it. Never throws and never blocks.
 */
export function emitOtelLog(
  body: string,
  fields: Record<string, unknown>,
  severity: LogSeverity = severityFor(body, fields),
): void {
  try {
    // The SDK drops an Error before any processor sees it, so fields are mapped here.
    otelLog[severity](body, toAttributes(fields))
  } catch (err) {
    console.warn('[otel] failed to emit log record:', err)
  }
}
