import type {
  Account,
  AttachmentInfo,
  AttachmentText,
  CleanupBatch,
  ReportRow,
  Mailbox,
  Message,
  MessageBody,
  MessageSummary,
  SearchResult,
  Thread,
  Topic,
  TopicDetail,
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

export function renderTopics(topics: readonly Topic[]): string {
  if (topics.length === 0) return output(['(no topics)'])
  return output(
    topics.map(
      (topic) =>
        `${topic.id}  ${topic.state}  ${day(topic.lastDate)}  ${topic.messages} messages  ${oneLine(topic.title)}`,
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

function mebibytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MiB`.padStart(9)
}
