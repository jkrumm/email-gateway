/**
 * What the sync writes for a batch of header records: the message (one row per identity), its location, its
 * attachments, its thread, its place in the classification queue. Runs inside the caller's transaction.
 */
import type { Sql, Tx } from '../db/client.ts'
import { initialTextStatus } from '../attachments/kinds.ts'
import { hasNoiseRule } from '../cleanup/rules.ts'
import { identityOf } from './identity.ts'
import type { HeaderRecord } from './imap.ts'

/** A message as the provider describes it, without where it sits (an IMAP UID). */
export type MessageRecord = Omit<HeaderRecord, 'uid'>

/** Where an IMAP message sits; the Gmail API has no such place. */
type Placement = { readonly mailbox: string; readonly uid: number }

export type IngestContext = {
  readonly accountId: string
  readonly mailbox: string
  /** Mail dated at or after this is queued for classification. */
  readonly classifyFrom: Date
}

/** Inserts or re-sights one message and its location; returns the message's row id. */
async function upsertMessage(
  tx: Tx,
  accountId: string,
  placement: Placement | null,
  record: MessageRecord,
): Promise<{ id: number; inserted: boolean }> {
  const identity = identityOf(record)
  const addresses = [record.fromAddr, record.fromName ?? '', ...record.to, ...record.cc].join(' ')
  const hasAttachments = record.attachments.some((attachment) => !attachment.inline)
  const labels = record.gmailLabels ?? []
  const [row] = await tx<{ id: number; inserted: boolean }[]>`
    INSERT INTO messages (
      account_id, identity, message_id, in_reply_to, refs, subject, from_addr, from_name, to_addrs, cc_addrs,
      addresses, date, size, has_attachments, flags, provider_labels, list_id, list_unsubscribe, list_unsubscribe_post,
      precedence, auto_submitted
    ) VALUES (
      ${accountId}, ${identity}, ${record.messageId ?? null}, ${record.inReplyTo ?? null},
      ${tx.array([...record.references])}::text[], ${record.subject}, ${record.fromAddr}, ${record.fromName},
      ${tx.array([...record.to])}::text[], ${tx.array([...record.cc])}::text[], ${addresses},
      CASE WHEN ${record.date}::timestamptz > now() THEN now() ELSE ${record.date}::timestamptz END,
      ${record.size}, ${hasAttachments}, ${tx.array([...record.flags])}::text[], ${tx.array([...labels])}::text[],
      ${record.listId ?? null}, ${record.listUnsubscribe ?? null}, ${record.listUnsubscribePost},
      ${record.precedence ?? null}, ${record.autoSubmitted ?? null}
    )
    ON CONFLICT (account_id, identity) DO UPDATE SET
      flags = EXCLUDED.flags,
      provider_labels = CASE WHEN cardinality(EXCLUDED.provider_labels) > 0 THEN EXCLUDED.provider_labels ELSE messages.provider_labels END,
      gone_at = NULL,
      updated_at = now()
    RETURNING id, (xmax = 0) AS inserted
  `
  if (!row) throw new Error('message upsert returned no row')
  if (placement) {
    await tx`UPDATE messages SET imap_seen = true WHERE id = ${row.id} AND NOT imap_seen`
    await tx`
      INSERT INTO locations (account_id, mailbox, uid, message_id)
      VALUES (${accountId}, ${placement.mailbox}, ${placement.uid}, ${row.id})
      ON CONFLICT (account_id, mailbox, uid) DO UPDATE SET message_id = EXCLUDED.message_id
    `
  }
  return row
}

async function insertAttachments(tx: Tx, messageId: number, record: MessageRecord): Promise<void> {
  for (const attachment of record.attachments) {
    await tx`
      INSERT INTO attachments (message_id, ordinal, part, filename, content_type, size, inline, text_status)
      VALUES (${messageId}, ${attachment.ordinal}, ${attachment.part}, ${attachment.filename},
              ${attachment.contentType}, ${attachment.size}, ${attachment.inline}, ${initialTextStatus(attachment)})
      ON CONFLICT (message_id, ordinal) DO NOTHING
    `
  }
}

/**
 * Puts a message into its thread. Gmail names the thread (X-GM-THRID). Otherwise every id the message names (its own
 * Message-ID, In-Reply-To, References) points at one thread; a message that names ids of two threads merges them
 * into the older one, so order of arrival does not matter.
 */
async function linkThread(
  tx: Tx,
  accountId: string,
  messageId: number,
  record: MessageRecord,
): Promise<number> {
  if (record.gmailThreadId) {
    const [thread] = await tx<{ id: number }[]>`
      INSERT INTO threads (account_id, provider_key) VALUES (${accountId}, ${`gm:${record.gmailThreadId}`})
      ON CONFLICT (account_id, provider_key) DO UPDATE SET provider_key = EXCLUDED.provider_key
      RETURNING id
    `
    if (!thread) throw new Error('thread upsert returned no row')
    await tx`UPDATE messages SET thread_id = ${thread.id} WHERE id = ${messageId}`
    return thread.id
  }
  const refs = [
    ...new Set(
      [record.messageId, record.inReplyTo, ...record.references].filter((ref) => ref !== undefined),
    ),
  ]
  const linked =
    refs.length === 0
      ? []
      : await tx<{ thread_id: number }[]>`
          SELECT DISTINCT thread_id FROM thread_refs
          WHERE account_id = ${accountId} AND ref = ANY(${tx.array(refs)}::text[])
          ORDER BY thread_id
        `
  let target = linked[0]?.thread_id
  if (target === undefined) {
    const [created] = await tx<
      { id: number }[]
    >`INSERT INTO threads (account_id) VALUES (${accountId}) RETURNING id`
    if (!created) throw new Error('thread insert returned no row')
    target = created.id
  }
  for (const { thread_id: other } of linked.slice(1)) {
    await tx`UPDATE messages SET thread_id = ${target} WHERE thread_id = ${other}`
    await tx`UPDATE thread_refs SET thread_id = ${target} WHERE thread_id = ${other}`
    await tx`DELETE FROM threads WHERE id = ${other}`
  }
  if (refs.length > 0) {
    await tx`
      INSERT INTO thread_refs (account_id, ref, thread_id)
      SELECT ${accountId}, ref, ${target} FROM unnest(${tx.array(refs)}::text[]) AS ref
      ON CONFLICT (account_id, ref) DO UPDATE SET thread_id = EXCLUDED.thread_id
    `
  }
  await tx`UPDATE messages SET thread_id = ${target} WHERE id = ${messageId}`
  return target
}

/** Writes one batch of header records of one mailbox; returns the ids of the messages it touched. */
export async function ingestHeaders(
  sql: Sql,
  context: IngestContext,
  records: readonly HeaderRecord[],
): Promise<number[]> {
  if (records.length === 0) return []
  return sql.begin(async (tx) => {
    const touched: number[] = []
    for (const record of records) {
      const { id, inserted } = await upsertMessage(
        tx,
        context.accountId,
        { mailbox: context.mailbox, uid: record.uid },
        record,
      )
      touched.push(id)
      if (!inserted) continue
      await insertAttachments(tx, id, record)
      await linkThread(tx, context.accountId, id, record)
      if (await hasNoiseRule(tx, context.accountId, record)) {
        // The owner decided this sender is noise: tiered without a model call, whatever the date.
        await tx`
          INSERT INTO classifications (message_id, status, tier, category, model, topic_status, classified_at)
          VALUES (${id}, 'done', 'noise', 'noise', 'rule:cleanup', 'skipped', now())
          ON CONFLICT (message_id) DO NOTHING
        `
      } else if (record.date && record.date >= context.classifyFrom) {
        await tx`INSERT INTO classifications (message_id) VALUES (${id}) ON CONFLICT (message_id) DO NOTHING`
      }
    }
    return touched
  })
}

/**
 * Recomputes the label set of the given messages from what the provider says: Gmail's X-GM-LABELS, and every folder
 * the message sits in except Gmail's All Mail (which holds every message and labels nothing).
 */
export async function refreshLabels(sql: Sql, messageIds: readonly number[]): Promise<void> {
  if (messageIds.length === 0) return
  const ids = sql.array([...new Set(messageIds)])
  await sql.begin(async (tx) => {
    await tx`DELETE FROM message_labels WHERE message_id = ANY(${ids}::int[])`
    await tx`
      INSERT INTO message_labels (message_id, label)
      SELECT m.id, label FROM messages m, unnest(m.provider_labels) AS label WHERE m.id = ANY(${ids}::int[])
      UNION
      SELECT l.message_id, l.mailbox FROM locations l
      JOIN mailboxes b ON b.account_id = l.account_id AND b.path = l.mailbox
      WHERE l.message_id = ANY(${ids}::int[]) AND b.special_use IS DISTINCT FROM '\\All'
      ON CONFLICT DO NOTHING
    `
  })
}

/**
 * Marks every message of the account that no synced folder holds any more, and returns their ids; a later re-sight
 * clears the mark. Account-wide, not only this pass's removals: a pass that failed after deleting a location left its
 * message unmarked, and the next pass that completes catches it.
 */
export async function markGone(sql: Sql, accountId: string): Promise<number[]> {
  const rows = await sql<{ id: number }[]>`
    UPDATE messages m SET gone_at = now()
    WHERE m.account_id = ${accountId} AND m.gone_at IS NULL
      AND m.imap_seen AND NOT EXISTS (SELECT 1 FROM locations l WHERE l.message_id = m.id)
    RETURNING m.id
  `
  return rows.map((row) => row.id)
}

/** What the Gmail API gave for one message beyond its headers: the parsed body, ready to store. */
export type ApiBody = { readonly text: string | null; readonly html: string | null }

/**
 * Writes one message the Gmail API delivered: the row, attachments, thread, body and its place in the classification
 * queue, with its labels set from the provider's list alone (the API has no folders). Safe to run again: a message the
 * IMAP sync stored first is updated, not duplicated, because both name it by X-GM-MSGID.
 */
export async function ingestApiMessage(
  sql: Sql,
  input: {
    readonly accountId: string
    readonly record: MessageRecord
    readonly body: ApiBody
    readonly classifyFrom: Date
  },
): Promise<number> {
  const { accountId, record, body } = input
  return sql.begin(async (tx) => {
    const { id, inserted } = await upsertMessage(tx, accountId, null, record)
    await tx`
      UPDATE messages SET body_text = ${body.text}, body_html = ${body.html}, body_fetched_at = now(),
        body_error = NULL, gone_at = NULL, size = COALESCE(size, ${record.size}),
        provider_labels = ${tx.array([...(record.gmailLabels ?? [])])}::text[],
        flags = ${tx.array([...record.flags])}::text[], updated_at = now()
      WHERE id = ${id}
    `
    if (inserted) {
      await insertAttachments(tx, id, record)
      await linkThread(tx, accountId, id, record)
      if (record.date && record.date >= input.classifyFrom) {
        await tx`INSERT INTO classifications (message_id) VALUES (${id}) ON CONFLICT (message_id) DO NOTHING`
      }
    }
    await setApiLabels(tx, [id])
    return id
  })
}

/** The label set of Gmail API messages is the provider's list as stored: there are no folders to add. */
export async function setApiLabels(tx: Tx, messageIds: readonly number[]): Promise<void> {
  if (messageIds.length === 0) return
  const ids = tx.array([...new Set(messageIds)])
  await tx`DELETE FROM message_labels WHERE message_id = ANY(${ids}::int[])`
  await tx`
    INSERT INTO message_labels (message_id, label)
    SELECT m.id, label FROM messages m, unnest(m.provider_labels) AS label WHERE m.id = ANY(${ids}::int[])
    ON CONFLICT DO NOTHING
  `
}
