/**
 * One Gmail API pass over the Google account: bring the stored history cursor up to date (or list the mailbox once
 * when there is none), then drain the backlog of message ids newest first within a time budget. Read-only: nothing here
 * changes a message on Gmail.
 *
 * Everything that calls Gmail goes through the account's unit budget, so a mailbox-sized backlog drains over several
 * passes instead of tripping Google's per-user quota. A pass Google throttles ends cleanly with what it stored.
 */
import type { Sql } from '../../db/client.ts'
import { GoogleError } from '../../google/errors.ts'
import { setApiLabels, ingestApiMessage } from '../ingest.ts'
import type { GmailApi } from './api.ts'
import { GMAIL_UNITS, type UnitBudget } from './budget.ts'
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
  /** The account's share of Google's per-user query quota. */
  readonly units: UnitBudget
}

export type GmailReport = {
  readonly fetched: number
  readonly relabeled: number
  readonly removed: number
  /** Ids named by Gmail and not yet stored. */
  readonly pending: number
  readonly resynced: boolean
  /** Google said the quota is gone: the pass stopped early and the next one continues the backlog. */
  readonly throttled: boolean
}

/** Source fetches in flight at once; a bigger drain runs into Gmail's per-user rate limit, which is shared with the label writes. */
const CONCURRENCY = 3
const PICK = 24
const INSERT_CHUNK = 2_000
/** How many rows one label-snapshot statement writes. */
const SNAPSHOT_CHUNK = 2_000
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
  if (!(await options.units.take(GMAIL_UNITS.profile, options.stopping))) return 0
  const { historyId } = await api.profile()
  const listed: string[] = []
  let pageToken: string | undefined
  do {
    if (options.stopping()) return 0
    if (!(await options.units.take(GMAIL_UNITS.list, options.stopping))) return 0
    const page = await api.list(pageToken)
    listed.push(...page.ids)
    pageToken = page.nextPageToken
  } while (pageToken)
  const have = await stored(sql, accountId)
  const present = new Set(listed)
  const vanished = [...have.keys()].filter((id) => !present.has(id))
  const removed = await markGoneByIds(sql, accountId, vanished)
  // A stored message still lacking its body (the IMAP sync had not reached it) is fetched whole. The labels are the
  // snapshot's job (`snapshotLabels`), not one backlog row per message.
  await enqueue(
    sql,
    accountId,
    listed.filter((id) => have.get(id) !== true).map((id) => ({ id, kind: 'new' as const })),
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
    if (!(await options.units.take(GMAIL_UNITS.history, options.stopping))) return { removed: 0 }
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

/** Whether the bulk label refresh is queued (a full sync's prio 1): one listing per label replaces thousands of reads. */
async function labelsQueued(sql: Sql, accountId: string): Promise<boolean> {
  const [row] = await sql<{ one: number }[]>`
    SELECT 1 AS one FROM gmail_backlog WHERE account_id = ${accountId} AND kind = 'labels' AND prio = 1 LIMIT 1
  `
  return row !== undefined
}

/**
 * Rebuild every live row's label set from one paginated `messages.list` per label. A page costs 5 units where a
 * `messages.get` costs 20, so a transport switch relabels the whole mailbox over a few passes instead of a pass per
 * few hundred messages. The set stays exact: every label Gmail reports is enumerated (system ids by their id, user
 * labels by name), a message in none of them carries no label, and a row Gmail no longer lists keeps what it had.
 */
async function snapshotLabels(
  options: GmailPassOptions,
  userLabels: ReadonlyMap<string, string>,
): Promise<void> {
  const { sql, api, accountId } = options
  const rows = await sql<{ id: number; identity: string; labels: string[]; flags: string[] }[]>`
    SELECT id, identity, provider_labels AS labels, flags FROM messages
    WHERE account_id = ${accountId} AND gone_at IS NULL AND identity LIKE 'gm:%'
  `
  if (rows.length === 0) return
  const listed = new Map<string, string[]>()
  if (!(await options.units.take(GMAIL_UNITS.labels, options.stopping))) return
  for (const labelId of await api.labelIds()) {
    let pageToken: string | undefined
    do {
      if (!(await options.units.take(GMAIL_UNITS.list, options.stopping))) return
      const page = await api.list(pageToken, labelId)
      for (const id of page.ids) {
        const found = listed.get(id)
        if (found === undefined) listed.set(id, [labelId])
        else if (!found.includes(labelId)) found.push(labelId)
      }
      pageToken = page.nextPageToken
    } while (pageToken)
  }
  const changed = rows.flatMap((row) => {
    const ids = listed.get(hexId(row.identity.slice(3))) ?? []
    const labels = labelNames(ids, userLabels)
    const flags = flagsOf(ids)
    return JSON.stringify(labels) === JSON.stringify(row.labels) &&
      JSON.stringify(flags) === JSON.stringify(row.flags)
      ? []
      : [{ identity: row.identity, labels, flags }]
  })
  for (let start = 0; start < changed.length; start += SNAPSHOT_CHUNK) {
    const chunk = changed.slice(start, start + SNAPSHOT_CHUNK)
    const updated = await sql<{ id: number }[]>`
      UPDATE messages m SET provider_labels = s.labels, flags = s.flags, updated_at = now()
      FROM json_to_recordset(${sql.json(chunk)}::json) AS s(identity text, labels text[], flags text[])
      WHERE m.account_id = ${accountId} AND m.identity = s.identity AND m.gone_at IS NULL
      RETURNING m.id
    `
    await sql.begin((tx) =>
      setApiLabels(
        tx,
        updated.map((row) => row.id),
      ),
    )
  }
  // The snapshot covers every queued bulk refresh, so those per-message entries are done.
  await sql`DELETE FROM gmail_backlog WHERE account_id = ${accountId} AND kind = 'labels' AND prio = 1`
}

/** What a pass found, with the count still queued. */
async function report(
  options: GmailPassOptions,
  counts: { fetched: number; relabeled: number; removed: number; resynced: boolean },
  throttled: boolean,
): Promise<GmailReport> {
  return {
    ...counts,
    pending: await pendingCount(options.sql, options.accountId),
    throttled,
  }
}

/**
 * The pass. Anything Google answers with a used-up quota is a pause: the pass ends cleanly with what it stored and the
 * next one continues, so the account never reads as broken and no stored progress is thrown away.
 */
export async function runGmailPass(options: GmailPassOptions): Promise<GmailReport> {
  // The counts live here, so a throttle thrown out of the listing, labels or snapshot still reports the work done.
  const counts: Counts = { fetched: 0, relabeled: 0, removed: 0, resynced: false }
  try {
    return await drain(options, counts)
  } catch (error) {
    if (!(error instanceof GoogleError) || error.code !== 'rate_limited') throw error
    return report(options, counts, true)
  }
}

type Counts = { fetched: number; relabeled: number; removed: number; resynced: boolean }

async function drain(options: GmailPassOptions, counts: Counts): Promise<GmailReport> {
  const { sql, api, accountId } = options
  const [account] = await sql<{ gmail_history_id: string | null }[]>`
    SELECT gmail_history_id FROM accounts WHERE id = ${accountId}
  `
  const cursor = account?.gmail_history_id
  if (cursor) {
    const followed = await followHistory(options, cursor)
    if (followed === 'expired') {
      counts.resynced = true
      counts.removed += await fullSync(options)
    } else {
      counts.removed += followed.removed
    }
  } else {
    counts.resynced = true
    counts.removed += await fullSync(options)
  }

  if (!(await options.units.take(GMAIL_UNITS.labels, options.stopping)))
    return report(options, counts, false)
  const userLabels = await api.labels()
  // A full listing (a first pass, or one after the history expired) is exactly when the whole mailbox needs its label
  // sets rebuilt; older queued bulk refreshes are rebuilt the same way.
  if (counts.resynced || (await labelsQueued(sql, accountId)))
    await snapshotLabels(options, userLabels)
  const failedThisPass = new Set<string>()
  while (options.now() < options.deadline && !options.stopping()) {
    const batch = await backlog(sql, accountId, failedThisPass)
    if (batch.length === 0) break
    for (let start = 0; start < batch.length; start += CONCURRENCY) {
      const group = batch.slice(start, start + CONCURRENCY)
      const units = group.reduce(
        (sum, entry) => sum + (entry.kind === 'new' ? GMAIL_UNITS.raw : GMAIL_UNITS.minimal),
        0,
      )
      if (!(await options.units.take(units, options.stopping)))
        return report(options, counts, false)
      // A wait for the budget can have crossed the deadline: do not start work the pass has no time for.
      if (options.now() >= options.deadline) return report(options, counts, false)
      let results: Settled[]
      try {
        results = await Promise.all(group.map((entry) => settle(options, userLabels, entry)))
      } catch (error) {
        // The quota ran out inside the group: end the pass here, keeping everything already stored.
        if (error instanceof GoogleError && error.code === 'rate_limited')
          return report(options, counts, true)
        throw error
      }
      const missing = results
        .filter((result) => result.outcome === 'missing')
        .map((result) => result.entry.provider_id)
      counts.removed += await markGoneByIds(sql, accountId, missing)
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
      counts.fetched += results.filter((result) => result.outcome === 'fetched').length
      counts.relabeled += results.filter((result) => result.outcome === 'relabeled').length
    }
  }
  return report(options, counts, false)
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
