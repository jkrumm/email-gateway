/**
 * The two model calls the core makes, behind a port: classify one message, file one message into a topic. The prompts
 * and schemas are the VPS app's own (src/enrich/enrich-prompt.ts, src/llm/assign-topic-prompt.ts), shared so both
 * processes judge mail the same way. Each call runs with no tools: a hostile mail can at most mislabel itself.
 */
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { generateText, Output } from 'ai'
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

export function createLlmClassifier(config: LlmConfig): Classifier {
  const provider = createOpenAICompatible({
    name: 'llm',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    // Without it the provider asks for json_object mode and never sends the schema.
    supportsStructuredOutputs: true,
  })
  const model = provider(config.model)
  return {
    async classify(email) {
      const result = await generateText({
        model,
        system: SYSTEM_PROMPT,
        prompt: enrichPrompt(email),
        output: Output.object({ schema: enrichmentSchema }),
        abortSignal: AbortSignal.timeout(HANG_GUARD_MS),
      })
      return { ...result.output, model: config.model, usage: usageOf(result.usage) }
    },
    async assignTopic({ message, candidates, assigned }) {
      const { prompt, refs } = topicPrompt({ message, candidates, assigned })
      const result = await generateText({
        model,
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
