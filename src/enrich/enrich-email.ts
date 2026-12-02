import { generateText, Output, type LanguageModel } from 'ai'
import { getLlmConfig, getModel, getModelId } from '../llm/model'
import { traceLlmCall } from '../telemetry/llm-call'
import { log } from '../telemetry/log'
import {
  enrichmentSchema,
  enrichPrompt,
  SYSTEM_PROMPT,
  type EmailForEnrichment,
  type EnrichmentResult,
} from './enrich-prompt'

export {
  buildEmailPayload,
  SYSTEM_PROMPT,
  type EmailDirection,
  type EmailFact,
  type EmailForEnrichment,
  type EnrichmentResult,
} from './enrich-prompt'

export type EnrichEmailOutcome =
  | { ok: true; result: EnrichmentResult }
  | { ok: false; error: string }

export async function enrichEmail({
  email,
  model,
}: {
  email: EmailForEnrichment
  model?: LanguageModel
}): Promise<EnrichEmailOutcome> {
  if (!model && !getLlmConfig()) {
    return { ok: false, error: 'Enrichment not configured' }
  }

  try {
    const resolvedModel = model ?? getModel()
    const result = await traceLlmCall({
      subTool: 'enrich',
      model: getModelId(resolvedModel),
      run: () =>
        generateText({
          model: resolvedModel,
          system: SYSTEM_PROMPT,
          prompt: enrichPrompt(email),
          output: Output.object({ schema: enrichmentSchema }),
          // Hang guard, not a budget — see src/spam/classify.ts for the same
          // house-rule reasoning. The enrichment worker never waits on this
          // synchronously for a caller either.
          abortSignal: AbortSignal.timeout(30 * 60_000),
        }),
    })

    return {
      ok: true,
      result: { ...result.output, model: getModelId(resolvedModel) },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    log.error('Email enrichment failed', { error })
    return { ok: false, error: message }
  }
}
