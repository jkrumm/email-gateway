import { expect, test } from 'bun:test'
import { plainText } from './html'

test('prefers the text part, else strips the HTML, and caps the length', () => {
  expect(plainText({ text: 'plain', html: '<p>other</p>' })).toBe('plain')
  expect(plainText({ text: null, html: '<style>p{}</style><p>Hello <b>you</b></p>' })).toBe(
    'Hello you',
  )
  expect(plainText({ text: 'x'.repeat(13_000), html: null })).toHaveLength(12_000)
  expect(plainText({ text: null, html: null })).toBe('')
})
