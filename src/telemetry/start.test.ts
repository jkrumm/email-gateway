import { describe, expect, test } from 'bun:test'
import { logs, SpanStatusCode, withSpan } from 'basalt-server/telemetry'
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

// The spans are made with the package's `withSpan`, so nothing but the processor can have redacted them.
describe('the span processor', () => {
  test('drops sensitive keys and scrubs address-shaped text from span attributes', async () => {
    const capture = recordTelemetry()
    await withSpan(
      'test.span',
      {
        attributes: {
          to: 'guest@example.com',
          code: '482913',
          note: 'ping other@example.com',
          attempts: 2,
        },
      },
      () => {},
    )
    capture.stop()

    expect(capture.spans[0]?.attributes).toEqual({ note: 'ping [redacted-email]', attempts: 2 })
  })

  test('a call site that records the exception or a status message ships no mail content', async () => {
    const capture = recordTelemetry()
    await withSpan('test.throws', {}, () => {
      throw new TypeError('482913 is your code, guest@example.com')
    }).catch(() => {})
    await withSpan('test.message', {}, (span) => {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'no route to guest@example.com' })
    })
    capture.stop()

    const [thrown, described] = capture.spans
    expect(thrown?.events.map((e) => e.attributes)).toEqual([{ 'exception.type': 'TypeError' }])
    expect(described?.status.message).toBe('no route to [redacted-email]')
    const json = JSON.stringify(capture.spans)
    expect(json).not.toContain('482913')
    expect(json).not.toContain('guest@example.com')
  })
})
