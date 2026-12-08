/**
 * The read model the API serves: accounts with their sync state, search, a message, a thread, a topic. Every query
 * hides messages no synced folder holds any more (gone_at).
 */
import type { Sql } from '../db/client.ts'

export type MailboxStatus = {
  path: string
  providerCount: number | null
  stored: number
  pendingHeaders: number
  lastSyncedAt: string | null
}

export type AccountStatus = {
  id: string
  provider: 'proton' | 'gmail'
  address: string
  /** 'reauth_required': Google refused the stored credential; the owner opens the consent link again. */
  status: 'pending' | 'syncing' | 'ok' | 'error' | 'reauth_required'
  /** How the account is read now: the Gmail API with a valid credential, IMAP otherwise. */
  transport: 'gmail_api' | 'imap'
  lastError: string | null
  lastSyncAt: string | null
  lastSuccessAt: string | null
  backfillStartedAt: string | null
  headersCompleteAt: string | null
  bodiesCompleteAt: string | null
  messages: number
  storedBytes: number
  bodiesPending: number
  /** Gmail API ids named and not yet stored. */
  backlog: number
  mailboxes: MailboxStatus[]
}

export type MessageSummary = {
  id: number
  account: string
  subject: string
  from: string
  fromName: string | null
  to: string[]
  date: string | null
  labels: string[]
  hasAttachments: boolean
  threadId: number | null
  topicId: number | null
  tier: string | null
  category: string | null
  snippet: string | null
}

export type AttachmentInfo = {
  ordinal: number
  filename: string | null
  contentType: string
  size: number | null
  inline: boolean
  sha256: string | null
  textStatus: 'pending' | 'done' | 'scan' | 'skipped' | 'failed'
  /** whether the documents inbox has it: exported, duplicate (same bytes exported before), failed, skipped_boilerplate (terms, cancellation or privacy page); null when never tried */
  exportStatus: 'exported' | 'duplicate' | 'failed' | 'skipped_boilerplate' | null
}

export type TopicDocument = {
  messageId: number
  ordinal: number
  filename: string | null
  sha256: string
  name: string | null
  status: 'exported' | 'duplicate'
  date: string | null
}

export type ClassificationInfo = {
  category: string | null
  priority: string | null
  actionRequired: boolean | null
  summary: string | null
  suggestedAction: string | null
  language: string | null
  tier: string | null
  model: string | null
  classifiedAt: string | null
}

export type MessageDetail = MessageSummary & {
  cc: string[]
  messageId: string | null
  inReplyTo: string | null
  references: string[]
  flags: string[]
  size: number | null
  listId: string | null
  listUnsubscribe: string | null
  body: { untrusted: true; fetched: boolean; text: string | null; html: string | null }
  attachments: AttachmentInfo[]
  classification: ClassificationInfo | null
}

export type TopicSummary = {
  id: number
  title: string
  summary: string | null
  state: 'open' | 'closed'
  importance: number
  firstDate: string | null
  lastDate: string | null
  messages: number
  /** The accounts the topic's messages are in: one matter, whichever mailbox it reached. */
  accounts: string[]
}

export type SearchFilters = {
  q?: string | undefined
  from?: string | undefined
  to?: string | undefined
  after?: string | undefined
  before?: string | undefined
  account?: string | undefined
  folder?: string | undefined
  label?: string | undefined
  hasAttachment?: boolean | undefined
  tier?: string | undefined
  topic?: number | undefined
  thread?: number | undefined
  limit: number
  offset: number
}

const iso = (value: Date | null) => (value ? value.toISOString() : null)

/** A user's text as a LIKE pattern that matches it anywhere, its wildcards taken literally. */
export function containsPattern(text: string): string {
  return `%${text.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
}

export async function listAccounts(sql: Sql): Promise<AccountStatus[]> {
  const accounts = await sql<
    {
      id: string
      provider: 'proton' | 'gmail'
      address: string
      status: Exclude<AccountStatus['status'], 'reauth_required'>
      credential: 'none' | 'valid' | 'invalid'
      backlog: number
      last_error: string | null
      last_sync_at: Date | null
      last_success_at: Date | null
      backfill_started_at: Date | null
      headers_complete_at: Date | null
      bodies_complete_at: Date | null
      messages: number
      stored_bytes: number
      bodies_pending: number
    }[]
  >`
    SELECT a.*,
      (SELECT count(*) FROM messages m WHERE m.account_id = a.id AND m.gone_at IS NULL) AS messages,
      -- Column by column: pg_column_size reads a TOASTed column's stored size without fetching it, while a whole row
      -- (m.*) fetches every body of the mailbox and took this request past the listener's idle timeout.
      (SELECT coalesce(sum(coalesce(pg_column_size(m.body_text), 0) + coalesce(pg_column_size(m.body_html), 0)
          + coalesce(pg_column_size(m.search), 0)), 0)
        FROM messages m WHERE m.account_id = a.id) AS stored_bytes,
      (SELECT count(*) FROM messages m WHERE m.account_id = a.id AND m.gone_at IS NULL AND m.body_fetched_at IS NULL)
        AS bodies_pending,
      (SELECT count(*) FROM gmail_backlog b WHERE b.account_id = a.id AND b.kind = 'new' AND b.attempts < 5) AS backlog,
      CASE WHEN c.account_id IS NULL THEN 'none' WHEN c.invalid_at IS NULL THEN 'valid' ELSE 'invalid' END AS credential
    FROM accounts a LEFT JOIN google_credentials c ON c.account_id = a.id ORDER BY a.provider DESC, a.address
  `
  const mailboxes = await sql<
    {
      account_id: string
      path: string
      provider_count: number | null
      pending_headers: number
      last_synced_at: Date | null
      stored: number
    }[]
  >`
    SELECT b.account_id, b.path, b.provider_count, b.pending_headers, b.last_synced_at,
      (SELECT count(*) FROM locations l WHERE l.account_id = b.account_id AND l.mailbox = b.path) AS stored
    FROM mailboxes b ORDER BY b.account_id, (b.path = 'INBOX') DESC, b.path
  `
  return accounts.map((account) => ({
    id: account.id,
    provider: account.provider,
    address: account.address,
    status: account.credential === 'invalid' ? 'reauth_required' : account.status,
    transport:
      account.provider === 'gmail' && account.credential === 'valid' ? 'gmail_api' : 'imap',
    lastError: account.last_error,
    lastSyncAt: iso(account.last_sync_at),
    lastSuccessAt: iso(account.last_success_at),
    backfillStartedAt: iso(account.backfill_started_at),
    headersCompleteAt: iso(account.headers_complete_at),
    bodiesCompleteAt: iso(account.bodies_complete_at),
    messages: account.messages,
    storedBytes: account.stored_bytes,
    bodiesPending: account.bodies_pending,
    backlog: account.backlog,
    mailboxes: mailboxes
      .filter((mailbox) => mailbox.account_id === account.id)
      .map((mailbox) => ({
        path: mailbox.path,
        providerCount: mailbox.provider_count,
        stored: mailbox.stored,
        pendingHeaders: mailbox.pending_headers,
        lastSyncedAt: iso(mailbox.last_synced_at),
      })),
  }))
}

type SummaryRow = {
  id: number
  address: string
  subject: string
  from_addr: string
  from_name: string | null
  to_addrs: string[]
  date: Date | null
  labels: string[]
  has_attachments: boolean
  thread_id: number | null
  topic_id: number | null
  tier: string | null
  category: string | null
  snippet: string | null
}

const toSummary = (row: SummaryRow): MessageSummary => ({
  id: row.id,
  account: row.address,
  subject: row.subject,
  from: row.from_addr,
  fromName: row.from_name,
  to: row.to_addrs,
  date: iso(row.date),
  labels: row.labels,
  hasAttachments: row.has_attachments,
  threadId: row.thread_id,
  topicId: row.topic_id,
  tier: row.tier,
  category: row.category,
  snippet: row.snippet,
})

const HEADLINE = 'MaxFragments=1, MaxWords=24, MinWords=8, StartSel=«, StopSel=»'

function summaryColumns(sql: Sql, q: string | undefined) {
  // A hit in the body shows the body; a message found only by an attachment shows that attachment's name and passage.
  const snippet = q
    ? sql`CASE WHEN m.search @@ websearch_to_tsquery('simple', ${q})
        THEN ts_headline('simple', left(coalesce(m.body_text, ''), 20000), websearch_to_tsquery('simple', ${q}), ${HEADLINE})
        ELSE (
          SELECT coalesce(x.filename, 'attachment') || ': '
            || ts_headline('simple', left(coalesce(x.text_content, x.filename, ''), 20000), websearch_to_tsquery('simple', ${q}), ${HEADLINE})
          FROM attachments x WHERE x.message_id = m.id AND x.search @@ websearch_to_tsquery('simple', ${q})
          ORDER BY x.ordinal LIMIT 1
        ) END`
    : sql`left(regexp_replace(coalesce(m.body_text, ''), '[[:space:]]+', ' ', 'g'), 160)`
  return sql`
    m.id, a.address, m.subject, m.from_addr, m.from_name, m.to_addrs, m.date, m.has_attachments, m.thread_id, m.topic_id,
    c.tier, c.category,
    ARRAY(SELECT l.label FROM message_labels l WHERE l.message_id = m.id ORDER BY l.label) AS labels,
    ${snippet} AS snippet
  `
}

function conditions(sql: Sql, filters: SearchFilters) {
  const where = [sql`m.gone_at IS NULL`]
  if (filters.q) {
    where.push(sql`(m.search @@ websearch_to_tsquery('simple', ${filters.q}) OR EXISTS (
      SELECT 1 FROM attachments x WHERE x.message_id = m.id AND x.search @@ websearch_to_tsquery('simple', ${filters.q})
    ))`)
  }
  if (filters.from) {
    const pattern = containsPattern(filters.from)
    where.push(sql`(m.from_addr ILIKE ${pattern} OR m.from_name ILIKE ${pattern})`)
  }
  if (filters.to) {
    where.push(
      sql`EXISTS (SELECT 1 FROM unnest(m.to_addrs || m.cc_addrs) AS r WHERE r ILIKE ${containsPattern(filters.to)})`,
    )
  }
  if (filters.after) where.push(sql`m.date >= ${filters.after}::timestamptz`)
  if (filters.before) where.push(sql`m.date < ${filters.before}::timestamptz`)
  if (filters.account)
    where.push(sql`(a.address = lower(${filters.account}) OR a.id = ${filters.account})`)
  if (filters.folder) {
    where.push(
      sql`EXISTS (SELECT 1 FROM locations lo WHERE lo.message_id = m.id AND lo.mailbox = ${filters.folder})`,
    )
  }
  if (filters.label) {
    // Case and a leading backslash do not matter: label=inbox finds Proton's INBOX and Gmail's \\Inbox.
    where.push(sql`EXISTS (
      SELECT 1 FROM message_labels ml WHERE ml.message_id = m.id
        AND lower(ltrim(ml.label, '\\')) = lower(ltrim(${filters.label}, '\\'))
    )`)
  }
  if (filters.hasAttachment !== undefined)
    where.push(sql`m.has_attachments = ${filters.hasAttachment}`)
  if (filters.tier) where.push(sql`c.tier = ${filters.tier}`)
  if (filters.topic !== undefined) where.push(sql`m.topic_id = ${filters.topic}`)
  if (filters.thread !== undefined) where.push(sql`m.thread_id = ${filters.thread}`)
  return where.reduce((all, next) => sql`${all} AND ${next}`)
}

export async function searchMessages(
  sql: Sql,
  filters: SearchFilters,
): Promise<{ total: number; messages: MessageSummary[] }> {
  const order = filters.q
    ? sql`greatest(
        ts_rank(m.search, websearch_to_tsquery('simple', ${filters.q})),
        coalesce((SELECT max(ts_rank(x.search, websearch_to_tsquery('simple', ${filters.q})))
                  FROM attachments x WHERE x.message_id = m.id), 0)
      ) DESC, m.date DESC NULLS LAST`
    : sql`m.date DESC NULLS LAST, m.id DESC`
  const rows = await sql<(SummaryRow & { total: number })[]>`
    SELECT ${summaryColumns(sql, filters.q)}, count(*) OVER () AS total
    FROM messages m
    JOIN accounts a ON a.id = m.account_id
    LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
    WHERE ${conditions(sql, filters)}
    ORDER BY ${order}
    LIMIT ${filters.limit} OFFSET ${filters.offset}
  `
  if (rows.length === 0 && filters.offset > 0) {
    const [count] = await sql<{ total: number }[]>`
      SELECT count(*) AS total FROM messages m JOIN accounts a ON a.id = m.account_id
      LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
      WHERE ${conditions(sql, filters)}
    `
    return { total: count?.total ?? 0, messages: [] }
  }
  return { total: rows[0]?.total ?? 0, messages: rows.map(toSummary) }
}

export async function getMessage(
  sql: Sql,
  id: number,
  options: { html: boolean },
): Promise<MessageDetail | null> {
  const [row] = await sql<
    (SummaryRow & {
      cc_addrs: string[]
      message_id: string | null
      in_reply_to: string | null
      refs: string[]
      flags: string[]
      size: number | null
      list_id: string | null
      list_unsubscribe: string | null
      body_text: string | null
      body_html: string | null
      body_fetched_at: Date | null
      c_priority: string | null
      c_action_required: boolean | null
      c_summary: string | null
      c_suggested_action: string | null
      c_language: string | null
      c_model: string | null
      c_classified_at: Date | null
      c_status: string | null
    })[]
  >`
    SELECT ${summaryColumns(sql, undefined)}, m.cc_addrs, m.message_id, m.in_reply_to, m.refs, m.flags, m.size,
      m.list_id, m.list_unsubscribe, m.body_text, m.body_html, m.body_fetched_at,
      c.priority AS c_priority, c.action_required AS c_action_required, c.summary AS c_summary,
      c.suggested_action AS c_suggested_action, c.language AS c_language, c.model AS c_model,
      c.classified_at AS c_classified_at, c.status AS c_status
    FROM messages m
    JOIN accounts a ON a.id = m.account_id
    LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
    WHERE m.id = ${id} AND m.gone_at IS NULL
  `
  if (!row) return null
  return {
    ...toSummary(row),
    cc: row.cc_addrs,
    messageId: row.message_id,
    inReplyTo: row.in_reply_to,
    references: row.refs,
    flags: row.flags,
    size: row.size,
    listId: row.list_id,
    listUnsubscribe: row.list_unsubscribe,
    body: {
      untrusted: true,
      fetched: row.body_fetched_at !== null,
      text: row.body_text,
      html: options.html ? row.body_html : null,
    },
    attachments: await listAttachments(sql, id),
    classification:
      row.c_status === 'done'
        ? {
            category: row.category,
            priority: row.c_priority,
            actionRequired: row.c_action_required,
            summary: row.c_summary,
            suggestedAction: row.c_suggested_action,
            language: row.c_language,
            tier: row.tier,
            model: row.c_model,
            classifiedAt: iso(row.c_classified_at),
          }
        : null,
  }
}

export async function listAttachments(sql: Sql, messageId: number): Promise<AttachmentInfo[]> {
  const rows = await sql<
    {
      ordinal: number
      filename: string | null
      content_type: string
      size: number | null
      inline: boolean
      sha256: string | null
      text_status: AttachmentInfo['textStatus']
      export_status: AttachmentInfo['exportStatus']
    }[]
  >`
    SELECT t.ordinal, t.filename, t.content_type, t.size, t.inline, t.sha256, t.text_status, e.status AS export_status
    FROM attachments t
    LEFT JOIN attachment_exports e ON e.message_id = t.message_id AND e.ordinal = t.ordinal
    WHERE t.message_id = ${messageId} ORDER BY t.ordinal
  `
  return rows.map((row) => ({
    ordinal: row.ordinal,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    inline: row.inline,
    sha256: row.sha256,
    textStatus: row.text_status,
    exportStatus: row.export_status,
  }))
}

/** The text read from one attachment, for agents; null when the attachment does not exist. */
export async function attachmentText(
  sql: Sql,
  id: number,
  ordinal: number,
): Promise<{
  status: AttachmentInfo['textStatus']
  pages: number | null
  text: string | null
} | null> {
  const [row] = await sql<
    {
      text_status: AttachmentInfo['textStatus']
      text_pages: number | null
      text_content: string | null
    }[]
  >`
    SELECT t.text_status, t.text_pages, t.text_content
    FROM attachments t JOIN messages m ON m.id = t.message_id
    WHERE t.message_id = ${id} AND t.ordinal = ${ordinal} AND m.gone_at IS NULL
  `
  return row ? { status: row.text_status, pages: row.text_pages, text: row.text_content } : null
}

/** The documents a topic's messages handed to the documents inbox (and the ones recognised as already there). */
async function topicDocuments(sql: Sql, topicId: number): Promise<TopicDocument[]> {
  const rows = await sql<
    {
      message_id: number
      ordinal: number
      filename: string | null
      sha256: string
      name: string | null
      status: 'exported' | 'duplicate'
      date: Date | null
    }[]
  >`
    SELECT e.message_id, e.ordinal, t.filename, e.sha256, e.name, e.status, m.date
    FROM attachment_exports e
    JOIN attachments t ON t.message_id = e.message_id AND t.ordinal = e.ordinal
    JOIN messages m ON m.id = e.message_id
    WHERE m.topic_id = ${topicId} AND m.gone_at IS NULL AND e.status IN ('exported', 'duplicate')
    ORDER BY m.date ASC NULLS FIRST, e.message_id, e.ordinal
  `
  return rows.map((row) => ({
    messageId: row.message_id,
    ordinal: row.ordinal,
    filename: row.filename,
    sha256: row.sha256,
    name: row.name,
    status: row.status,
    date: iso(row.date),
  }))
}

export async function messageExists(sql: Sql, id: number): Promise<boolean> {
  const [row] = await sql`SELECT 1 FROM messages WHERE id = ${id} AND gone_at IS NULL`
  return row !== undefined
}

/** An IMAP place (mailbox and UID), or a Gmail API id: the provider is fetched the way the account is synced. */
export type Location =
  | { kind: 'imap'; accountId: string; mailbox: string; uid: number }
  | { kind: 'gmail'; accountId: string; providerId: string }

/** Where to fetch a message from on the provider: its Gmail id when the account runs on the API, else the inbox first. */
export async function locate(sql: Sql, id: number): Promise<Location | null> {
  const [api] = await sql<{ account_id: string; identity: string }[]>`
    SELECT m.account_id, m.identity FROM messages m
    JOIN google_credentials c ON c.account_id = m.account_id AND c.invalid_at IS NULL
    WHERE m.id = ${id} AND m.gone_at IS NULL AND m.identity LIKE 'gm:%'
  `
  if (api) {
    return {
      kind: 'gmail',
      accountId: api.account_id,
      providerId: BigInt(api.identity.slice(3)).toString(16),
    }
  }
  const [row] = await sql<{ account_id: string; mailbox: string; uid: number }[]>`
    SELECT l.account_id, l.mailbox, l.uid FROM locations l JOIN messages m ON m.id = l.message_id
    WHERE l.message_id = ${id} AND m.gone_at IS NULL
    ORDER BY (l.mailbox = 'INBOX') DESC, l.mailbox LIMIT 1
  `
  return row
    ? { kind: 'imap', accountId: row.account_id, mailbox: row.mailbox, uid: row.uid }
    : null
}

export type AttachmentPart = {
  part: string
  ordinal: number
  filename: string | null
  contentType: string
  sha256: string | null
}

export async function attachmentPart(
  sql: Sql,
  id: number,
  ordinal: number,
): Promise<AttachmentPart | null> {
  const [row] = await sql<
    { part: string; filename: string | null; content_type: string; sha256: string | null }[]
  >`
    SELECT part, filename, content_type, sha256 FROM attachments WHERE message_id = ${id} AND ordinal = ${ordinal}
  `
  return row
    ? {
        part: row.part,
        ordinal,
        filename: row.filename,
        contentType: row.content_type,
        sha256: row.sha256,
      }
    : null
}

export async function getThread(
  sql: Sql,
  id: number,
): Promise<{ id: number; account: string; messages: MessageSummary[] } | null> {
  const [thread] = await sql<{ id: number; address: string }[]>`
    SELECT t.id, a.address FROM threads t JOIN accounts a ON a.id = t.account_id WHERE t.id = ${id}
  `
  if (!thread) return null
  const rows = await sql<SummaryRow[]>`
    SELECT ${summaryColumns(sql, undefined)}
    FROM messages m JOIN accounts a ON a.id = m.account_id
    LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
    WHERE m.thread_id = ${id} AND m.gone_at IS NULL
    ORDER BY m.date ASC NULLS FIRST, m.id
  `
  return { id: thread.id, account: thread.address, messages: rows.map(toSummary) }
}

type TopicRow = {
  id: number
  title: string
  summary: string | null
  state: 'open' | 'closed'
  importance: number
  first_date: Date | null
  last_date: Date | null
  messages: number
  accounts: string[]
}

const toTopic = (row: TopicRow): TopicSummary => ({
  id: row.id,
  title: row.title,
  summary: row.summary,
  state: row.state,
  importance: row.importance,
  firstDate: iso(row.first_date),
  lastDate: iso(row.last_date),
  messages: row.messages,
  accounts: row.accounts,
})

export async function listTopics(
  sql: Sql,
  options: { state: 'open' | 'closed' | undefined; limit: number },
): Promise<TopicSummary[]> {
  const rows = await sql<TopicRow[]>`
    SELECT t.*, (SELECT count(*) FROM messages m WHERE m.topic_id = t.id AND m.gone_at IS NULL) AS messages,
      ARRAY(SELECT DISTINCT a.address FROM messages m JOIN accounts a ON a.id = m.account_id
        WHERE m.topic_id = t.id AND m.gone_at IS NULL ORDER BY a.address) AS accounts
    FROM topics t
    WHERE ${options.state ? sql`t.state = ${options.state}` : sql`true`}
    ORDER BY t.importance DESC, t.last_date DESC NULLS LAST
    LIMIT ${options.limit}
  `
  return rows.map(toTopic)
}

export async function getTopic(
  sql: Sql,
  id: number,
): Promise<
  (TopicSummary & { messages_list: MessageSummary[]; documents: TopicDocument[] }) | null
> {
  const [row] = await sql<TopicRow[]>`
    SELECT t.*, (SELECT count(*) FROM messages m WHERE m.topic_id = t.id AND m.gone_at IS NULL) AS messages,
      ARRAY(SELECT DISTINCT a.address FROM messages m JOIN accounts a ON a.id = m.account_id
        WHERE m.topic_id = t.id AND m.gone_at IS NULL ORDER BY a.address) AS accounts
    FROM topics t WHERE t.id = ${id}
  `
  if (!row) return null
  const messages = await sql<SummaryRow[]>`
    SELECT ${summaryColumns(sql, undefined)}
    FROM messages m JOIN accounts a ON a.id = m.account_id
    LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
    WHERE m.topic_id = ${id} AND m.gone_at IS NULL
    ORDER BY m.date ASC NULLS FIRST, m.id
  `
  return {
    ...toTopic(row),
    messages_list: messages.map(toSummary),
    documents: await topicDocuments(sql, id),
  }
}
