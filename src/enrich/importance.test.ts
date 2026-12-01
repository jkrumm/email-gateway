import { describe, expect, test } from 'bun:test'
import { rankMessage } from './importance'

// category, priority, actionRequired -> importance. 0 is hidden by default.
const TABLE: [string | null, string | null, boolean | null, number][] = [
  // Noise stays hidden, whatever it claims.
  ['newsletter', 'normal', false, 0],
  ['newsletter', 'high', true, 0],
  ['marketing', 'high', true, 0],
  ['spam', 'high', true, 0],
  // Automated mail only when it asks for something or is urgent.
  ['notification', 'low', false, 0],
  ['notification', 'normal', false, 0],
  ['notification', 'normal', true, 3],
  ['notification', 'high', false, 3],
  ['notification', 'high', true, 4],
  // A person writing to the owner ranks first.
  ['personal', 'normal', false, 3],
  ['personal', 'normal', true, 4],
  ['customer', 'high', true, 4],
  ['inquiry', 'normal', true, 4],
  // A credit, a contract, an invoice.
  ['invoice', 'normal', false, 2],
  ['invoice', 'high', true, 4],
  ['support', 'low', false, 1],
  ['feedback', 'normal', false, 2],
  // Never below 1 once it is not noise.
  ['other', 'low', false, 1],
  ['other', 'normal', false, 1],
  ['other', 'high', true, 3],
  // Unclassified is shown.
  [null, null, null, 1],
]

describe('rankMessage', () => {
  test.each(TABLE)('%s / %s / action %p -> %d', (category, priority, actionRequired, expected) => {
    expect(rankMessage({ category, priority, actionRequired })).toBe(expected)
  })
})
