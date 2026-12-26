import { describe, expect, test } from 'bun:test'
import { withSpan } from 'basalt-server/telemetry'
import { emitOtelLog } from './otel'
import { startRedactedTelemetry } from './start'

// What leaves the process: the real providers of basalt-server, a collector that is a local listener. The redaction
// tests in start.test.ts read recorded spans and logs; this one reads the bytes the exporters send.
describe('the OTLP wire', () => {
  test('carries the span, the log and the resource, and none of the redacted text', async () => {
    const received = new Map<string, Uint8Array>()
    const collector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        received.set(new URL(request.url).pathname, await request.bytes())
        return new Response(null, { status: 200 })
      },
    })
    const telemetry = startRedactedTelemetry({
      serviceName: 'email-gateway',
      namespace: 'email-gateway',
      appEnv: 'dev',
      hostName: 'test-host',
      endpoint: `http://127.0.0.1:${collector.port}`,
    })
    try {
      await withSpan(
        'ses.send',
        {
          attributes: {
            'email.template': 'shutterflow-code',
            to: 'guest@example.com',
            code: '482913',
          },
        },
        async () => {
          emitOtelLog('send.result', { status: 'sent', note: 'ping guest@example.com' })
        },
      )
    } finally {
      await telemetry.shutdown()
      await collector.stop(true)
    }

    const text = (path: string) => new TextDecoder('latin1').decode(received.get(path))
    const traces = text('/v1/traces')
    const logs = text('/v1/logs')
    for (const body of [traces, logs]) {
      expect(body).toContain('email-gateway')
      expect(body).toContain('deployment.environment.name')
      expect(body).not.toContain('guest@example.com')
      expect(body).not.toContain('482913')
    }
    expect(traces).toContain('ses.send')
    expect(traces).toContain('shutterflow-code')
    expect(logs).toContain('send.result')
    expect(logs).toContain('[redacted-email]')
  })
})
