/**
 * Carries out a claimed batch: the one-click unsubscribe, then the move to Trash of exactly the frozen ids, one audit row
 * per message. Provider first, mirror after: a moved message loses its stored location (a Gmail API row gains the TRASH label),
 * and the next sync finds it in Trash. Nothing here sends mail or deletes one.
 */
import type { Sql } from '../db/client.ts'
import { accountId, type AccountConfig } from '../env.ts'
import { hexId } from '../sync/gmail/message.ts'
import { refreshLabels } from '../sync/ingest.ts'
import type { MailWriter } from '../write/mail-writer.ts'
import type { BatchAction, Kind } from './keys.ts'
import { apiRowSql, includesTrash, includesUnsubscribe, mergeAction } from './keys.ts'
import { currentAction, upsertRule } from './rules.ts'
import type { Unsubscribe } from './unsubscribe.ts'

export type ExecuteDeps = {
  readonly sql: Sql
  readonly accounts: readonly AccountConfig[]
  readonly writer: MailWriter
  readonly unsubscribe: Unsubscribe
  readonly log: (line: string) => void
}

type Claimed = {
  id: number
  account_id: string
  kind: Kind
  key: string
  action: BatchAction
  message_ids: number[]
  unsubscribe_message: number | null
  executed_by: string
}

type Located = { message_id: number; mailbox: string; uid: number; uid_validity: number | null }

/** Messages with a copy in a real folder get one location to move from: a label copy follows, the Trash is no source. */
async function primaryLocations(sql: Sql, ids: readonly number[]): Promise<Located[]> {
  return sql<Located[]>`
    SELECT DISTINCT ON (l.message_id) l.message_id, l.mailbox, l.uid, b.uid_validity
    FROM locations l JOIN mailboxes b ON b.account_id = l.account_id AND b.path = l.mailbox
    JOIN messages m ON m.id = l.message_id
    WHERE l.message_id = ANY(${sql.array([...ids])}::int[]) AND m.gone_at IS NULL
      AND b.special_use IS DISTINCT FROM ${'\\Trash'} AND l.mailbox NOT LIKE 'Labels/%'
    ORDER BY l.message_id, l.mailbox, l.uid
  `
}

/** Live messages the Gmail API alone knows (no folder location): moved by label, named by their API id. */
async function apiRows(
  sql: Sql,
  ids: readonly number[],
): Promise<{ message_id: number; id: string }[]> {
  const rows = await sql<{ message_id: number; identity: string }[]>`
    SELECT m.id AS message_id, m.identity FROM messages m
    WHERE m.id = ANY(${sql.array([...ids])}::int[]) AND m.gone_at IS NULL AND ${apiRowSql(sql)}
    ORDER BY m.id
  `
  return rows.map((row) => ({ message_id: row.message_id, id: hexId(row.identity.slice(3)) }))
}

async function audit(
  sql: Sql,
  entry: {
    actor: string
    action: string
    accountId: string
    ids: readonly number[]
    detail: { batch: number; reason?: string; status?: string }
  },
): Promise<void> {
  if (entry.ids.length === 0) return
  await sql`
    INSERT INTO audit (actor, action, account_id, message_id, detail)
    SELECT ${entry.actor}, ${entry.action}, ${entry.accountId}, id, ${sql.json(entry.detail)}
    FROM unnest(${sql.array([...entry.ids])}::int[]) AS id
  `
}

type TrashTally = { trashed: number; failed: number; reason: string | undefined }

/** Adds to the caller's tally group by group, so a failure part-way still reports what was already moved. */
async function trashMessages(
  deps: ExecuteDeps,
  batch: Claimed,
  account: AccountConfig,
  tally: TrashTally,
): Promise<void> {
  const { sql } = deps
  const actor = batch.executed_by
  /** Counts, then updates the mirror, then audits: provider first, mirror after. */
  const settle = async (result: {
    movedIds: readonly number[]
    failedIds: readonly number[]
    reason: string | undefined
    mirror: () => Promise<void>
  }) => {
    // Counted before the mirror is touched: a database error after this point must not hide moves the provider made.
    tally.trashed += result.movedIds.length
    tally.failed += result.failedIds.length
    tally.reason ??= result.reason
    if (result.movedIds.length > 0) {
      await result.mirror()
      await refreshLabels(sql, result.movedIds)
    }
    await audit(sql, {
      actor,
      action: 'trash',
      accountId: batch.account_id,
      ids: result.movedIds,
      detail: { batch: batch.id },
    })
    await audit(sql, {
      actor,
      action: 'trash_failed',
      accountId: batch.account_id,
      ids: result.failedIds,
      detail: { batch: batch.id, reason: result.reason ?? 'not_moved' },
    })
  }
  const located = await primaryLocations(sql, batch.message_ids)
  const groups = Map.groupBy(located, (entry) => entry.mailbox)
  for (const [mailbox, entries] of groups) {
    const outcome = await deps.writer.trash(account, {
      mailbox,
      uidValidity: entries[0]?.uid_validity ?? null,
      uids: entries.map((entry) => entry.uid),
    })
    await settle({
      movedIds: entries
        .filter((entry) => outcome.moved.includes(entry.uid))
        .map((entry) => entry.message_id),
      failedIds: entries
        .filter((entry) => outcome.failed.includes(entry.uid))
        .map((entry) => entry.message_id),
      reason: outcome.reason,
      mirror: async () => {
        await sql`
          DELETE FROM locations WHERE account_id = ${batch.account_id} AND mailbox = ${mailbox}
            AND uid = ANY(${sql.array([...outcome.moved])}::bigint[])
        `
      },
    })
  }
  const api = await apiRows(sql, batch.message_ids)
  if (api.length === 0) return
  const outcome = await deps.writer.trashByApi(
    account,
    api.map((row) => row.id),
  )
  const movedIds = api.filter((row) => outcome.moved.includes(row.id)).map((row) => row.message_id)
  await settle({
    movedIds,
    failedIds: api.filter((row) => outcome.failed.includes(row.id)).map((row) => row.message_id),
    reason: outcome.reason,
    mirror: async () => {
      await sql`
        UPDATE messages SET provider_labels = array_append(provider_labels, ${'TRASH'}), updated_at = now()
        WHERE id = ANY(${sql.array([...movedIds])}::int[]) AND NOT coalesce(${'TRASH'} = ANY(provider_labels), false)
      `
    },
  })
}

async function unsubscribeStep(deps: ExecuteDeps, batch: Claimed): Promise<string> {
  const { sql } = deps
  const [row] =
    batch.unsubscribe_message === null
      ? []
      : await sql<{ list_unsubscribe: string | null }[]>`
          SELECT list_unsubscribe FROM messages WHERE id = ${batch.unsubscribe_message}
        `
  const result = row?.list_unsubscribe
    ? await deps.unsubscribe(row.list_unsubscribe)
    : { ok: false, status: 'no_header' }
  if (batch.unsubscribe_message !== null) {
    await audit(sql, {
      actor: batch.executed_by,
      action: 'unsubscribe',
      accountId: batch.account_id,
      ids: [batch.unsubscribe_message],
      detail: { batch: batch.id, status: result.status },
    })
  }
  return result.status
}

export async function runBatch(deps: ExecuteDeps, id: number): Promise<void> {
  const { sql } = deps
  const [batch] = await sql<Claimed[]>`
    SELECT id, account_id, kind, key, action, message_ids, unsubscribe_message, executed_by
    FROM cleanup_batches WHERE id = ${id} AND status = 'running'
  `
  if (!batch) return
  const finish = async (fields: {
    trashed: number
    failed: number
    unsubscribeStatus: string | null
    error: string | null
  }) => {
    const ok = fields.error !== 'rule_failed' && (fields.error === null || fields.trashed > 0)
    await sql`
      UPDATE cleanup_batches SET status = ${ok ? 'executed' : 'failed'}, trashed = ${fields.trashed},
        failed = ${fields.failed}, unsubscribe_status = ${fields.unsubscribeStatus}, error = ${fields.error},
        executed_at = now()
      WHERE id = ${id}
    `
  }
  const account = deps.accounts.find((candidate) => accountId(candidate) === batch.account_id)
  if (!account) {
    await finish({
      trashed: 0,
      failed: 0,
      unsubscribeStatus: null,
      error: 'account_not_configured',
    })
    return
  }
  await sql`
    INSERT INTO audit (actor, action, account_id, detail)
    VALUES (${batch.executed_by}, 'cleanup_execute', ${batch.account_id}, ${sql.json({ batch: batch.id })})
  `
  let unsubscribeStatus: string | null = null
  if (includesUnsubscribe(batch.action)) unsubscribeStatus = await unsubscribeStep(deps, batch)
  const tally: TrashTally = { trashed: 0, failed: 0, reason: undefined }
  if (includesTrash(batch.action)) {
    await trashMessages(deps, batch, account, tally).catch((error: unknown) => {
      tally.failed = batch.message_ids.length - tally.trashed
      tally.reason ??= error instanceof Error ? error.name : 'unknown'
    })
  }
  const trashWorked = includesTrash(batch.action) && tally.trashed > 0
  const unsubscribeWorked = includesUnsubscribe(batch.action) && unsubscribeStatus === 'sent'
  const worked = trashWorked || unsubscribeWorked
  // The rule records what happened: a failed unsubscribe leaves the sender trashed, not unsubscribed.
  const done: BatchAction | undefined =
    trashWorked && unsubscribeWorked
      ? 'trash_unsubscribe'
      : trashWorked
        ? 'trash'
        : unsubscribeWorked
          ? 'unsubscribe'
          : undefined
  // The rule goes in before the status: whoever reads the batch as executed finds its rule. A rule write that throws
  // still stores the tally, since the mail has moved by then, on a batch that reads failed.
  let ruleWritten = false
  try {
    if (done) {
      const previous = await currentAction(sql, batch.account_id, batch.kind, batch.key)
      await upsertRule(sql, {
        accountId: batch.account_id,
        kind: batch.kind,
        key: batch.key,
        action: mergeAction(previous, done),
        actor: batch.executed_by,
      })
    }
    ruleWritten = true
  } finally {
    await finish({
      trashed: tally.trashed,
      failed: tally.failed,
      unsubscribeStatus,
      error: !ruleWritten
        ? 'rule_failed'
        : worked
          ? null
          : (tally.reason ?? unsubscribeStatus ?? 'nothing_done'),
    })
  }
  deps.log(`[cleanup] batch ${batch.id}: ${tally.trashed} trashed, ${tally.failed} failed`)
}

/** Work in flight, so a drain can wait for it. */
export function createBackground() {
  const running = new Set<Promise<void>>()
  return {
    track(work: Promise<void>): void {
      running.add(work)
      void work.finally(() => running.delete(work))
    },
    async drain(): Promise<void> {
      await Promise.allSettled(running)
    },
  }
}
export type Background = ReturnType<typeof createBackground>
