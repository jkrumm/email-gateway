import { recordingTelemetry, type RecordingTelemetry } from 'basalt-server/test'
import { logRecordProcessors, spanProcessors } from '../telemetry/start'

let open: RecordingTelemetry | undefined

/**
 * A fresh `recordingTelemetry`. One recording runs at a time, so this stops the one before it: a test that failed
 * ahead of its `stop()` must not fail the next.
 */
export function recordTelemetry(): RecordingTelemetry {
  open?.stop()
  open = recordingTelemetry({ spanProcessors, logRecordProcessors })
  return open
}
