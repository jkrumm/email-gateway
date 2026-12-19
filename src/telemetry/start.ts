import {
  startTelemetry,
  type LogRecordProcessor,
  type SpanProcessor,
  type TelemetryOptions,
} from 'basalt-server/telemetry'
import { redactAttributes, scrubText } from './otel-format'

// This service's privacy rule for telemetry, run by basalt-server before the exporters: sensitive attribute names are
// dropped and address-shaped text is scrubbed, whoever made the span or emitted the record, so a call site that gets
// it wrong still cannot ship mail content.
//
// Not used, on purpose: the AI SDK's own `experimental_telemetry`, which records prompts and outputs — mail content
// must never reach a span.

// In place: a processor hands on the object the exporter reads.
function redactInPlace(attributes: Record<string, unknown>): void {
  const clean = redactAttributes(attributes)
  for (const key of Object.keys(attributes)) {
    if (clean[key] === undefined) delete attributes[key]
    else attributes[key] = clean[key]
  }
}

// `onEnding` is the last point a span can still be changed. A recorded exception keeps its type only: its message and
// stack can echo the mail being handled.
const redactSpans: SpanProcessor = {
  onStart: () => {},
  onEnding(span) {
    redactInPlace(span.attributes)
    if (span.status.message !== undefined) span.status.message = scrubText(span.status.message)
    for (const { attributes } of span.events) {
      if (!attributes) continue
      delete attributes['exception.message']
      delete attributes['exception.stacktrace']
      redactInPlace(attributes)
    }
  },
  onEnd: () => {},
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
}

// The package's logger puts an Error's `exception.message` and `exception.stacktrace` on the record: the message
// is scrubbed like any attribute, the stack (it can echo the mail being handled) never ships.
const redactLogRecords: LogRecordProcessor = {
  onEmit(record) {
    delete record.attributes['exception.stacktrace']
    const { body } = record
    if (body !== undefined && body !== null) {
      record.setBody(scrubText(typeof body === 'string' ? body : JSON.stringify(body)))
    }
    const clean = redactAttributes(record.attributes)
    for (const key of Object.keys(record.attributes)) {
      const value = clean[key]
      if (value === undefined) delete record.attributes[key]
      else record.setAttribute(key, value)
    }
  },
  forceFlush: () => Promise.resolve(),
  shutdown: () => Promise.resolve(),
}

/** What the server and the test recorder both run. */
export const spanProcessors: readonly SpanProcessor[] = [redactSpans]
export const logRecordProcessors: readonly LogRecordProcessor[] = [redactLogRecords]

/** basalt-server's `startTelemetry` with the redaction always on. */
export function startRedactedTelemetry(
  options: Omit<TelemetryOptions, 'spanProcessors' | 'logRecordProcessors'>,
) {
  return startTelemetry({ ...options, spanProcessors, logRecordProcessors })
}
