import {
  startTelemetry,
  type LogRecordProcessor,
  type TelemetryOptions,
} from 'basalt-server/telemetry'
import { redactAttributes, scrubText } from './otel-format'

// This service's privacy rule for log records, run by basalt-server before the log exporter: sensitive attribute
// names are dropped and address-shaped text is scrubbed from the body and every attribute, whoever emitted the record.
// Spans are redacted where they are built (otel.ts).

const redactLogRecords: LogRecordProcessor = {
  onEmit(record) {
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
export const logRecordProcessors: readonly LogRecordProcessor[] = [redactLogRecords]

/** basalt-server's `startTelemetry` with the redaction always on. */
export function startRedactedTelemetry(options: Omit<TelemetryOptions, 'logRecordProcessors'>) {
  return startTelemetry({ ...options, logRecordProcessors })
}
