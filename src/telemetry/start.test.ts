import { describe, expect, test } from 'bun:test'
import { logs } from 'basalt-server/telemetry'
import { recordTelemetry } from '../test/telemetry'

// `recordTelemetry` runs the server's own `logRecordProcessors`. The record is emitted through the API directly, so
// nothing but the processor can have redacted it.
describe('the log record processor', () => {
  test('redacts an address in the body and the attributes and drops sensitive keys', () => {
    const capture = recordTelemetry()
    logs.getLogger('test').emit({
      body: 'bounce for guest@example.com',
      attributes: {
        note: 'ping other@example.com',
        nested: { list: ['third@example.com'] },
        subject: '482913 is your code',
        attempts: 2,
      },
    })
    capture.stop()

    expect(capture.logs[0]?.body).toBe('bounce for [redacted-email]')
    expect(capture.logs[0]?.attributes).toEqual({
      note: 'ping [redacted-email]',
      nested: '{"list":["[redacted-email]"]}',
      attempts: 2,
    })
  })

  test('redacts a structured body', () => {
    const capture = recordTelemetry()
    logs.getLogger('test').emit({ body: { to: 'guest@example.com' } })
    capture.stop()

    expect(capture.logs[0]?.body).toBe('{"to":"[redacted-email]"}')
  })
})
