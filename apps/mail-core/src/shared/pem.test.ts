import { expect, test } from 'bun:test'
import { normalizePem } from './pem'

test('turns literal \\n sequences into newlines', () => {
  expect(normalizePem('a\\nb')).toBe('a\nb')
})
