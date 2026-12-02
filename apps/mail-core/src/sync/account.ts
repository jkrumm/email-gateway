/**
 * One sync pass over one account: list the folders, and per folder diff the server's UIDs against the stored
 * locations. New UIDs get their headers fetched (newest first, within a budget), vanished UIDs lose their location, a
 * changed UIDVALIDITY drops the folder's locations. A move is one location gone and one added: the message row stays.
 */
import type { Sql } from '../db/client.ts'
import { selectFolders } from './folders.ts'
import type { FolderInfo, ImapSession } from './imap.ts'
import { ingestHeaders, markGone, refreshLabels } from './ingest.ts'

export type SyncAccount = { readonly id: string; readonly provider: 'proton' | 'gmail' }

export type SyncOptions = {
  /** Header records fetched per FETCH command. */
  readonly batch: number
  /** Header records fetched per pass over the account; the rest waits for the next pass. */
  readonly budget: number
  readonly classifyFrom: Date
  /** True once the process drains: no new batch starts. */
  readonly stopping: () => boolean
}

export type SyncReport = {
  readonly folders: number
  readonly fetched: number
  readonly removed: number
  readonly pending: number
  /** Google's quota ended the pass early: the next one continues, and the loop waits longer before it. */
  readonly throttled?: boolean
}

type MailboxRow = { uid_validity: number | null; highest_modseq: string | null }

async function forgetFolders(
  sql: Sql,
  accountId: string,
  keep: readonly string[],
): Promise<number[]> {
  const paths = sql.array([...keep])
  const gone = await sql<{ message_id: number }[]>`
    DELETE FROM locations WHERE account_id = ${accountId} AND NOT (mailbox = ANY(${paths}::text[])) RETURNING message_id
  `
  await sql`DELETE FROM mailboxes WHERE account_id = ${accountId} AND NOT (path = ANY(${paths}::text[]))`
  return gone.map((row) => row.message_id)
}

async function syncFolder(
  sql: Sql,
  session: ImapSession,
  account: SyncAccount,
  folder: FolderInfo,
  options: SyncOptions & { readonly allowance: number },
): Promise<{ fetched: number; removed: number; pending: number }> {
  const state = await session.open(folder.path)
  const [stored] = await sql<MailboxRow[]>`
    SELECT uid_validity, highest_modseq FROM mailboxes WHERE account_id = ${account.id} AND path = ${folder.path}
  `
  if (!stored) {
    await sql`
      INSERT INTO mailboxes (account_id, path, special_use, uid_validity)
      VALUES (${account.id}, ${folder.path}, ${folder.specialUse ?? null}, ${state.uidValidity})
    `
  } else if (stored.uid_validity !== state.uidValidity) {
    // Every stored UID of this folder now means nothing: start the folder over.
    const dropped = await sql<{ message_id: number }[]>`
      DELETE FROM locations WHERE account_id = ${account.id} AND mailbox = ${folder.path} RETURNING message_id
    `
    await refreshLabels(
      sql,
      dropped.map((row) => row.message_id),
    )
    await sql`
      UPDATE mailboxes SET uid_validity = ${state.uidValidity}, highest_modseq = NULL
      WHERE account_id = ${account.id} AND path = ${folder.path}
    `
  }

  const serverUids = await session.uids()
  const storedRows = await sql<{ uid: number }[]>`
    SELECT uid FROM locations WHERE account_id = ${account.id} AND mailbox = ${folder.path}
  `
  const server = new Set(serverUids)
  const known = new Set(storedRows.map((row) => row.uid))
  const removed = [...known].filter((uid) => !server.has(uid))
  const added = serverUids.filter((uid) => !known.has(uid)).toSorted((a, b) => b - a)

  if (removed.length > 0) {
    const gone = await sql<{ message_id: number }[]>`
      DELETE FROM locations
      WHERE account_id = ${account.id} AND mailbox = ${folder.path} AND uid = ANY(${sql.array(removed)}::bigint[])
      RETURNING message_id
    `
    await refreshLabels(
      sql,
      gone.map((row) => row.message_id),
    )
  }

  const take = added.slice(0, Math.max(0, options.allowance))
  const context = {
    accountId: account.id,
    mailbox: folder.path,
    classifyFrom: options.classifyFrom,
  }
  let fetched = 0
  for (let start = 0; start < take.length && !options.stopping(); start += options.batch) {
    const records = await session.headers(take.slice(start, start + options.batch))
    const ingested = await ingestHeaders(sql, context, records)
    await refreshLabels(sql, ingested)
    fetched += Math.min(options.batch, take.length - start)
  }

  // Flags and labels that changed on messages already stored (CONDSTORE servers: Gmail).
  if (
    session.condstore &&
    stored?.highest_modseq &&
    state.highestModseq &&
    stored.highest_modseq !== state.highestModseq
  ) {
    const changes = await session.changes(stored.highest_modseq)
    const changed = await applyChanges(sql, account.id, folder.path, changes)
    await refreshLabels(sql, changed)
  }

  const pending = added.length - fetched
  await sql`
    UPDATE mailboxes SET
      provider_count = ${state.exists},
      pending_headers = ${pending},
      highest_modseq = ${state.highestModseq ?? null},
      special_use = ${folder.specialUse ?? null},
      last_synced_at = now()
    WHERE account_id = ${account.id} AND path = ${folder.path}
  `
  return { fetched, removed: removed.length, pending }
}

async function applyChanges(
  sql: Sql,
  accountId: string,
  mailbox: string,
  changes: readonly {
    uid: number
    flags: readonly string[]
    gmailLabels: readonly string[] | undefined
  }[],
): Promise<number[]> {
  const touched: number[] = []
  for (const change of changes) {
    const rows = await sql<{ id: number }[]>`
      UPDATE messages m SET
        flags = ${sql.array([...change.flags])}::text[],
        provider_labels = COALESCE(${change.gmailLabels ? sql.array([...change.gmailLabels]) : null}::text[], m.provider_labels),
        updated_at = now()
      FROM locations l
      WHERE l.account_id = ${accountId} AND l.mailbox = ${mailbox} AND l.uid = ${change.uid} AND m.id = l.message_id
      RETURNING m.id
    `
    touched.push(...rows.map((row) => row.id))
  }
  return touched
}

export async function syncAccount(
  sql: Sql,
  session: ImapSession,
  account: SyncAccount,
  options: SyncOptions,
): Promise<SyncReport> {
  const folders = selectFolders(account.provider, await session.folders())
  await refreshLabels(
    sql,
    await forgetFolders(
      sql,
      account.id,
      folders.map((folder) => folder.path),
    ),
  )
  let allowance = options.budget
  let fetched = 0
  let removed = 0
  let pending = 0
  for (const folder of folders) {
    const result = await syncFolder(sql, session, account, folder, { ...options, allowance })
    allowance -= result.fetched
    fetched += result.fetched
    removed += result.removed
    pending += result.pending
  }
  // Labels are refreshed where locations change; what lost its last location is marked here, for the whole account.
  await refreshLabels(sql, await markGone(sql, account.id))
  if (pending === 0) {
    await sql`UPDATE accounts SET headers_complete_at = now() WHERE id = ${account.id} AND headers_complete_at IS NULL`
  }
  return { folders: folders.length, fetched, removed, pending }
}
