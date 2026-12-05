/**
 * A batch is a proposal with its preview frozen: the message ids the owner will see are the ids that run. Anyone with a
 * token can propose; only the owner session executes (the route checks).
 */
import type { Sql } from '../db/client.ts'
import {
  includesUnsubscribe,
  liveSql,
  listKeySql,
  ownAddressSql,
  type BatchAction,
  type Kind,
} from './keys.ts'
import { currentAction, normalizeKey, resolveAccount } from './rules.ts'
import { offerOf, reportDateSql, type UnsubscribeOffer } from './report.ts'

const BATCH_LIMIT = 20_000
const SAMPLE = 5

export type BatchStatus = 'proposed' | 'running' | 'executed' | 'failed' | 'dismissed'

export type BatchView = {
  id: number
  account: string
  kind: Kind
  key: string
  action: BatchAction
  status: BatchStatus
  count: number
  sample: { id: number; subject: string; date: string | null }[]
  unsubscribe: UnsubscribeOffer
  proposedBy: string
  executedBy: string | null
  trashed: number
  failed: number
  unsubscribeStatus: string | null
  error: string | null
  createdAt: string
  executedAt: string | null
}

export type ProposeInput = {
  account: string
  kind: Kind
  key: string
  action: BatchAction
  actor: string
}

export type ProposeResult =
  | { ok: true; batch: BatchView }
  | {
      ok: false
      reason:
        | 'no_account'
        | 'bad_key'
        | 'own_address'
        | 'kept'
        | 'empty'
        | 'too_large'
        | 'no_one_click'
    }

type BatchRow = {
  id: number
  address: string
  kind: Kind
  key: string
  action: BatchAction
  status: BatchStatus
  count: number
  unsubscribe_message: number | null
  proposed_by: string
  executed_by: string | null
  trashed: number
  failed: number
  unsubscribe_status: string | null
  error: string | null
  created_at: Date
  executed_at: Date | null
  header: string | null
  post: boolean | null
}

export async function proposeBatch(sql: Sql, input: ProposeInput): Promise<ProposeResult> {
  const account = await resolveAccount(sql, input.account)
  if (!account) return { ok: false, reason: 'no_account' }
  const key = normalizeKey(input.kind, input.key)
  if (key === undefined) return { ok: false, reason: 'bad_key' }
  if (input.kind === 'sender') {
    const [sender] = await sql<
      { own: boolean }[]
    >`SELECT ${ownAddressSql(sql, sql`${key}::text`)} AS own`
    if (sender?.own) return { ok: false, reason: 'own_address' }
  }
  if ((await currentAction(sql, account.id, input.kind, key)) === 'keep') {
    return { ok: false, reason: 'kept' }
  }
  const match = input.kind === 'list' ? sql`${listKeySql(sql)} = ${key}` : sql`m.from_addr = ${key}`
  const rows = await sql<
    { id: number; list_unsubscribe: string | null; list_unsubscribe_post: boolean }[]
  >`
    SELECT m.id, m.list_unsubscribe, m.list_unsubscribe_post FROM messages m
    WHERE m.account_id = ${account.id} AND ${liveSql(sql)} AND ${match}
    ORDER BY ${reportDateSql(sql)} DESC NULLS LAST, m.id DESC
    LIMIT ${BATCH_LIMIT + 1}
  `
  if (rows.length === 0) return { ok: false, reason: 'empty' }
  if (rows.length > BATCH_LIMIT) return { ok: false, reason: 'too_large' }
  const oneClick = rows.find(
    (row) => offerOf(row.list_unsubscribe, row.list_unsubscribe_post) === 'one_click',
  )
  if (includesUnsubscribe(input.action) && !oneClick) return { ok: false, reason: 'no_one_click' }
  const batch = await sql.begin(async (tx) => {
    const [created] = await tx<{ id: number }[]>`
      INSERT INTO cleanup_batches (account_id, kind, key, action, message_ids, unsubscribe_message, proposed_by)
      VALUES (${account.id}, ${input.kind}, ${key}, ${input.action}, ${tx.array(rows.map((row) => row.id))}::int[],
        ${oneClick?.id ?? null}, ${input.actor})
      RETURNING id
    `
    if (!created) throw new Error('batch insert returned no row')
    await tx`
      INSERT INTO audit (actor, action, account_id, detail)
      VALUES (${input.actor}, 'cleanup_propose', ${account.id}, ${tx.json({ batch: created.id })})
    `
    return created.id
  })
  const view = await getBatch(sql, batch)
  if (!view) throw new Error('batch vanished after insert')
  return { ok: true, batch: view }
}

const SELECT_BATCH = (sql: Sql) => sql`
  SELECT b.id, a.address, b.kind, b.key, b.action, b.status, cardinality(b.message_ids) AS count, b.unsubscribe_message,
    b.proposed_by, b.executed_by, b.trashed, b.failed, b.unsubscribe_status, b.error, b.created_at, b.executed_at,
    u.list_unsubscribe AS header, u.list_unsubscribe_post AS post
  FROM cleanup_batches b JOIN accounts a ON a.id = b.account_id
  LEFT JOIN messages u ON u.id = b.unsubscribe_message
`

async function toView(sql: Sql, rows: BatchRow[]): Promise<BatchView[]> {
  const views: BatchView[] = []
  for (const row of rows) {
    const sample = await sql<{ id: number; subject: string; date: Date | null }[]>`
      SELECT m.id, m.subject, m.date FROM messages m
      WHERE m.id IN (SELECT unnest(message_ids) FROM cleanup_batches WHERE id = ${row.id})
      ORDER BY m.date DESC NULLS LAST, m.id DESC LIMIT ${SAMPLE}
    `
    views.push({
      id: row.id,
      account: row.address,
      kind: row.kind,
      key: row.key,
      action: row.action,
      status: row.status,
      count: row.count,
      sample: sample.map((message) => ({
        id: message.id,
        subject: message.subject,
        date: message.date ? message.date.toISOString() : null,
      })),
      unsubscribe: offerOf(row.header, row.post),
      proposedBy: row.proposed_by,
      executedBy: row.executed_by,
      trashed: row.trashed,
      failed: row.failed,
      unsubscribeStatus: row.unsubscribe_status,
      error: row.error,
      createdAt: row.created_at.toISOString(),
      executedAt: row.executed_at ? row.executed_at.toISOString() : null,
    })
  }
  return views
}

export async function getBatch(sql: Sql, id: number): Promise<BatchView | undefined> {
  const rows = await sql<BatchRow[]>`${SELECT_BATCH(sql)} WHERE b.id = ${id}`
  return (await toView(sql, rows))[0]
}

export async function listBatches(
  sql: Sql,
  options: { status?: BatchStatus | undefined; limit: number },
): Promise<BatchView[]> {
  const rows = await sql<BatchRow[]>`
    ${SELECT_BATCH(sql)}
    WHERE ${options.status ? sql`b.status = ${options.status}` : sql`true`}
    ORDER BY b.created_at DESC, b.id DESC LIMIT ${options.limit}
  `
  return toView(sql, rows)
}

/** proposed to running, once: a second execute of the same batch finds nothing to claim. */
export async function claimBatch(
  sql: Sql,
  id: number,
  actor: string,
): Promise<'claimed' | 'not_found' | 'not_proposed'> {
  const claimed = await sql`
    UPDATE cleanup_batches SET status = 'running', executed_by = ${actor}
    WHERE id = ${id} AND status = 'proposed' RETURNING id
  `
  if (claimed.length > 0) return 'claimed'
  const [exists] = await sql`SELECT 1 FROM cleanup_batches WHERE id = ${id}`
  return exists ? 'not_proposed' : 'not_found'
}

export async function dismissBatch(
  sql: Sql,
  id: number,
): Promise<'dismissed' | 'not_found' | 'not_proposed'> {
  const dismissed = await sql`
    UPDATE cleanup_batches SET status = 'dismissed' WHERE id = ${id} AND status = 'proposed' RETURNING id
  `
  if (dismissed.length > 0) return 'dismissed'
  const [exists] = await sql`SELECT 1 FROM cleanup_batches WHERE id = ${id}`
  return exists ? 'not_proposed' : 'not_found'
}

/** A batch that was running when the process stopped: its moves are audited message by message, so it is closed, not resumed. */
export async function failInterrupted(sql: Sql): Promise<number> {
  const rows = await sql`
    UPDATE cleanup_batches SET status = 'failed', error = 'interrupted', executed_at = now()
    WHERE status = 'running' RETURNING id
  `
  return rows.length
}
