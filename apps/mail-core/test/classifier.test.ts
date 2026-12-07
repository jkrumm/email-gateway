/** What each model wire puts on the network, and that both read the answer back into the same verdict. */
import { expect, test } from 'bun:test'
import { createLlmClassifier } from '../src/classify/model.ts'
import type { LlmConfig } from '../src/env.ts'

const verdict = {
  category: 'invoice',
  priority: 'normal',
  actionRequired: false,
  summary: 'An example invoice.',
  suggestedAction: null,
  language: 'en',
  facts: [{ label: 'amount', value: '10 EUR' }],
}

const email = {
  direction: 'inbound' as const,
  fromAddress: 'sender@example.com',
  toAddresses: ['owner@example.com'],
  subject: 'Example',
  text: 'An example body.',
  html: null,
}

const config: LlmConfig = {
  wire: 'openai-compatible',
  effort: 'low',
  baseUrl: 'https://llm.example.com/v1',
  apiKey: 'door-token',
  model: 'claude-haiku-5-5',
  concurrency: 1,
}

type Body = {
  model?: string
  max_tokens?: number
  thinking?: unknown
  output_config?: { effort?: string; format?: { type: string } }
  response_format?: { type: string }
}

type Sent = { url: string; headers: Headers; body: Body }

/** A provider that records the request and answers it with `reply`. */
function recorder(reply: unknown) {
  const sent: Sent[] = []
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    sent.push({
      url: String(input instanceof Request ? input.url : input),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)) as Body,
    })
    return Response.json(reply)
  }
  return { sent, fetch }
}

const chatReply = (answer: unknown) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 0,
  model: 'm',
  choices: [
    {
      index: 0,
      finish_reason: 'stop',
      message: { role: 'assistant', content: JSON.stringify(answer) },
    },
  ],
  usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
})

const messagesReply = (answer: unknown) => ({
  id: 'msg_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-haiku-5-5',
  content: [{ type: 'text', text: JSON.stringify(answer) }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 11, output_tokens: 7 },
})

const anthropic: LlmConfig = {
  ...config,
  wire: 'anthropic',
  baseUrl: 'https://llm.example.com/anthropic/',
}

test('the openai-compatible wire sends chat completions with the schema and a bearer key', async () => {
  const { sent, fetch } = recorder(chatReply(verdict))
  const result = await createLlmClassifier(config, { fetch }).classify(email)
  expect(result).toMatchObject({
    ...verdict,
    model: config.model,
    usage: { inputTokens: 11, outputTokens: 7 },
  })
  const [request] = sent
  expect(request?.url).toBe('https://llm.example.com/v1/chat/completions')
  expect(request?.headers.get('authorization')).toBe('Bearer door-token')
  expect(request?.headers.get('x-agw-purpose')).toBeNull()
  expect(request?.body.response_format?.type).toBe('json_schema')
  expect(request?.body).not.toHaveProperty('thinking')
  expect(request?.body).not.toHaveProperty('output_config')
  expect(request?.body).not.toHaveProperty('reasoning_effort')
})

test('the anthropic wire sends Messages to the gateway with the door token, the purpose and the effort', async () => {
  const { sent, fetch } = recorder(messagesReply(verdict))
  const result = await createLlmClassifier(anthropic, { fetch }).classify(email)
  expect(result).toMatchObject({
    ...verdict,
    model: anthropic.model,
    usage: { inputTokens: 11, outputTokens: 7 },
  })
  const [request] = sent
  expect(request?.url).toBe('https://llm.example.com/anthropic/v1/messages')
  expect(request?.headers.get('x-api-key')).toBe('door-token')
  expect(request?.headers.get('x-agw-purpose')).toBe('mail-classify')
  expect(request?.body.model).toBe('claude-haiku-5-5')
  expect(request?.body.thinking).toEqual({ type: 'adaptive' })
  expect(request?.body.output_config?.effort).toBe('low')
  expect(request?.body.output_config?.format?.type).toBe('json_schema')
  expect(request?.body.max_tokens).toBe(32_000)
  expect(request?.body).not.toHaveProperty('tools')
})

test('an answer over the limits is cut on the anthropic wire, where the decoder enforces none', async () => {
  const long = {
    ...verdict,
    summary: 'x'.repeat(400),
    facts: Array.from({ length: 12 }, (_, i) => ({ label: `fact ${i}`, value: 'v' })),
  }
  const { sent, fetch } = recorder(messagesReply(long))
  const result = await createLlmClassifier(anthropic, { fetch }).classify(email)
  expect(result.summary).toHaveLength(280)
  expect(result.facts).toHaveLength(8)
  expect(JSON.stringify(sent[0]?.body.output_config)).toContain('max length: 280.')
})

test('effort none turns thinking off and names no effort', async () => {
  const { sent, fetch } = recorder(messagesReply(verdict))
  await createLlmClassifier({ ...anthropic, effort: 'none' }, { fetch }).classify(email)
  expect(sent[0]?.body.thinking).toEqual({ type: 'disabled' })
  expect(sent[0]?.body.output_config).not.toHaveProperty('effort')
})

test('topic filing goes over the same wire with the same settings', async () => {
  const { sent, fetch } = recorder(
    messagesReply({ topic: null, title: 'Example matter', summary: 'It was opened.' }),
  )
  const choice = await createLlmClassifier(
    { ...anthropic, effort: 'medium' },
    { fetch },
  ).assignTopic({
    message: {
      fromAddress: 'sender@example.com',
      subject: 'Example',
      date: '2026-01-01T00:00:00.000Z',
      category: 'invoice',
      summary: 'An example invoice.',
    },
    candidates: [],
    assigned: null,
  })
  expect(choice).toMatchObject({ candidate: null, title: 'Example matter' })
  expect(sent[0]?.headers.get('x-agw-purpose')).toBe('mail-classify')
  expect(sent[0]?.body.output_config?.effort).toBe('medium')
})
