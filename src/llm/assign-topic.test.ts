import { describe, expect, test } from 'bun:test'
import { topicModel } from '../test/mail-fixture'
import { assignTopic } from './assign-topic'

const message = {
  fromAddress: 'service@ing.de',
  subject: 'Re: offer',
  date: '2026-01-02T00:00:00.000Z',
  category: 'invoice',
  summary: 'Signed.',
}
const candidates = [
  { title: 'ING loan', summary: 'Offer sent.', lastAt: '2026-01-01T00:00:00.000Z' },
]

describe('assignTopic', () => {
  test("an empty answer keeps the joined topic's title and summary", async () => {
    const model = topicModel(() => ({ topic: 't1', title: '', summary: ' ' }))
    expect(await assignTopic({ message, candidates, model })).toEqual({
      ok: true,
      candidate: 0,
      title: 'ING loan',
      summary: 'Offer sent.',
    })
  })

  test('a ref the model made up opens a new topic', async () => {
    const model = topicModel(() => ({ topic: 't9', title: 'Card', summary: 'New card.' }))
    expect(await assignTopic({ message, candidates, model })).toMatchObject({ candidate: null })
  })
})
