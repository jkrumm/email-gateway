import { describe, expect, test } from 'bun:test'
import { SeverityNumber, SpanStatusCode, withSpan } from 'basalt-server/telemetry'
import type { RecordedSpan } from 'basalt-server/test'
import { recordTelemetry } from '../test/telemetry'
import { emitOtelLog, traceIdFromJobId, withRootSpan } from './otel'

// Spans and logs are observed through basalt-server's recording providers: what the real code path emits.

function byName(records: readonly RecordedSpan[], name: string): RecordedSpan {
  const found = records.find((r) => r.name === name)
  if (!found) {
    throw new Error(`no span named ${name} in [${records.map((r) => r.name).join(', ')}]`)
  }
  return found
}

describe('traceIdFromJobId', () => {
  test('returns the dash-stripped UUID as 32 lowercase hex', () => {
    expect(traceIdFromJobId('0189D4F1-2A3B-4C5D-8E9F-A0B1C2D3E4F5')).toBe(
      '0189d4f12a3b4c5d8e9fa0b1c2d3e4f5',
    )
  })

  test('falls back to a fresh random trace id for a non-UUID job id', () => {
    const a = traceIdFromJobId('job-17')
    const b = traceIdFromJobId('job-17')
    expect(a).toMatch(/^[0-9a-f]{32}$/)
    expect(b).toMatch(/^[0-9a-f]{32}$/)
    expect(a).not.toBe(b)
  })
})

describe('span context propagation', () => {
  test('parents a nested withSpan to its root and keeps the root trace id', async () => {
    const capture = recordTelemetry()
    const traceId = traceIdFromJobId('0189d4f1-2a3b-4c5d-8e9f-a0b1c2d3e4f5')
    let rootSpanId = ''
    await withRootSpan({ traceId, name: 'job.x' }, async (root) => {
      rootSpanId = root.spanContext().spanId
      await withSpan('child', {}, async () => {})
    })
    capture.stop()

    const child = byName(capture.spans, 'child')
    expect(child.traceId).toBe(traceId)
    expect(child.parentSpanId).toBe(rootSpanId)
    expect(byName(capture.spans, 'job.x').parentSpanId).toBeUndefined()
  })

  test('a root span is a root even when started inside another span', async () => {
    const capture = recordTelemetry()
    await withSpan('outer', {}, async () => {
      await withRootSpan({ traceId: traceIdFromJobId('-'), name: 'job.inner' }, async () => {})
    })
    capture.stop()

    expect(byName(capture.spans, 'job.inner').parentSpanId).toBeUndefined()
  })

  test('parents concurrent siblings to the root, not to each other', async () => {
    const capture = recordTelemetry()
    let rootSpanId = ''
    await withRootSpan({ traceId: traceIdFromJobId('-'), name: 'job.x' }, async (root) => {
      rootSpanId = root.spanContext().spanId
      await Promise.all([withSpan('a', {}, async () => {}), withSpan('b', {}, async () => {})])
    })
    capture.stop()

    const a = byName(capture.spans, 'a')
    const b = byName(capture.spans, 'b')
    expect(a.parentSpanId).toBe(rootSpanId)
    expect(b.parentSpanId).toBe(rootSpanId)
    expect(a.spanId).not.toBe(b.spanId)
  })
})

describe('withRootSpan', () => {
  test('a throw marks the span errored by type only and re-throws', async () => {
    const capture = recordTelemetry()
    await expect(
      withRootSpan({ traceId: traceIdFromJobId('-'), name: 'boom' }, async () => {
        throw new TypeError('kaboom')
      }),
    ).rejects.toThrow('kaboom')
    capture.stop()

    const span = byName(capture.spans, 'boom')
    expect(span.status).toEqual({ code: SpanStatusCode.ERROR })
    expect(span.attributes['error.type']).toBe('TypeError')
    expect(span.events).toEqual([])
    expect(JSON.stringify(capture.spans)).not.toContain('kaboom')
  })

  test('a status the callback set itself is kept on return', async () => {
    const capture = recordTelemetry()
    await withRootSpan({ traceId: traceIdFromJobId('-'), name: 'custom' }, async (span) => {
      span.setStatus({ code: SpanStatusCode.ERROR })
    })
    capture.stop()

    expect(byName(capture.spans, 'custom').status.code).toBe(SpanStatusCode.ERROR)
  })

  test('leaves the status unset when nothing set one', async () => {
    const capture = recordTelemetry()
    await withRootSpan({ traceId: traceIdFromJobId('-'), name: 'fine' }, async () => {})
    capture.stop()

    expect(byName(capture.spans, 'fine').status.code).toBe(SpanStatusCode.UNSET)
  })
})

describe('redaction', () => {
  test('sensitive attribute keys never reach a span record', async () => {
    const capture = recordTelemetry()
    await withSpan(
      'ses.send',
      {
        attributes: {
          'email.template': 'shutterflow-code',
          to: 'guest@example.com',
          code: '482913',
        },
      },
      async () => {},
    )
    capture.stop()

    const json = JSON.stringify(capture.spans)
    expect(json).toContain('shutterflow-code')
    expect(json).not.toContain('guest@example.com')
    expect(json).not.toContain('482913')
  })

  test("an error's message and stack never reach a span", async () => {
    const capture = recordTelemetry()
    await withSpan('fail', {}, async () => {
      throw new TypeError('subject 482913 for guest@example.com rejected')
    }).catch(() => {})
    capture.stop()

    const json = JSON.stringify(capture.spans)
    expect(json).not.toContain('482913')
    expect(json).not.toContain('guest@example.com')
    expect(json).not.toContain('stacktrace')
    expect(byName(capture.spans, 'fail').attributes['error.type']).toBe('TypeError')
  })

  test('log bodies and attributes are scrubbed too', () => {
    const capture = recordTelemetry()
    emitOtelLog('bounce for guest@example.com', {
      note: 'ping other@example.com',
      subject: '482913 is your code',
    })
    capture.stop()

    const json = JSON.stringify(capture.logs)
    expect(json).not.toContain('example.com')
    expect(json).not.toContain('482913')
  })
})

describe('emitOtelLog', () => {
  test('maps the event name to the body and classifies severity', () => {
    const capture = recordTelemetry()
    emitOtelLog('job.failed', { kind: 'send' })
    capture.stop()

    const [record] = capture.logs
    expect(record?.body).toBe('job.failed')
    expect(record?.severityText).toBe('ERROR')
    expect(record?.severityNumber).toBe(SeverityNumber.ERROR)
    expect(record?.attributes).toMatchObject({ kind: 'send' })
  })

  test('an explicit severity wins over the name', () => {
    const capture = recordTelemetry()
    emitOtelLog('ses.event', {}, 'warn')
    capture.stop()

    expect(capture.logs[0]?.severityText).toBe('WARN')
    expect(capture.logs[0]?.severityNumber).toBe(SeverityNumber.WARN)
  })

  test('stamps the active span ids inside a span and none outside one', async () => {
    const capture = recordTelemetry()
    let ids = { traceId: '', spanId: '' }
    await withSpan('job', {}, async (span) => {
      const { traceId, spanId } = span.spanContext()
      ids = { traceId, spanId }
      emitOtelLog('inside', {})
    })
    emitOtelLog('outside', {})
    capture.stop()

    const inside = capture.logs.find((r) => r.body === 'inside')
    expect(inside?.traceId).toBe(ids.traceId)
    expect(inside?.spanId).toBe(ids.spanId)
    const outside = capture.logs.find((r) => r.body === 'outside')
    expect(outside?.traceId).toBeUndefined()
  })
})
