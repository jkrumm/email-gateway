import { describe, expect, test } from 'bun:test'
import type { LanguageModelUsage } from 'ai'
import { SpanKind, SpanStatusCode } from 'basalt-server/telemetry'
import { recordTelemetry } from '../test/telemetry'
import { tokensFromUsage, traceLlmCall } from './llm-call'

describe('tokensFromUsage', () => {
  test('input tokens are the uncached part', () => {
    const usage = {
      inputTokens: 150,
      inputTokenDetails: {
        noCacheTokens: 100,
        cacheReadTokens: 50,
        cacheWriteTokens: undefined,
      },
      outputTokens: 20,
      outputTokenDetails: { textTokens: 15, reasoningTokens: 5 },
      totalTokens: 170,
    } satisfies LanguageModelUsage
    expect(tokensFromUsage(usage)).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
    })
    expect(
      tokensFromUsage({
        ...usage,
        inputTokenDetails: {
          noCacheTokens: undefined,
          cacheReadTokens: 50,
          cacheWriteTokens: undefined,
        },
      }).inputTokens,
    ).toBe(100)
  })
})

describe('traceLlmCall', () => {
  test('a call is an llm.<lane> client span plus an llm.call event, without prompt or output', async () => {
    const capture = recordTelemetry()
    const result = await traceLlmCall({
      subTool: 'spam-classify',
      model: 'gpt-6-luna',
      run: async () => ({
        text: 'SECRET-OUTPUT',
        usage: {
          inputTokens: 10,
          outputTokens: 4,
          inputTokenDetails: {},
          outputTokenDetails: {},
        } as never,
      }),
    })
    capture.stop()

    expect(result.text).toBe('SECRET-OUTPUT')
    const [span] = capture.spans
    expect(span?.name).toBe('llm.classify')
    expect(span?.kind).toBe(SpanKind.CLIENT)
    expect(span?.attributes).toMatchObject({ 'llm.model': 'gpt-6-luna' })
    expect(span?.attributes).toMatchObject({ outcome: 'ok' })
    expect(span?.attributes).toMatchObject({ 'llm.input_tokens': 10 })
    const event = capture.logs.find((l) => l.body === 'llm.call')
    expect(event?.attributes).toMatchObject({ lane: 'classify' })
    expect(JSON.stringify([capture.spans, capture.logs])).not.toContain('SECRET-OUTPUT')
  })

  test('a failure is an error span carrying only the error name, and rethrows', async () => {
    const capture = recordTelemetry()
    await expect(
      traceLlmCall({
        subTool: 'decision-submission',
        model: 'm',
        run: async () => {
          throw new TypeError('prompt echoed: hello@example.com')
        },
      }),
    ).rejects.toThrow(TypeError)
    capture.stop()

    expect(capture.spans[0]?.name).toBe('llm.jev')
    expect(capture.spans[0]?.status).toEqual({ code: SpanStatusCode.ERROR })
    expect(capture.spans[0]?.attributes['error.type']).toBe('TypeError')
    expect(capture.spans[0]?.events).toEqual([])
    expect(JSON.stringify(capture.spans)).not.toContain('hello@example.com')
    expect(capture.logs.find((l) => l.body === 'llm.call')?.severityText).toBe('WARN')
  })
})
