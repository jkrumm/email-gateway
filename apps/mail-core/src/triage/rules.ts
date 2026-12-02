/**
 * Triage by rules: the verdict a message's header signals and the owner's history give without a model call. Pure: the
 * pass in rulepass.ts gathers the signals, this file only decides. The first rule that matches wins, so the order below
 * is the policy; a message no rule decides goes to the model once.
 */

export type Tier = 'needs_me' | 'worth_reading' | 'records' | 'noise'
export const TIERS: readonly Tier[] = ['needs_me', 'worth_reading', 'records', 'noise']

/** The label each tier is written as (src/triage/labels.ts), and the name TRIAGE_LABELS switches it by. */
export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  needs_me: 'needs-me',
  worth_reading: 'worth-reading',
  records: 'records',
  noise: 'noise',
}

export type Signals = {
  readonly fromAddr: string
  readonly subject: string
  readonly listId: string | null
  readonly listUnsubscribe: string | null
  readonly listUnsubscribePost: boolean
  /** Precedence, Auto-Submitted: lower-cased tokens; null for mail synced before they were stored. */
  readonly precedence: string | null
  readonly autoSubmitted: string | null
  /** Gmail's label ids and names (CATEGORY_PROMOTIONS, SPAM, ...); empty for Proton. */
  readonly providerLabels: readonly string[]
  /** The message sits in a Spam folder, or carries Gmail's SPAM label. */
  readonly inSpam: boolean
  /** The message is from one of the owner's own addresses. */
  readonly fromOwner: boolean
  /** The owner's decision about this sender or list: noise (trash, unsubscribe), keep, or none. */
  readonly cleanup: 'noise' | 'keep' | null
  /** The owner has written to this sender before. */
  readonly replied: boolean
  /** The tier three or more earlier mails of this sender all got, when they all got the same one. */
  readonly senderHistory: Tier | null
}

export type Verdict = {
  readonly tier: Tier
  /** A short stable name; stored as `rule:<name>` in classifications.model. */
  readonly rule: string
  /** The enrichment category the tier stands for, so topics and importance keep working on a rule's verdict. */
  readonly category: 'newsletter' | 'spam' | 'invoice' | 'notification' | 'personal' | 'other'
  readonly actionRequired: boolean
}

const verdict = (
  tier: Tier,
  rule: string,
  category: Verdict['category'],
  actionRequired = false,
): Verdict => ({ tier, rule, category, actionRequired })

const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk'])
const NOISE_CATEGORIES = new Set(['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS'])
const HISTORY_TIERS: ReadonlySet<Tier> = new Set(['noise', 'records'])

/** Words of a receipt, an invoice, a statement or a shipping notice, English and German. */
const RECEIPT_WORDS = [
  'invoice',
  'receipt',
  'rechnung',
  'quittung',
  'beleg(?!\\p{L})',
  'bestellbest',
  'order confirmation',
  'your order',
  'bestellung',
  'versandbest',
  'shipping confirmation',
  'has shipped',
  'zahlungsbest',
  'payment (?:received|confirmation)',
  'kontoauszug',
  'statement',
  'buchungsbest',
  'booking confirmation',
]
const RECEIPT_SUBJECT = new RegExp(
  RECEIPT_WORDS.map((word) => `(?<!\\p{L})${word}`).join('|'),
  'iu',
)

export const isReceiptSubject = (subject: string): boolean => RECEIPT_SUBJECT.test(subject)

const hasListHeader = (s: Signals): boolean => s.listId !== null || s.listUnsubscribePost
const isBulk = (s: Signals): boolean => s.precedence !== null && BULK_PRECEDENCE.has(s.precedence)
const isAutomated = (s: Signals): boolean => s.autoSubmitted !== null && s.autoSubmitted !== 'no'

/** A person writing directly: no list header, no bulk precedence, no automation, no unsubscribe link. */
const isDirect = (s: Signals): boolean =>
  !hasListHeader(s) && s.listUnsubscribe === null && !isBulk(s) && !isAutomated(s)

export function tierByRules(s: Signals): Verdict | null {
  const kept = s.cleanup === 'keep'
  if (s.cleanup === 'noise') return verdict('noise', 'cleanup', 'newsletter')
  if (s.inSpam) return verdict('noise', 'spam', 'spam')
  if (s.fromOwner) return verdict('records', 'own-mail', 'other')
  if (!kept && s.providerLabels.some((label) => NOISE_CATEGORIES.has(label))) {
    return verdict('noise', 'gmail-category', 'newsletter')
  }
  // Someone the owner writes to is never noise by a header: a reply to the owner's own mail can carry any of them.
  if (s.replied && !hasListHeader(s) && !isBulk(s) && !isAutomated(s)) {
    return verdict('needs_me', 'correspondent', 'personal', true)
  }
  if (!kept && (hasListHeader(s) || isBulk(s))) return verdict('noise', 'list-header', 'newsletter')
  if (s.autoSubmitted === 'auto-replied') return verdict('noise', 'auto-reply', 'notification')
  if (isAutomated(s)) return verdict('records', 'auto-submitted', 'notification')
  if (s.providerLabels.includes('CATEGORY_UPDATES')) {
    return verdict('records', 'gmail-updates', 'notification')
  }
  if (isReceiptSubject(s.subject)) return verdict('records', 'receipt-subject', 'invoice')
  if (s.listUnsubscribe !== null) {
    return kept
      ? verdict('worth_reading', 'kept-list', 'newsletter')
      : verdict('noise', 'unsubscribe-link', 'newsletter')
  }
  if (isDirect(s) && s.providerLabels.includes('CATEGORY_PERSONAL')) {
    return verdict('worth_reading', 'gmail-personal', 'personal')
  }
  if (s.senderHistory !== null && HISTORY_TIERS.has(s.senderHistory) && !s.replied) {
    return verdict(
      s.senderHistory,
      'sender-history',
      s.senderHistory === 'noise' ? 'newsletter' : 'notification',
    )
  }
  return null
}
