import { describe, expect, test } from 'bun:test'
import { enrichPrompt, type EmailForEnrichment } from './enrich-prompt'

const email: EmailForEnrichment = {
  direction: 'inbound',
  fromAddress: 'guest@example.com',
  toAddresses: ['charter@example.com'],
  subject: 'Charter request',
  text: 'Hello',
  html: null,
}

describe('enrichPrompt', () => {
  test('wraps the JSON payload in the email delimiters', () => {
    const prompt = enrichPrompt(email)
    expect(prompt.startsWith('<email>\n')).toBe(true)
    expect(prompt.endsWith('\n</email>')).toBe(true)
    const payload = JSON.parse(prompt.slice('<email>\n'.length, -'\n</email>'.length))
    expect(payload).toMatchObject({
      direction: 'inbound',
      from: 'guest@example.com',
      subject: 'Charter request',
    })
  })
})
