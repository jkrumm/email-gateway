/**
 * The two model calls the core makes, behind a port: classify one message, file one message into a topic. The prompts
 * and schemas are the VPS app's own (src/enrich/enrich-prompt.ts, src/llm/assign-topic-prompt.ts), shared so both
 * processes judge mail the same way. Each call runs with no tools: a hostile mail can at most mislabel itself.
 * Two wires reach the model (LLM_WIRE): OpenAI chat completions, and Anthropic Messages through the inference gateway.
 */
import { createAnthropic, type AnthropicLanguageModelOptions } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, Output } from 'ai'
import { z } from 'zod'
import {
  enrichmentSchema,
  enrichPrompt,
  SYSTEM_PROMPT,
  type EmailForEnrichment,
} from '../../../../src/enrich/enrich-prompt.ts'
import {
  assignmentSchema,
  resolveAssignment,
  TOPIC_SYSTEM_PROMPT,
  topicPrompt,
  type TopicCandidate,
  type TopicMessageInput,
} from '../../../../src/llm/assign-topic-prompt.ts'
import type { LlmConfig } from '../env.ts'

export type Classification = {
  readonly category: string
  readonly priority: string
  readonly actionRequired: boolean
  readonly summary: string
  readonly suggestedAction: string | null
  readonly language: string
  readonly facts: readonly { label: string; value: string }[]
  readonly model: string
  /** What the provider reported for the call, when it reported anything. */
  readonly usage?: Usage | undefined
}

export type Usage = { readonly inputTokens: number; readonly outputTokens: number }

export type TopicChoice = {
  readonly candidate: number | null
  readonly title: string
  readonly summary: string
  readonly usage?: Usage | undefined
}

export interface Classifier {
  classify(email: EmailForEnrichment): Promise<Classification>
  assignTopic(input: {
    message: TopicMessageInput
    candidates: TopicCandidate[]
    assigned: number | null
  }): Promise<TopicChoice>
}

/** A hang guard, not a budget (rules: a single model request gets at least 30 minutes). */
const HANG_GUARD_MS = 30 * 60_000

function usageOf(usage: {
  inputTokens?: number | undefined
  outputTokens?: number | undefined
}): Usage | undefined {
  return usage.inputTokens === undefined && usage.outputTokens === undefined
    ? undefined
    : { inputTokens: usage.inputTokens ?? 0, outputTokens: usage.outputTokens ?? 0 }
}

type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

const MAX_SUMMARY_LENGTH = 280
const MAX_FACTS = 8

/**
 * Anthropic's decoder enforces no length or item limit, so on that wire one long summary would fail the message on every
 * retry. The limits travel as descriptions (where the provider would have put them) and the answer is cut to them.
 */
const uncappedEnrichmentSchema = enrichmentSchema.extend({
  summary: z.string().describe(`max length: ${MAX_SUMMARY_LENGTH}.`),
  facts: z
    .array(z.object({ label: z.string(), value: z.string() }))
    .describe(`max items: ${MAX_FACTS}.`),
})

/** Room for thinking and the answer on the Anthropic wire; the model's own ceiling is far above what a verdict takes. */
const ANTHROPIC_MAX_OUTPUT_TOKENS = 32_000

/** What every call of a wire shares: the model, and the settings only that wire takes. */
function wireOf(config: LlmConfig, fetch: Fetch | undefined) {
  const transport = fetch ? { fetch: fetch as typeof globalThis.fetch } : {}
  if (config.wire === 'openai-compatible') {
    const provider = createOpenAICompatible({
      name: 'llm',
      baseURL: config.baseUrl,
      apiKey: config.apiKey,
      // Without it the provider asks for json_object mode and never sends the schema.
      supportsStructuredOutputs: true,
      ...transport,
    })
    return { model: provider(config.model) }
  }
  const provider = createAnthropic({
    // LLM_BASE_URL is the gateway's /anthropic origin; the provider appends /messages to a versioned base.
    baseURL: `${config.baseUrl.replace(/\/+$/, '')}/v1`,
    apiKey: config.apiKey,
    headers: { 'x-agw-purpose': 'mail-classify' },
    ...transport,
  })
  // The model thinks when `thinking` is absent, so 'none' has to say so.
  const anthropic =
    config.effort === 'none'
      ? ({ thinking: { type: 'disabled' } } satisfies AnthropicLanguageModelOptions)
      : ({
          thinking: { type: 'adaptive' },
          effort: config.effort,
        } satisfies AnthropicLanguageModelOptions)
  return {
    model: provider(config.model),
    maxOutputTokens: ANTHROPIC_MAX_OUTPUT_TOKENS,
    providerOptions: { anthropic },
  }
}

export function createLlmClassifier(
  config: LlmConfig,
  options: { /** replaces fetch for the model calls; for tests */ fetch?: Fetch } = {},
): Classifier {
  const wire = wireOf(config, options.fetch)
  return {
    async classify(email) {
      const result = await generateText({
        ...wire,
        system: SYSTEM_PROMPT,
        prompt: enrichPrompt(email),
        output: Output.object({
          schema: config.wire === 'anthropic' ? uncappedEnrichmentSchema : enrichmentSchema,
        }),
        abortSignal: AbortSignal.timeout(HANG_GUARD_MS),
      })
      return {
        ...result.output,
        summary: result.output.summary.slice(0, MAX_SUMMARY_LENGTH),
        facts: result.output.facts.slice(0, MAX_FACTS),
        model: config.model,
        usage: usageOf(result.usage),
      }
    },
    async assignTopic({ message, candidates, assigned }) {
      const { prompt, refs } = topicPrompt({ message, candidates, assigned })
      const result = await generateText({
        ...wire,
        system: TOPIC_SYSTEM_PROMPT,
        prompt,
        output: Output.object({ schema: assignmentSchema }),
        abortSignal: AbortSignal.timeout(HANG_GUARD_MS),
      })
      const chosen = resolveAssignment({
        output: result.output,
        refs,
        candidates,
        assigned,
        message,
      })
      return {
        candidate: chosen.candidate,
        title: chosen.title,
        summary: chosen.summary,
        usage: usageOf(result.usage),
      }
    },
  }
}
