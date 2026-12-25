import {
  experimental_decide as decideWithModel,
  type Experimental_DecisionAnswer as DecisionAnswer,
  type Experimental_DecisionModel as DecisionModel,
  type Experimental_DecisionQuestion as DecisionQuestion,
} from 'ai'
import { createTypeSafeAi } from '@ai-sdk/typesafe-ai'
import { z } from 'zod'
import { env } from '../env'
import { startLlmCall, type LlmSubTool } from '../telemetry/llm-call'

// The shadow decision lane ("Jev" is its historical name — job kinds, `jev_*`
// columns and function names keep it). It is a decision model: typed answers
// with calibrated probabilities, no text generation: `pplx-decider-v1-27b` on
// IU's native decision API (systemone), through the official
// `@ai-sdk/typesafe-ai` provider and the AI SDK's experimental `decide`, so
// the question and answer types are the SDK's own (`choice` / `score` /
// `boolean`) and the SDK validates the answers.

export interface JevConfig {
  apiKey: string
  // Decisions base URL (`<ue-origin>/decisions/v1`).
  baseUrl: string
  // Decision model id, e.g. `pplx-decider-v1-27b`.
  model: string
}

type JevState = Parameters<typeof decideWithModel>[0]['state']

// Providers report per-question choice confidence in provider metadata
// rather than on the answer itself.
type JevAnswer<Question extends DecisionQuestion> =
  DecisionAnswer<Question> extends { type: 'choice' }
    ? DecisionAnswer<Question> & { confidence: number }
    : DecisionAnswer<Question>

interface JevDecision<Questions extends Record<string, DecisionQuestion>> {
  answers: { [Key in keyof Questions]: JevAnswer<Questions[Key]> }
}

// Single model requests get a hang guard, never a tight timeout (house rule,
// see src/spam/classify.ts).
const JEV_HANG_GUARD_MS = 30 * 60_000

// `providerMetadata.typesafe`: `confidence` per question id. A bad shape
// degrades to undefined instead of failing the decision.
const providerMetadataSchema = z.object({
  confidence: z
    .record(z.string(), z.number().min(0).max(1).optional().catch(undefined))
    .optional()
    .catch(undefined),
})

type JevEnv = Pick<
  typeof env,
  'DECISION_MODEL' | 'DECISION_BASE_URL' | 'LLM_BASE_URL' | 'LLM_API_KEY'
>

// The decision API lives beside the chat API on the same origin
// (`<origin>/openai/v1` -> `<origin>/decisions/v1`).
function decisionsBaseFrom(llmBaseUrl: string | undefined): string | null {
  if (!llmBaseUrl) return null
  try {
    return `${new URL(llmBaseUrl).origin}/decisions/v1`
  } catch {
    return null
  }
}

// Pure over its env argument so it is testable (`env` itself
// is parsed at import).
export function jevConfigFromEnv({
  DECISION_MODEL,
  DECISION_BASE_URL,
  LLM_BASE_URL,
  LLM_API_KEY,
}: JevEnv): JevConfig | null {
  if (!LLM_API_KEY) return null
  const baseUrl = DECISION_BASE_URL ?? decisionsBaseFrom(LLM_BASE_URL)
  if (!baseUrl) return null
  return {
    apiKey: LLM_API_KEY,
    baseUrl,
    model: DECISION_MODEL,
  }
}

export function getJevConfig(): JevConfig | null {
  return jevConfigFromEnv(env)
}

function createDecisionModel(config: JevConfig): DecisionModel {
  return createTypeSafeAi({
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
  }).decisionModel(config.model)
}

export interface JevUsage {
  inputTokens: number
  outputTokens: number
}

export async function decide<const Questions extends Record<string, DecisionQuestion>>({
  state,
  questions,
  subTool,
  config = getJevConfig(),
  model,
}: {
  state: JevState
  questions: Questions
  // The lane the call's span and event are filed under.
  subTool: Extract<LlmSubTool, `decision-${string}`>
  config?: JevConfig | null
  // Injectable decision model (tests); defaults to the configured one.
  model?: DecisionModel | undefined
}): Promise<JevDecision<Questions> & { usage: JevUsage }> {
  if (!config) throw new Error('Jev not configured')

  const call = startLlmCall(subTool, config.model)
  let result: Awaited<ReturnType<typeof decideWithModel<Questions>>>
  try {
    result = await decideWithModel({
      model: model ?? createDecisionModel(config),
      state,
      questions,
      // The durable job queue owns retries and backoff (src/db/jobs.ts) — the
      // SDK's own default (2 retries, i.e. 3 HTTP requests per judge attempt)
      // tripled the request volume a 429 burst produced, burning through the
      // queue's attempt budget faster than the burst itself (2026-09-28
      // incident). Zero SDK retries: exactly one HTTP request per attempt.
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(JEV_HANG_GUARD_MS),
    })
  } catch (error) {
    call.finish({ outcome: 'error', error })
    throw error
  }

  const parsedMeta = providerMetadataSchema.safeParse(result.providerMetadata?.['typesafe'])
  const confidences = parsedMeta.success ? parsedMeta.data.confidence : undefined
  const usage: JevUsage = {
    inputTokens: result.usage.inputTokens ?? 0,
    outputTokens: result.usage.outputTokens ?? 0,
  }
  // The call was billed either way; a missing confidence below still makes
  // the decision a failure, so the outcome is settled only after the loop.
  const finishCall = (outcome: 'ok' | 'error') =>
    call.finish({
      outcome,
      tokens: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: 0,
      },
    })

  const answers: Record<string, unknown> = {}
  for (const [key, answer] of Object.entries(result.answers)) {
    if (answer.type !== 'choice') {
      answers[key] = answer
      continue
    }

    const confidence = confidences?.[key] ?? answer.probabilities?.[answer.choice]
    if (confidence === undefined) {
      finishCall('error')
      throw new Error(`Jev returned no confidence for "${key}"`)
    }
    answers[key] = { ...answer, confidence }
  }
  finishCall('ok')

  // One answer per question, typed by the SDK; confidence was added above.
  return {
    answers: answers as JevDecision<Questions>['answers'],
    usage,
  }
}

interface JevCallMeta {
  latencyMs: number
  model: string
  usage: JevUsage
}

// Runs `decide` and maps the answers with `pick`, adding latency, model and
// usage. Returns null when the lane is disabled (missing credentials); rejects
// on failure — the job queue (src/jobs/jev.ts) owns retries and backoff.
export function decideShadow<
  const Questions extends Record<string, DecisionQuestion>,
  Fields extends object,
>({
  state,
  questions,
  subTool,
  pick,
  config = getJevConfig(),
  model,
}: {
  state: JevState
  questions: Questions
  subTool: Extract<LlmSubTool, `decision-${string}`>
  pick: (answers: JevDecision<Questions>['answers']) => Fields
  config?: JevConfig | null | undefined
  model?: DecisionModel | undefined
}): Promise<Fields & JevCallMeta> | null {
  if (!config) return null

  const startedAt = Date.now()

  return decide({
    config,
    model,
    state,
    questions,
    subTool,
  }).then(({ answers, usage }) => ({
    ...pick(answers),
    latencyMs: Date.now() - startedAt,
    model: config.model,
    usage,
  }))
}
