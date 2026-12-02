import type {
  Account,
  AttachmentInfo,
  AttachmentText,
  CalendarEvent,
  CleanupBatch,
  Draft,
  DraftChange,
  LabelChange,
  ReportRow,
  Mailbox,
  Message,
  MessageBody,
  MessageSummary,
  SearchResult,
  Thread,
  Topic,
  TopicDetail,
  BackfillResult,
  Digest,
  TriageStatus,
} from './types.ts'

const UNTRUSTED_OPEN = '<untrusted-mail-content>'
const UNTRUSTED_CLOSE = '</untrusted-mail-content>'

/** Mail fields are hostile text: control characters become spaces, so a field stays on its line. */
export function oneLine(text: string): string {
  return text.replaceAll(/\p{Cc}+/gu, ' ').trim()
}

export function renderSearch(result: SearchResult): string {
  return output([
    ...result.messages.map(summaryLine),
    `${result.messages.length} of ${result.total}`,
  ])
}

export function renderThread(thread: Thread): string {
  return output(messageRows(thread.messages))
}

export function renderMessage(message: Message, html: boolean): string {
  const sender = message.fromName
    ? `${oneLine(message.fromName)} <${oneLine(message.from)}>`
    : oneLine(message.from)
  return output([
    `From: ${sender}`,
    `To: ${listOf(message.to)}`,
    `Cc: ${listOf(message.cc)}`,
    `Date: ${message.date ?? '-'}`,
    `Subject: ${oneLine(message.subject)}`,
    `Labels: ${listOf(message.labels)}`,
    `Thread: ${message.threadId ?? '-'}`,
    `Topic: ${message.topicId ?? '-'}`,
    `Attachments: ${attachmentsOf(message.attachments)}`,
    '',
    untrustedBody(message.body, html),
  ])
}

export function renderDigest(digest: Digest): string {
  const { counts } = digest
  const topics = digest.topics.map(
    (topic) =>
      `  ${topic.id}  ${day(topic.lastDate)}  ${topic.needsMe} for you${topic.accounts.length > 1 ? `, ${topic.accounts.length} accounts` : ''}  ${oneLine(topic.title)}`,
  )
  const loose = digest.loose.map(
    (message) =>
      `  ${message.id}  ${day(message.date)}  ${oneLine(message.from)}  ${oneLine(message.subject)}`,
  )
  const senders = digest.newSenders.map(
    (sender) =>
      `  ${oneLine(sender.address)}  ${sender.messages} messages  ${sender.listLike ? 'list' : 'person'}${sender.suggestCleanup ? '  cleanup?' : ''}  ${sender.tiers.join(',') || '-'}`,
  )
  return output([
    `Last ${digest.days} days (since ${day(digest.since)})`,
    `needs me ${counts.needs_me}, worth reading ${counts.worth_reading}, records ${counts.records}, noise ${counts.noise}`,
    '',
    'Topics that need you:',
    ...(topics.length > 0 ? topics : ['  (none)']),
    ...(loose.length > 0 ? ['', 'Mail that needs you, in no topic:', ...loose] : []),
    '',
    'New senders:',
    ...(senders.length > 0 ? senders : ['  (none)']),
  ])
}

export type Prices = { readonly input: number; readonly output: number } | undefined

const usd = (tokens: number, perMillion: number): string =>
  `$${((tokens / 1_000_000) * perMillion).toFixed(2)}`

export function renderTriage(status: TriageStatus, prices: Prices): string {
  const { queue, tiers, decided, estimate, usage, labels } = status
  const cost = (input: number, outputTokens: number): string =>
    prices ? `, ${usd(input, prices.input)} + ${usd(outputTokens, prices.output)}` : ''
  return output([
    `Queue: ${queue.unqueued} not queued, ${queue.awaitingRules} for the rules, ${queue.awaitingBody} waiting for a body, ${queue.awaitingModel} for the model, ${queue.awaitingTopic} for a topic, ${queue.done} done, ${queue.failed} failed`,
    `Tiers: needs me ${tiers.needs_me}, worth reading ${tiers.worth_reading}, records ${tiers.records}, noise ${tiers.noise}`,
    `Decided: ${decided.byRules} by rules, ${decided.byModel} by the model`,
    ...status.rules.map((row) => `  ${row.rule}  ${row.messages}`),
    `Labels: ${labels.written} written, ${labels.retrying} retrying, ${labels.failed} failing for a while`,
    `Used: ${usage.inputTokens} in, ${usage.outputTokens} out${cost(usage.inputTokens, usage.outputTokens)}`,
    `Ahead: ${estimate.classifyCalls} classifications and ${estimate.topicCalls} topic calls, about ${estimate.inputTokens} in, ${estimate.outputTokens} out${cost(estimate.inputTokens, estimate.outputTokens)}`,
  ])
}

export function renderBackfill(result: BackfillResult): string {
  return output([
    result.dryRun
      ? `${result.queued} messages would be queued`
      : `${result.queued} messages queued`,
  ])
}

export function renderTopics(topics: readonly Topic[]): string {
  if (topics.length === 0) return output(['(no topics)'])
  return output(
    topics.map(
      (topic) =>
        `${topic.id}  ${topic.state}  ${day(topic.lastDate)}  ${topic.messages} messages${topic.accounts.length > 1 ? ` in ${topic.accounts.length} accounts` : ''}  ${oneLine(topic.title)}`,
    ),
  )
}

export function renderTopic(topic: TopicDetail): string {
  const summary = topic.summary ? [oneLine(topic.summary)] : []
  const documents =
    topic.documents.length === 0
      ? []
      : [
          '',
          'Documents:',
          ...topic.documents.map(
            (item) =>
              `  ${item.messageId}/${item.ordinal}  ${item.status}  ${item.sha256.slice(0, 12)}  ${oneLine(item.filename ?? '-')}`,
          ),
        ]
  return output([
    `${topic.id}  ${topic.state}  importance ${topic.importance}  ${oneLine(topic.title)}`,
    ...summary,
    '',
    ...messageRows(topic.items),
    ...documents,
  ])
}

export function renderAttachments(attachments: readonly AttachmentInfo[]): string {
  if (attachments.length === 0) return output(['(no attachments)'])
  return output(
    attachments.map(
      (item) =>
        `${item.ordinal}  ${item.inline ? 'inline' : 'attachment'}  ${item.size ?? '-'} bytes  ${oneLine(item.contentType)}  ${oneLine(item.filename ?? '-')}  text ${item.textStatus}${item.exportStatus ? `, inbox ${item.exportStatus}` : ''}`,
    ),
  )
}

/** The text read from an attachment is hostile like the mail: it sits between the same boundary tags. */
export function renderAttachmentText(body: AttachmentText): string {
  if (body.text === null) return output([`(no text: ${body.status})`])
  return output([
    UNTRUSTED_OPEN,
    body.text.replaceAll(/<\/untrusted-mail-content/gi, '<\\/untrusted-mail-content'),
    UNTRUSTED_CLOSE,
  ])
}

export function renderAccounts(accounts: readonly Account[]): string {
  if (accounts.length === 0) return output(['(no accounts)'])
  return accounts.map((account) => output(accountLines(account))).join('\n')
}

/**
 * The body sits between boundary tags. A closing tag inside the body is escaped, so mail cannot end the block early and
 * place text after it that reads as outside the untrusted part.
 */
function untrustedBody(body: MessageBody, html: boolean): string {
  if (!body.fetched) return '(body not fetched yet)'
  const text = (html ? body.html : null) ?? body.text ?? ''
  return [
    UNTRUSTED_OPEN,
    text.replaceAll(/<\/untrusted-mail-content/gi, '<\\/untrusted-mail-content'),
    UNTRUSTED_CLOSE,
  ].join('\n')
}

function summaryLine(message: MessageSummary): string {
  const subject = oneLine(message.subject) || '(no subject)'
  const labels = message.labels.map(oneLine).join(', ')
  return `${message.id}  ${day(message.date)}  ${oneLine(message.from)}  ${subject}  [${labels}]`
}

function messageRows(messages: readonly MessageSummary[]): string[] {
  return messages.length === 0 ? ['(no messages)'] : messages.map(summaryLine)
}

function attachmentsOf(attachments: readonly AttachmentInfo[]): string {
  if (attachments.length === 0) return '-'
  return attachments
    .map(
      (item) =>
        `${item.ordinal} ${oneLine(item.filename ?? 'unnamed')} (${oneLine(item.contentType)})`,
    )
    .join(', ')
}

function accountLines(account: Account): string[] {
  const error = account.lastError ? [`  error: ${oneLine(account.lastError)}`] : []
  return [
    `${account.id}  ${oneLine(account.address)}  ${account.provider}  ${account.status}  via ${account.transport}`,
    `  messages ${account.messages}, bodies pending ${account.bodiesPending}, backlog ${account.backlog}, stored ${account.storedBytes} bytes`,
    `  last sync ${account.lastSyncAt ?? 'never'}, last success ${account.lastSuccessAt ?? 'never'}`,
    ...error,
    ...mailboxLines(account.mailboxes),
  ]
}

function mailboxLines(mailboxes: readonly Mailbox[]): string[] {
  if (mailboxes.length === 0) return ['  no mailboxes yet']
  return mailboxes.map(
    (box) =>
      `  ${oneLine(box.path)}  stored ${box.stored}/${box.providerCount ?? '?'}  pending headers ${box.pendingHeaders}`,
  )
}

function listOf(items: readonly string[]): string {
  return items.length === 0 ? '-' : items.map(oneLine).join(', ')
}

function day(iso: string | null): string {
  return iso === null ? '-' : iso.slice(0, 10)
}

function output(rows: readonly string[]): string {
  return `${rows.join('\n')}\n`
}

export function renderReport(rows: readonly ReportRow[]): string {
  if (rows.length === 0) return output(['(nothing to clean up)'])
  return output(
    rows.map((row) => {
      const reply = row.lastReplyAt === null ? 'never replied' : `replied ${day(row.lastReplyAt)}`
      const rule =
        row.rule === null ? '' : `  rule: ${row.rule.action}${row.rule.archive ? ' +archive' : ''}`
      return `${String(row.messages).padStart(5)}  ${mebibytes(row.bytes)}  ${Math.round(row.unreadShare * 100)}% unread  ${day(row.firstDate)}..${day(row.lastDate)}  ${reply}  unsubscribe: ${row.unsubscribe}  ${oneLine(row.account)}  ${oneLine(row.key)}  ${row.sampleSubjects.map((subject) => `"${oneLine(subject)}"`).join(' ')}${rule}`
    }),
  )
}

export function renderBatch(batch: CleanupBatch): string {
  const sample = batch.sample.map(
    (item) => `  ${item.id}  ${day(item.date)}  ${oneLine(item.subject)}`,
  )
  const result =
    batch.status === 'proposed' || batch.status === 'dismissed'
      ? []
      : [
          `  trashed ${batch.trashed}, failed ${batch.failed}${batch.error ? `, ${oneLine(batch.error)}` : ''}`,
        ]
  return output([
    `batch ${batch.id}  ${batch.status}  ${batch.action}  ${batch.kind} ${oneLine(batch.key)}  ${oneLine(batch.account)}  ${batch.count} messages  unsubscribe: ${batch.unsubscribe}  proposed by ${oneLine(batch.proposedBy)}`,
    ...result,
    ...sample,
  ])
}

export function renderBatches(batches: readonly CleanupBatch[]): string {
  if (batches.length === 0) return output(['(no batches)'])
  return batches.map(renderBatch).join('')
}

const PREVIOUS_KEPT = 'warning: the previous version could not be removed from the provider'

export function renderDraft(draft: Draft): string {
  return output([draftLine(draft)])
}

export function renderDraftChange(change: DraftChange): string {
  return output([draftLine(change.draft), ...(change.previousRemains ? [PREVIOUS_KEPT] : [])])
}

export function renderDrafts(drafts: readonly Draft[]): string {
  if (drafts.length === 0) return output(['(no drafts)'])
  return output(drafts.map(draftLine))
}

function draftLine(draft: Draft): string {
  return `${draft.id}  ${draft.state}  v${draft.version}  ${oneLine(draft.account)}  by ${oneLine(draft.createdBy)}  reply-to ${draft.replyTo ?? '-'}`
}

export function renderLabelChange(change: LabelChange): string {
  const groups = [
    { word: 'added', names: change.added },
    { word: 'removed', names: change.removed },
    { word: 'absent', names: change.absent },
  ]
  const lines = groups
    .filter((group) => group.names.length > 0)
    .map((group) => `${group.word}: ${group.names.map(oneLine).join(', ')}`)
  return output(lines.length === 0 ? ['nothing changed'] : lines)
}

export function renderEvent(event: CalendarEvent): string {
  return output([eventLine(event)])
}

export function renderEvents(events: readonly CalendarEvent[]): string {
  if (events.length === 0) return output(['(no events)'])
  return output(events.map(eventLine))
}

function eventLine(event: CalendarEvent): string {
  return `${event.id}  ${oneLine(event.calendarId)}  ${event.start} -> ${event.end}  ${oneLine(event.title)}  [${oneLine(event.calendarName)}]`
}

export function renderOk(): string {
  return output(['ok'])
}

function mebibytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MiB`.padStart(9)
}
