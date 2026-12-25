import type { Experimental_DecisionModel as DecisionModel } from 'ai'

type DoDecide = Extract<DecisionModel, { doDecide: unknown }>['doDecide']
type Options = Parameters<DoDecide>[0]
type Result = Awaited<ReturnType<DoDecide>>

// Fake decision model: `respond` sees the options the SDK passes
// down (state, questions, abortSignal) and returns the raw model result.
export function fakeJevModel(respond: (options: Options) => Result | Promise<Result>) {
  const calls: Options[] = []
  const model: DecisionModel = {
    specificationVersion: 'v4',
    provider: 'fake',
    modelId: 'fake-jev',
    supportedQuestionTypes: ['choice', 'score', 'boolean'],
    doDecide: async (options) => {
      calls.push(options)
      return respond(options)
    },
  }
  return { model, calls }
}

// The state a decision model sees: `decide` normalizes a JSON object state to
// a single `json` part and a string to a `text` part; this undoes that.
export function stateOf(options: Options): unknown {
  const [part] = options.state
  if (part?.type === 'json') return part.value
  if (part?.type === 'text') return part.text
  return options.state
}
