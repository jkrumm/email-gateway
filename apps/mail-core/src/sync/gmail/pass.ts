/**
 * One Gmail API pass over the Google account: bring the stored history cursor up to date (or list the mailbox once
 * when there is none), then drain the backlog of message ids newest first within a time budget. Read-only: nothing here
 * changes a message on Gmail.
 */
import type { Sql } from '../../db/client.ts'
import { setApiLabels, ingestApiMessage } from '../ingest.ts'
import type { GmailApi } from './api.ts'
import { decimalId, flagsOf, hexId, labelNames, parseApiMessage } from './message.ts'

export type GmailPassOptions = {
  readonly sql: Sql
  readonly api: GmailApi
  readonly accountId: string
  readonly classifyFrom: Date
  /** Stop starting new fetches at this epoch ms. */
  readonly deadline: number
  readonly now: () => number
  readonly stopping: () => boolean
}

export type GmailReport = {
  readonly fetched: number
  readonly relabeled: number
  readonly removed: number
  /** Ids named by Gmail and not yet stored. */
  readonly pending: number
  readonly resynced: boolean
}

/** Source fetches in flight at once; a bigger drain runs into Gmail's per-user rate limit, which is shared with the label writes. */
const CONCURRENCY = 3
const PICK = 24
const INSERT_CHUNK = 2_000
/** A message that fails this often is set aside (it stays in the table) so it cannot block the ones behind it. */
const MAX_ATTEMPTS = 5

type BacklogRow = { provider_id: string; kind: 'new' | 'labels' }

async function enqueue(
  sql: Sql,
  accountId: string,
  entries: readonly { id: string; kind: 'new' | 'labels' }[],
  prio: 0 | 1,
): Promise<void> {
  for (let start = 0; start < entries.length; start += INSERT_CHUNK) {
    const chunk = entries.slice(start, start + INSERT_CHUNK)
    await sql`
      INSERT INTO gmail_backlog (account_id, provider_id, kind, prio)
      SELECT ${accountId}, t.id, t.kind, ${prio}
      FROM unnest(${sql.array(chunk.map((entry) => entry.id))}::text[], ${sql.array(chunk.map((entry) => entry.kind))}::text[]) AS t(id, kind)
      ON CONFLICT (account_id, provider_id) DO UPDATE SET
        kind = CASE WHEN EXCLUDED.kind = 'new' THEN 'new' ELSE gmail_backlog.kind END,
        prio = LEAST(EXCLUDED.prio, gmail_backlog.prio),
        -- Gmail named the message again (history or a resync): a message set aside gets its attempts back.
        attempts = 0, last_error = NULL
    `
  }
}

/** The hex API ids of what is stored for the account, and whether a body is still missing. */
async function stored(sql: Sql, accountId: string) {
  const rows = await sql<{ identity: string; body: boolean }[]>`
    SELECT identity, body_fetched_at IS NOT NULL AS body FROM messages
    WHERE account_id = ${accountId} AND identity LIKE 'gm:%'
  `
  return new Map(rows.map((row) => [hexId(row.identity.slice(3)), row.body]))
}

async function markGoneByIds(
  sql: Sql,
  accountId: string,
  hexIds: readonly string[],
): Promise<number> {
  if (hexIds.length === 0) return 0
  const identities = hexIds.map((id) => `gm:${decimalId(id)}`)
  const rows = await sql<{ id: number }[]>`
    UPDATE messages SET gone_at = now(), updated_at = now()
    WHERE account_id = ${accountId} AND gone_at IS NULL AND identity = ANY(${sql.array(identities)}::text[])
    RETURNING id
  `
  await sql.begin((tx) =>
    setApiLabels(
      tx,
      rows.map((row) => row.id),
    ),
  )
  await sql`DELETE FROM gmail_backlog WHERE account_id = ${accountId} AND provider_id = ANY(${sql.array([...hexIds])}::text[])`
  return rows.length
}

/** List the whole mailbox once; what is stored and absent is gone, what is absent from storage is queued. */
async function fullSync(options: GmailPassOptions): Promise<number> {
  const { sql, api, accountId } = options
  // The cursor is read before the listing, so a change made while listing is replayed afterwards.
  const { historyId } = await api.profile()
  const listed: string[] = []
  let pageToken: string | undefined
  do {
    if (options.stopping()) return 0
    const page = await api.list(pageToken)
    listed.push(...page.ids)
    pageToken = page.nextPageToken
  } while (pageToken)
  const have = await stored(sql, accountId)
  const present = new Set(listed)
  const vanished = [...have.keys()].filter((id) => !present.has(id))
  const removed = await markGoneByIds(sql, accountId, vanished)
  // A stored message still lacking its body (the IMAP sync had not reached it) is fetched whole, the rest only relabelled.
  await enqueue(
    sql,
    accountId,
    listed.map((id) => ({
      id,
      kind: have.get(id) === true ? ('labels' as const) : ('new' as const),
    })),
    1,
  )
  await sql`UPDATE accounts SET gmail_history_id = ${historyId} WHERE id = ${accountId}`
  return removed
}

/** Replays history since the cursor into the backlog; false when Gmail has dropped that history. */
async function followHistory(
  options: GmailPassOptions,
  since: string,
): Promise<{ removed: number } | 'expired'> {
  const { sql, api, accountId } = options
  const added = new Set<string>()
  const touched = new Set<string>()
  const deleted = new Set<string>()
  let cursor = since
  let pageToken: string | undefined
  do {
    if (options.stopping()) return { removed: 0 }
    const page = await api.history(since, pageToken)
    if (page === 'expired') return 'expired'
    for (const id of page.added) added.add(id)
    for (const id of page.touched) touched.add(id)
    for (const id of page.deleted) deleted.add(id)
    cursor = page.historyId
    pageToken = page.nextPageToken
  } while (pageToken)
  if (added.size + touched.size + deleted.size === 0) {
    await sql`UPDATE accounts SET gmail_history_id = ${cursor} WHERE id = ${accountId}`
    return { removed: 0 }
  }
  const have = await stored(sql, accountId)
  for (const id of deleted) {
    added.delete(id)
    touched.delete(id)
  }
  const entries: { id: string; kind: 'new' | 'labels' }[] = [
    ...[...added].map((id) => ({ id, kind: 'new' as const })),
    ...[...touched]
      .filter((id) => !added.has(id))
      .map((id) => ({ id, kind: have.has(id) ? ('labels' as const) : ('new' as const) })),
  ]
  const removed = await markGoneByIds(
    sql,
    accountId,
    [...deleted].filter((id) => have.has(id)),
  )
  await enqueue(sql, accountId, entries, 0)
  await sql`UPDATE accounts SET gmail_history_id = ${cursor} WHERE id = ${accountId}`
  return { removed }
}

/** The next entries to drain, leaving out what already failed in this pass: a pass counts one attempt per message. */
async function backlog(
  sql: Sql,
  accountId: string,
  failedThisPass: ReadonlySet<string>,
): Promise<BacklogRow[]> {
  return sql<BacklogRow[]>`
    SELECT provider_id, kind FROM gmail_backlog
    WHERE account_id = ${accountId} AND attempts < ${MAX_ATTEMPTS}
      AND NOT (provider_id = ANY(${sql.array([...failedThisPass])}::text[]))
    ORDER BY prio, seq LIMIT ${PICK}
  `
}

export async function pendingCount(sql: Sql, accountId: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*) AS count FROM gmail_backlog WHERE account_id = ${accountId} AND kind = 'new' AND attempts < ${MAX_ATTEMPTS}
  `
  return row?.count ?? 0
}

export async function runGmailPass(options: GmailPassOptions): Promise<GmailReport> {
  const { sql, api, accountId } = options
  const [account] = await sql<{ gmail_history_id: string | null }[]>`
    SELECT gmail_history_id FROM accounts WHERE id = ${accountId}
  `
  let removed = 0
  let resynced = false
  const cursor = account?.gmail_history_id
  if (cursor) {
    const followed = await followHistory(options, cursor)
    if (followed === 'expired') {
      resynced = true
      removed += await fullSync(options)
    } else {
      removed += followed.removed
    }
  } else {
    resynced = true
    removed += await fullSync(options)
  }

  const userLabels = await api.labels()
  let fetched = 0
  let relabeled = 0
  const failedThisPass = new Set<string>()
  while (options.now() < options.deadline && !options.stopping()) {
    const batch = await backlog(sql, accountId, failedThisPass)
    if (batch.length === 0) break
    for (let start = 0; start < batch.length; start += CONCURRENCY) {
      const group = batch.slice(start, start + CONCURRENCY)
      const results = await Promise.all(group.map((entry) => settle(options, userLabels, entry)))
      const missing = results
        .filter((result) => result.outcome === 'missing')
        .map((result) => result.entry.provider_id)
      removed += await markGoneByIds(sql, accountId, missing)
      const done = results.filter((result) => result.outcome !== 'failed')
      await sql`
        DELETE FROM gmail_backlog WHERE account_id = ${accountId}
          AND provider_id = ANY(${sql.array(done.map((result) => result.entry.provider_id))}::text[])
      `
      for (const result of results) {
        if (result.outcome !== 'failed') continue
        failedThisPass.add(result.entry.provider_id)
        await sql`
          UPDATE gmail_backlog SET attempts = attempts + 1, last_error = ${result.code}
          WHERE account_id = ${accountId} AND provider_id = ${result.entry.provider_id}
        `
      }
      fetched += results.filter((result) => result.outcome === 'fetched').length
      relabeled += results.filter((result) => result.outcome === 'relabeled').length
    }
  }
  return { fetched, relabeled, removed, pending: await pendingCount(sql, accountId), resynced }
}

type Settled =
  | { entry: BacklogRow; outcome: 'fetched' | 'relabeled' | 'missing' }
  | { entry: BacklogRow; outcome: 'failed'; code: string }

/**
 * One backlog entry, alone. Only what the message itself does wrong (a source the parser or Postgres refuses) is
 * recorded against it; whatever the provider or the credential does, `api` throws as a GoogleError or ReauthRequired
 * and ends the pass, because it is every entry's problem.
 */
async function settle(
  options: GmailPassOptions,
  userLabels: ReadonlyMap<string, string>,
  entry: BacklogRow,
): Promise<Settled> {
  const { sql, api, accountId } = options
  if (entry.kind === 'new') {
    const message = await api.raw(entry.provider_id)
    if (!message) return { entry, outcome: 'missing' }
    try {
      const parsed = await parseApiMessage(message, userLabels)
      await ingestApiMessage(sql, {
        accountId,
        record: parsed.record,
        body: parsed.body,
        classifyFrom: options.classifyFrom,
      })
    } catch (error) {
      return { entry, outcome: 'failed', code: error instanceof Error ? error.name : 'unknown' }
    }
    return { entry, outcome: 'fetched' }
  }
  const labels = await api.minimal(entry.provider_id)
  if (!labels) return { entry, outcome: 'missing' }
  try {
    const rows = await sql<{ id: number }[]>`
      UPDATE messages SET provider_labels = ${sql.array(labelNames(labels.labelIds, userLabels))}::text[],
        flags = ${sql.array(flagsOf(labels.labelIds))}::text[], gone_at = NULL, updated_at = now()
      WHERE account_id = ${accountId} AND identity = ${`gm:${decimalId(entry.provider_id)}`}
      RETURNING id
    `
    await sql.begin((tx) =>
      setApiLabels(
        tx,
        rows.map((row) => row.id),
      ),
    )
  } catch (error) {
    return { entry, outcome: 'failed', code: error instanceof Error ? error.name : 'unknown' }
  }
  return { entry, outcome: 'relabeled' }
}
