import { MockLanguageModelV4 } from 'ai/test'
import { createAccountsRepo } from '../db/accounts'
import { openMailDatabase } from '../db/mail-client'
import { createMessagesRepo } from '../db/messages'
import { createTopicsRepo } from '../db/topics'

export const FIXTURE_ACCOUNT = 'proton:hello@example.com'
export const FIXTURE_NOW = new Date('2026-06-01T12:00:00.000Z')

export interface FixtureMail {
  key: string
  from?: string
  subject?: string
  // Days before FIXTURE_NOW.
  daysAgo?: number
  category?: string | null
  priority?: string
  actionRequired?: boolean
  summary?: string
  messageId?: string
  inReplyTo?: string
  references?: string[]
}

// A synthetic, classified mail store.
export function createMailFixture() {
  const db = openMailDatabase(':memory:')
  const accounts = createAccountsRepo(db)
  const messages = createMessagesRepo(db)
  const topics = createTopicsRepo(db, { now: () => FIXTURE_NOW })
  accounts.upsertAccount({ id: FIXTURE_ACCOUNT, provider: 'proton', address: 'hello@example.com' })

  function add({
    key,
    from = 'service@ing.de',
    subject = key,
    daysAgo = 1,
    category = 'other',
    priority = 'normal',
    actionRequired = false,
    summary = `Summary of ${subject}`,
    ...headers
  }: FixtureMail): void {
    messages.upsertMessage({
      key,
      account: FIXTURE_ACCOUNT,
      direction: 'inbound',
      fromAddress: from,
      toAddresses: ['hello@example.com'],
      cc: null,
      bcc: null,
      replyTo: null,
      subject,
      date: new Date(FIXTURE_NOW.getTime() - daysAgo * 24 * 60 * 60_000).toISOString(),
      size: 100,
      hasAttachments: false,
      threadKey: null,
      flags: [],
    })
    messages.linkThread(key, headers)
    if (category === null) return
    messages.saveEnrichment(key, {
      category,
      priority,
      actionRequired,
      summary,
      suggestedAction: null,
      language: 'en',
      facts: [],
      model: 'fixture',
      error: null,
    })
  }

  return { db, accounts, messages, topics, add }
}

// A model that answers topic assignment from the prompt it was sent, so a test
// exercises the real prompt and parsing.
export function topicModel(
  decide: (input: {
    message: { subject: string }
    candidates: { ref: string; title: string }[]
    assigned: string | null
  }) => { topic: string | null; title: string; summary: string },
) {
  return new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      const user = prompt.find((entry) => entry.role === 'user')
      const part = Array.isArray(user?.content) ? user.content[0] : undefined
      const text = part?.type === 'text' ? part.text : ''
      const input = JSON.parse(text.slice('<input>\n'.length, -'\n</input>'.length))
      return {
        content: [{ type: 'text', text: JSON.stringify(decide(input)) }],
        finishReason: { unified: 'stop', raw: undefined },
        usage: {
          inputTokens: {
            total: undefined,
            noCache: undefined,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined },
        },
        warnings: [],
      }
    },
  })
}
