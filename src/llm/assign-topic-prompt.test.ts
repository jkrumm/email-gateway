import { describe, expect, test } from 'bun:test'
import {
  resolveAssignment,
  topicPrompt,
  type TopicCandidate,
  type TopicMessageInput,
} from './assign-topic-prompt'

const message: TopicMessageInput = {
  fromAddress: 'service@example.com',
  subject: 'Re: offer',
  date: '2026-01-02T00:00:00.000Z',
  category: 'invoice',
  summary: 'Signed.',
}
const candidates: TopicCandidate[] = [
  { title: 'Loan', summary: 'Offer sent.', lastAt: '2026-01-01T00:00:00.000Z' },
]

describe('topicPrompt', () => {
  test('refs the candidates and wraps the input in delimiters', () => {
    const { prompt, refs } = topicPrompt({ message, candidates, assigned: null })
    expect(refs).toEqual(['t1'])
    expect(prompt.startsWith('<input>\n')).toBe(true)
    expect(prompt.endsWith('\n</input>')).toBe(true)
    expect(prompt).toContain('"ref":"t1"')
  })
})

describe('resolveAssignment', () => {
  test('a ref the model made up opens a new topic and an over-long title is cut', () => {
    const outcome = resolveAssignment({
      output: { topic: 't9', title: 'x'.repeat(150), summary: 'New card.' },
      refs: ['t1'],
      candidates,
      assigned: null,
      message,
    })
    expect(outcome).toEqual({
      ok: true,
      candidate: null,
      title: 'x'.repeat(100),
      summary: 'New card.',
    })
  })
})
