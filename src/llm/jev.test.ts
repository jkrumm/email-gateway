import { describe, expect, test } from 'bun:test'
import { createTypeSafeAi } from '@ai-sdk/typesafe-ai'
import { isRateLimitError } from '../jobs/rate-limit'
import { fakeJevModel, stateOf } from '../test/fake-jev'
import { decide, decideShadow, jevConfigFromEnv, type JevConfig } from './jev'

const config: JevConfig = {
  apiKey: 'test-key',
  baseUrl: 'https://ue.example.com/decisions/v1',
  model: 'pplx-decider-v1-27b',
}

const questions = {
  verdict: {
    type: 'choice',
    instructions: 'Classify',
    criteria: { legit: 'genuine', spam: 'junk' },
  },
  is_spam: { type: 'boolean', instructions: 'Is this spam?' },
  tone: {
    type: 'score',
    instructions: 'How pushy?',
    criteria: ['low', 'mid', 'high'],
  },
} as const

const rawAnswers = {
  verdict: {
    type: 'choice' as const,
    choice: 'spam',
    probabilities: { legit: 0.02, spam: 0.98 },
  },
  is_spam: { type: 'boolean' as const, probability: 0.96 },
  tone: {
    type: 'score' as const,
    score: 1,
    probabilities: { '0': 0.1, '1': 0.8, '2': 0.1 },
  },
}

describe('decide', () => {
  test('passes state and questions to the model and returns typed answers', async () => {
    const { model, calls } = fakeJevModel(() => ({
      answers: rawAnswers,
      warnings: [],
      providerMetadata: { typesafe: { confidence: { verdict: 0.97 } } },
    }))

    const { answers } = await decide({
      config,
      model,
      state: { subject: 'SEO audit' },
      subTool: 'decision-submission',
      questions,
    })

    expect(calls).toHaveLength(1)
    expect(stateOf(calls[0]!)).toEqual({ subject: 'SEO audit' })
    expect(calls[0]!.questions).toEqual(questions)
    expect(calls[0]!.abortSignal).toBeInstanceOf(AbortSignal)

    // Types narrow by question type: choice → .choice, boolean → .probability.
    const choice: 'legit' | 'spam' = answers.verdict.choice
    expect(choice).toBe('spam')
    expect(answers.verdict.confidence).toBe(0.97)
    expect(answers.is_spam.probability).toBe(0.96)
    expect(answers.tone.score).toBe(1)
  })

  test('never retries at the SDK level — the durable job queue owns retries', async () => {
    const { model, calls } = fakeJevModel(() => {
      throw new Error('The upstream provider is currently experiencing high demand')
    })

    await expect(
      decide({
        config,
        model,
        state: { subject: 'x' },
        questions,
        subTool: 'decision-submission',
      }),
    ).rejects.toThrow('high demand')

    // maxRetries: 0 means exactly one HTTP-equivalent attempt; a leftover
    // SDK-level retry would show up here as more than one call.
    expect(calls).toHaveLength(1)
  })

  test("falls back to the choice's probability when no confidence is reported", async () => {
    for (const providerMetadata of [
      undefined,
      { typesafe: { confidence: { other: 0.5 } } },
      { typesafe: { confidence: { verdict: 1.5 } } },
    ]) {
      const { model } = fakeJevModel(() => ({
        answers: { verdict: rawAnswers.verdict },
        warnings: [],
        ...(providerMetadata === undefined ? {} : { providerMetadata }),
      }))

      const { answers } = await decide({
        config,
        model,
        state: 'x',
        subTool: 'decision-submission',
        questions: { verdict: questions.verdict },
      })

      expect(answers.verdict.confidence).toBe(0.98)
    }
  })

  test('throws when a choice has neither confidence nor probabilities', async () => {
    const { model } = fakeJevModel(() => ({
      answers: { verdict: { type: 'choice', choice: 'spam' } },
      warnings: [],
    }))

    await expect(
      decide({
        config,
        model,
        state: 'x',
        subTool: 'decision-submission',
        questions: { verdict: questions.verdict },
      }),
    ).rejects.toThrow('no confidence for "verdict"')
  })

  test('throws when Jev is not configured', async () => {
    const { model, calls } = fakeJevModel(() => ({
      answers: {},
      warnings: [],
    }))

    await expect(
      decide({
        config: null,
        model,
        state: 'x',
        questions,
        subTool: 'decision-submission',
      }),
    ).rejects.toThrow('Jev not configured')
    expect(calls).toHaveLength(0)
  })

  test('propagates a model failure', async () => {
    const { model } = fakeJevModel(() => {
      throw new Error('gateway 529')
    })

    await expect(
      decide({
        config,
        model,
        state: 'x',
        subTool: 'decision-submission',
        questions: { is_spam: questions.is_spam },
        // SDK retries transient failures; a plain Error is not retried.
      }),
    ).rejects.toThrow('gateway 529')
  })
})

describe('decide usage', () => {
  test('reads confidence from providerMetadata.typesafe and reports token usage', async () => {
    const { model } = fakeJevModel(() => ({
      answers: { verdict: rawAnswers.verdict },
      warnings: [],
      usage: { inputTokens: 147, outputTokens: 3 },
      providerMetadata: { typesafe: { confidence: { verdict: 0.91 } } },
    }))

    const { answers, usage } = await decide({
      config,
      model,
      state: 'x',
      questions: { verdict: questions.verdict },
      subTool: 'decision-submission',
    })

    expect(answers.verdict.confidence).toBe(0.91)
    expect(usage).toEqual({ inputTokens: 147, outputTokens: 3 })
  })
})

describe('decideShadow', () => {
  const shadowQuestions = { is_spam: questions.is_spam }
  const pick = ({ is_spam }: { is_spam: { probability: number } }) => ({
    spam: is_spam.probability,
  })

  test('returns null when disabled', () => {
    expect(
      decideShadow({
        state: 'x',
        subTool: 'decision-submission' as const,
        questions: shadowQuestions,
        pick,
        config: null,
      }),
    ).toBeNull()
  })

  test('maps answers with latency and model on success, and rejects on failure', async () => {
    const ok = fakeJevModel(() => ({
      answers: { is_spam: rawAnswers.is_spam },
      warnings: [],
    }))
    const success = await decideShadow({
      state: 'x',
      subTool: 'decision-submission' as const,
      questions: shadowQuestions,
      pick,
      config,
      model: ok.model,
    })!
    expect(success).toMatchObject({ spam: 0.96, model: 'pplx-decider-v1-27b' })
    expect(success.latencyMs).toBeGreaterThanOrEqual(0)

    const bad = fakeJevModel(() => {
      throw new Error('gateway 529')
    })
    await expect(
      decideShadow({
        state: 'x',
        subTool: 'decision-submission' as const,
        questions: shadowQuestions,
        pick,
        config,
        model: bad.model,
      })!,
    ).rejects.toThrow('gateway 529')
  })
})

describe('jevConfigFromEnv', () => {
  const base = {
    DECISION_MODEL: 'decision-1-eu',
    DECISION_BASE_URL: undefined,
    LLM_BASE_URL: 'https://ue.example.com/openai/v1',
    LLM_API_KEY: 'ue-key',
  }

  test('ue needs LLM_BASE_URL and LLM_API_KEY', () => {
    expect(jevConfigFromEnv(base)).toEqual({
      apiKey: 'ue-key',
      baseUrl: 'https://ue.example.com/decisions/v1',
      model: 'decision-1-eu',
    })
    expect(jevConfigFromEnv({ ...base, LLM_API_KEY: undefined })).toBeNull()
    expect(jevConfigFromEnv({ ...base, LLM_BASE_URL: undefined })).toBeNull()
  })

  test('DECISION_BASE_URL overrides the derived decisions base', () => {
    expect(
      jevConfigFromEnv({
        ...base,
        DECISION_BASE_URL: 'https://decisions.example.com/decisions/v1',
      }),
    ).toMatchObject({ baseUrl: 'https://decisions.example.com/decisions/v1' })
    // The override alone is enough for the base URL; the key is still needed.
    expect(
      jevConfigFromEnv({
        ...base,
        LLM_BASE_URL: undefined,
        DECISION_BASE_URL: 'https://decisions.example.com/decisions/v1',
      }),
    ).toMatchObject({ baseUrl: 'https://decisions.example.com/decisions/v1' })
  })

  test('an unparseable LLM_BASE_URL disables the ue lane', () => {
    expect(jevConfigFromEnv({ ...base, LLM_BASE_URL: 'not a url' })).toBeNull()
  })
})

describe('decide with the TypeSafe provider', () => {
  const ueConfig = (model: string): JevConfig => ({
    apiKey: 'k',
    baseUrl: 'https://ue.example.com/decisions/v1',
    model,
  })

  // The real TypeSafe provider over an injected fetch: the wire format, the
  // `typesafe` metadata key and the 429 mapping are the provider's, not ours.
  const typesafeModel = (
    model: string,
    fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  ) =>
    createTypeSafeAi({
      baseURL: 'https://ue.example.com/decisions/v1/',
      apiKey: 'secret-key',
      fetch: fetchImpl as typeof fetch,
    }).decisionModel(model)

  test('posts systemone with a Bearer key, reads typesafe confidence', async () => {
    const requests: { url: string; init: RequestInit }[] = []
    const model = typesafeModel('pplx-decider-v1-27b', async (url, init) => {
      requests.push({ url, init })
      return Response.json({
        model: 'pplx-decider-v1-27b',
        answers: {
          verdict: {
            type: 'choice',
            choice: 'spam',
            probabilities: { legit: 0.02, spam: 0.98 },
            confidence: 0.9,
          },
        },
        usage: { input_tokens: 391, output_tokens: 0 },
      })
    })

    const { answers } = await decide({
      config: ueConfig('pplx-decider-v1-27b'),
      model,
      state: { subject: 'SEO audit' },
      questions: { verdict: questions.verdict },
      subTool: 'decision-submission',
    })

    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe('https://ue.example.com/decisions/v1/systemone')
    const headers = new Headers(requests[0]!.init.headers)
    expect(headers.get('authorization')).toBe('Bearer secret-key')
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
      model: 'pplx-decider-v1-27b',
      state: { subject: 'SEO audit' },
      questions: { verdict: questions.verdict },
    })

    expect(answers.verdict.choice).toBe('spam')
    expect(answers.verdict.confidence).toBe(0.9)
  })

  test('a 429 surfaces as a rate-limit error after exactly one request', async () => {
    let requests = 0
    const model = typesafeModel('pplx-decider-v1-27b', async () => {
      requests += 1
      return new Response(JSON.stringify({ message: 'Too many requests' }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    })

    const error = await decide({
      config: ueConfig('pplx-decider-v1-27b'),
      model,
      state: 'x',
      questions: { verdict: questions.verdict },
      subTool: 'decision-submission',
    }).catch((caught: unknown) => caught)

    expect(requests).toBe(1)
    expect(isRateLimitError(error)).toBe(true)
  })

  test("an answer outside the question's options is rejected by the SDK", async () => {
    const model = typesafeModel('pplx-decider-v1-27b', async () =>
      Response.json({
        answers: {
          verdict: {
            type: 'choice',
            choice: 'marketing',
            probabilities: { marketing: 1 },
          },
        },
      }),
    )

    await expect(
      decide({
        config: ueConfig('pplx-decider-v1-27b'),
        model,
        state: 'x',
        questions: { verdict: questions.verdict },
        subTool: 'decision-submission',
      }),
    ).rejects.toThrow('unknown option')
  })

  test('a boolean question round-trips as noul', async () => {
    const wire: { questions: Record<string, { type: string }> }[] = []
    const model = typesafeModel('pplx-decider-v1-27b', async (_url, init) => {
      wire.push(JSON.parse(init.body as string))
      return Response.json({
        answers: { is_spam: { type: 'noul', noul: 0.96 } },
        usage: { input_tokens: 10, output_tokens: 1 },
      })
    })

    const { answers } = await decide({
      config: ueConfig('pplx-decider-v1-27b'),
      model,
      state: 'x',
      questions: { is_spam: questions.is_spam },
      subTool: 'decision-submission',
    })

    expect(wire[0]!.questions['is_spam']!.type).toBe('noul')
    expect(answers.is_spam.probability).toBe(0.96)
  })

  test("a missing or null confidence falls back to the choice's probability", async () => {
    for (const confidence of [undefined, null]) {
      const model = typesafeModel('pplx-decider-v1-27b', async () =>
        Response.json({
          answers: {
            verdict: {
              type: 'choice',
              choice: 'spam',
              probabilities: { legit: 0.02, spam: 0.98 },
              ...(confidence !== undefined && { confidence }),
            },
          },
        }),
      )

      const { answers } = await decide({
        config: ueConfig('pplx-decider-v1-27b'),
        model,
        state: 'x',
        questions: { verdict: questions.verdict },
        subTool: 'decision-submission',
      })

      expect(answers.verdict.confidence).toBe(0.98)
    }
  })

  test('a malformed provider response rejects', async () => {
    const model = typesafeModel('pplx-decider-v1-27b', async () =>
      Response.json({ model: 'pplx-decider-v1-27b' }),
    )

    await expect(
      decide({
        config: ueConfig('pplx-decider-v1-27b'),
        model,
        state: 'x',
        questions: { verdict: questions.verdict },
        subTool: 'decision-submission',
      }),
    ).rejects.toThrow()
  })
})
