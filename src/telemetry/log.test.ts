import { afterEach, describe, expect, test } from 'bun:test'
import { withSpan } from 'basalt-server/telemetry'
import { log } from './log'
import { recordTelemetry } from '../test/telemetry'

type Method = 'log' | 'warn' | 'error'
const original = { log: console.log, warn: console.warn, error: console.error }

afterEach(() => {
  Object.assign(console, original)
})

/** Replaces the console methods the package writes to; the lines come back as one string per call. */
function captureConsole() {
  const lines: { method: Method; line: string }[] = []
  for (const method of ['log', 'warn', 'error'] as const) {
    console[method] = (line: unknown) => void lines.push({ method, line: String(line) })
  }
  return lines
}

describe('log', () => {
  test('info, warn and error each print one console line and ship one record', () => {
    const lines = captureConsole()
    const capture = recordTelemetry()
    log.info('a', { n: 1 })
    log.warn('b')
    log.error('c', ['INBOX: failed'])
    capture.stop()

    expect(lines.map((l) => [l.method, l.line.split(' ')[0]])).toEqual([
      ['log', 'a'],
      ['warn', 'b'],
      ['error', 'c'],
    ])
    expect(capture.logs.map((r) => [r.body, r.severityText])).toEqual([
      ['a', 'INFO'],
      ['b', 'WARN'],
      ['c', 'ERROR'],
    ])
    expect(capture.logs[0]?.attributes).toMatchObject({ n: 1 })
  })

  test('a non-object meta (an array) is kept under `meta`', () => {
    captureConsole()
    const capture = recordTelemetry()
    log.error('tick', ['INBOX: failed'])
    capture.stop()

    expect(capture.logs[0]?.attributes).toMatchObject({ meta: '["INBOX: failed"]' })
  })

  test('an Error meta ships its type and scrubbed message, never its stack', () => {
    captureConsole()
    const capture = recordTelemetry()
    log.error('boom', new Error('no route to guest@example.com'))
    capture.stop()

    const attributes = capture.logs[0]?.attributes
    expect(attributes).toMatchObject({
      'exception.type': 'Error',
      'exception.message': 'no route to [redacted-email]',
    })
    expect(attributes).not.toHaveProperty('exception.stacktrace')
    expect(JSON.stringify(capture.logs)).not.toContain('guest@example.com')
  })

  test('event ships a record and no console line', () => {
    const lines = captureConsole()
    const capture = recordTelemetry()
    log.event('send.result', { template: 'fpp-sender', status: 'sent' })
    capture.stop()

    expect(lines).toEqual([])
    expect(capture.logs[0]?.body).toBe('send.result')
    expect(capture.logs[0]?.severityText).toBe('INFO')
  })

  test('records inside a span carry its trace and span id', async () => {
    captureConsole()
    const capture = recordTelemetry()
    let ids = { traceId: '', spanId: '' }
    await withSpan('job', {}, async (span) => {
      const { traceId, spanId } = span.spanContext()
      ids = { traceId, spanId }
      log.info('inside')
      log.event('e')
    })
    capture.stop()

    for (const record of capture.logs) {
      expect(record.traceId).toBe(ids.traceId)
      expect(record.spanId).toBe(ids.spanId)
    }
    expect(capture.logs).toHaveLength(2)
  })

  test('addresses and sensitive fields never reach the record, the console line is untouched', () => {
    const lines = captureConsole()
    const capture = recordTelemetry()
    log.error('Email sent failed', {
      to: 'guest@example.com',
      subject: '[redacted]',
      reason: 'no route to guest@example.com',
    })
    capture.stop()

    expect(JSON.stringify(lines)).toContain('guest@example.com')
    expect(JSON.stringify(capture.logs)).not.toContain('guest@example.com')
    expect(capture.logs[0]?.attributes).not.toHaveProperty('to')
  })
})
