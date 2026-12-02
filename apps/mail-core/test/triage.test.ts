/** The rules, on their own: a fixture set of newsletters, receipts and personal mail, each decided without a model. */
import { expect, test } from 'bun:test'
import { parseEnv } from '../src/env.ts'
import { isReceiptSubject, tierByRules, type Signals, type Tier } from '../src/triage/rules.ts'

const mail = (overrides: Partial<Signals> = {}): Signals => ({
  fromAddr: 'someone@example.com',
  subject: 'Hello',
  listId: null,
  listUnsubscribe: null,
  listUnsubscribePost: false,
  precedence: null,
  autoSubmitted: null,
  providerLabels: [],
  inSpam: false,
  fromOwner: false,
  cleanup: null,
  replied: false,
  senderHistory: null,
  ...overrides,
})

const fixtures: readonly [name: string, signals: Signals, tier: Tier | null, rule?: string][] = [
  [
    'newsletter with a List-Id',
    mail({ listId: '<weekly.news.example>', listUnsubscribe: '<https://n.example/u>' }),
    'noise',
    'list-header',
  ],
  [
    'marketing with one-click unsubscribe',
    mail({ listUnsubscribe: '<https://m.example/u>', listUnsubscribePost: true }),
    'noise',
    'list-header',
  ],
  ['bulk precedence', mail({ precedence: 'bulk' }), 'noise', 'list-header'],
  [
    'plain unsubscribe footer',
    mail({ listUnsubscribe: '<mailto:u@m.example>' }),
    'noise',
    'unsubscribe-link',
  ],
  [
    'Gmail promotions',
    mail({ providerLabels: ['INBOX', 'CATEGORY_PROMOTIONS'] }),
    'noise',
    'gmail-category',
  ],
  ['Spam folder', mail({ inSpam: true }), 'noise', 'spam'],
  ['an out-of-office answer', mail({ autoSubmitted: 'auto-replied' }), 'noise', 'auto-reply'],
  ['the owner decided: trash', mail({ cleanup: 'noise', replied: true }), 'noise', 'cleanup'],
  [
    'an invoice from a shop',
    mail({ subject: 'Your invoice 4711 is ready' }),
    'records',
    'receipt-subject',
  ],
  [
    'a German receipt that carries an unsubscribe link',
    mail({ subject: 'Ihre Rechnung vom 3. November', listUnsubscribe: '<https://s.example/u>' }),
    'records',
    'receipt-subject',
  ],
  [
    'a shipping notice',
    mail({ subject: 'Versandbestätigung zu Ihrer Bestellung' }),
    'records',
    'receipt-subject',
  ],
  [
    'a system notice',
    mail({ autoSubmitted: 'auto-generated', subject: 'Login from a new device' }),
    'records',
    'auto-submitted',
  ],
  ['Gmail updates', mail({ providerLabels: ['CATEGORY_UPDATES'] }), 'records', 'gmail-updates'],
  ['the owner’s own mail', mail({ fromOwner: true }), 'records', 'own-mail'],
  [
    'a person the owner writes to',
    mail({ replied: true, subject: 'Re: Saturday' }),
    'needs_me',
    'correspondent',
  ],
  [
    'a correspondent whose mail carries a stray unsubscribe link',
    mail({ replied: true, listUnsubscribe: '<https://x.example/u>' }),
    'needs_me',
    'correspondent',
  ],
  [
    'a correspondent writing about an invoice',
    mail({ replied: true, subject: 'Invoice for the boat' }),
    'needs_me',
    'correspondent',
  ],
  [
    'a kept list',
    mail({ cleanup: 'keep', listUnsubscribe: '<https://k.example/u>' }),
    'worth_reading',
    'kept-list',
  ],
  ['a kept list with a List-Id', mail({ cleanup: 'keep', listId: '<k.example>' }), null],
  [
    'Gmail personal',
    mail({ providerLabels: ['CATEGORY_PERSONAL'] }),
    'worth_reading',
    'gmail-personal',
  ],
  ['a stranger writing directly', mail(), null],
  [
    'three earlier mails of a sender were records',
    mail({ senderHistory: 'records' }),
    'records',
    'sender-history',
  ],
  [
    'three earlier mails of a sender were noise',
    mail({ senderHistory: 'noise' }),
    'noise',
    'sender-history',
  ],
  ['history never inherits needs_me', mail({ senderHistory: 'needs_me' }), null],
  ['history never inherits worth_reading', mail({ senderHistory: 'worth_reading' }), null],
]

for (const [name, signals, tier, rule] of fixtures) {
  test(`rules: ${name}`, () => {
    const verdict = tierByRules(signals)
    expect(verdict?.tier ?? null).toBe(tier)
    if (rule !== undefined) expect(verdict?.rule).toBe(rule)
  })
}

test('a verdict that needs the owner says an answer is expected; no other does', () => {
  const needs = tierByRules(mail({ replied: true }))
  expect(needs?.actionRequired).toBe(true)
  expect(tierByRules(mail({ listId: '<x.example>' }))?.actionRequired).toBe(false)
})

test('receipt words match as words, not inside other words', () => {
  expect(isReceiptSubject('Beleg 12')).toBe(true)
  expect(isReceiptSubject('Belegung der Plätze')).toBe(false)
  expect(isReceiptSubject('Restatement of terms')).toBe(false)
  expect(isReceiptSubject('Your Statement is ready')).toBe(true)
})

test('TRIAGE_LABELS is one switch per label: needs-me and records by default, none turns it off', () => {
  const base = { DATABASE_URL: 'postgres:///mail', MAIL_CORE_TOKENS: `agent:${'a'.repeat(32)}` }
  expect([...parseEnv(base).triageLabels].toSorted()).toEqual(['needs_me', 'records'])
  expect(
    [...parseEnv({ ...base, TRIAGE_LABELS: 'noise, worth-reading' }).triageLabels].toSorted(),
  ).toEqual(['noise', 'worth_reading'])
  expect(parseEnv({ ...base, TRIAGE_LABELS: 'none' }).triageLabels.size).toBe(0)
  expect(() => parseEnv({ ...base, TRIAGE_LABELS: 'urgent' })).toThrow('TRIAGE_LABELS')
})
