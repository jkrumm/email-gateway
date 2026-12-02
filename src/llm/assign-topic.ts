import { generateText, Output, type LanguageModel } from 'ai'
import { getLlmConfig, getModel, getModelId } from './model'
import { traceLlmCall } from '../telemetry/llm-call'
import { log } from '../telemetry/log'
import {
  assignmentSchema,
  resolveAssignment,
  topicPrompt,
  TOPIC_SYSTEM_PROMPT,
  type AssignTopicOutcome,
  type TopicCandidate,
  type TopicMessageInput,
} from './assign-topic-prompt'

export type { AssignTopicOutcome, TopicCandidate, TopicMessageInput } from './assign-topic-prompt'

export async function assignTopic({
  message,
  candidates,
  assigned = null,
  model,
}: {
  message: TopicMessageInput
  candidates: TopicCandidate[]
  // The candidate the message's thread already belongs to.
  assigned?: number | null
  model?: LanguageModel
}): Promise<AssignTopicOutcome> {
  if (!model && !getLlmConfig()) {
    return { ok: false, error: 'Topic assignment not configured' }
  }

  const { prompt, refs } = topicPrompt({ message, candidates, assigned })

  try {
    const resolvedModel = model ?? getModel()
    const result = await traceLlmCall({
      subTool: 'topic',
      model: getModelId(resolvedModel),
      run: () =>
        generateText({
          model: resolvedModel,
          system: TOPIC_SYSTEM_PROMPT,
          prompt,
          output: Output.object({ schema: assignmentSchema }),
          // Hang guard, not a budget — same house rule as src/enrich/enrich-email.ts.
          abortSignal: AbortSignal.timeout(30 * 60_000),
        }),
    })

    return resolveAssignment({ output: result.output, refs, candidates, assigned, message })
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error)
    log.error('Topic assignment failed', { error })
    return { ok: false, error: text }
  }
}
