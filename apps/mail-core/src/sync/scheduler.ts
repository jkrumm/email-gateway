/**
 * The sync loop: every account on its own timer, one pass at a time, a pass every interval (Bridge has no IDLE worth
 * relying on, so this polls). A pass connects, syncs headers, then spends what is left of its time budget on bodies:
 * only the classification window's while the header backfill runs, every message after it.
 */
import type { Sql } from '../db/client.ts'
import { accountId, type AccountConfig } from '../env.ts'
import { syncAccount, type SyncReport } from './account.ts'
import { bodiesPending, fetchBodies } from './bodies.ts'
import { GoogleError, ReauthRequired } from '../google/errors.ts'
import type { GmailReport } from './gmail/pass.ts'
import { archiveSweep } from '../cleanup/archive.ts'
import type { MailWriter } from '../write/mail-writer.ts'
import type { ImapConnect } from './imap.ts'

/** The Gmail API transport of the one Google account; unset where Google is not configured. */
export type GmailTransport = {
  readonly accountId: string
  /** A stored credential Google has not refused. */
  readonly credentialValid: () => Promise<boolean>
  readonly pass: (options: {
    readonly accountId: string
    readonly classifyFrom: Date
    readonly deadline: number
    readonly now: () => number
    readonly stopping: () => boolean
  }) => Promise<GmailReport>
}

export type SyncDeps = {
  readonly sql: Sql
  readonly accounts: readonly AccountConfig[]
  readonly connect: ImapConnect
  readonly gmail?: GmailTransport | undefined
  /** the provider write path; with it, a pass ends by archiving mail whose rule says so */
  readonly writer?: MailWriter
  readonly intervalMs: number
  readonly classifyWindowDays: number
  readonly log: (line: string) => void
  /** Called with the number of accounts whose last pass failed. */
  readonly onHealth: (failing: number) => void
  readonly now?: () => number
  readonly stopping?: () => boolean
}

/** How long one pass may spend on bodies before the next header pass. */
const BODY_BUDGET_MS = 45_000
/** A pass Google rate-limited is not tried again for this long: retries inside a quota window extend it. */
const RATE_LIMIT_COOLOFF_MS = 5 * 60_000
const HEADER_BATCH = 200
const HEADER_BUDGET = 4_000

/** Error class only: a server's message can carry an address. A Google error adds Google's reason token (a plain word). */
export function errorCode(error: unknown): string {
  if (error instanceof GoogleError) {
    return error.reason ? `${error.code}:${error.reason}` : error.code
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { code?: unknown; authenticationFailed?: unknown; name?: unknown }
    if (record.authenticationFailed === true) return 'authentication_failed'
    if (typeof record.code === 'string' && /^[A-Za-z_]+$/.test(record.code)) return record.code
    if (typeof record.name === 'string') return record.name
  }
  return 'unknown'
}

export async function registerAccounts(
  sql: Sql,
  accounts: readonly AccountConfig[],
): Promise<void> {
  for (const account of accounts) {
    await sql`
      INSERT INTO accounts (id, provider, address) VALUES (${accountId(account)}, ${account.provider}, ${account.address.toLowerCase()})
      ON CONFLICT (id) DO NOTHING
    `
  }
}

/** One Gmail API pass; undefined when the credential was refused during it, so the caller falls back. */
async function runApiPass(
  deps: SyncDeps,
  gmail: GmailTransport,
  id: string,
): Promise<SyncReport | undefined> {
  const now = deps.now ?? Date.now
  const started = now()
  await deps.sql`
    UPDATE accounts SET status = CASE WHEN status = 'pending' THEN 'syncing' ELSE status END,
      last_sync_started_at = now(), backfill_started_at = COALESCE(backfill_started_at, now())
    WHERE id = ${id}
  `
  try {
    const report = await gmail.pass({
      accountId: id,
      classifyFrom: new Date(started - deps.classifyWindowDays * 86_400_000),
      deadline: started + BODY_BUDGET_MS,
      now,
      stopping: deps.stopping ?? (() => false),
    })
    // A throttled pass made progress: it stays ok, the reason stays as the note, and the loop rests longer.
    await deps.sql`
      UPDATE accounts SET status = 'ok', last_error = ${report.throttled ? 'rate_limited' : null},
        last_sync_at = now(), last_success_at = now(),
        headers_complete_at = CASE WHEN ${report.pending === 0} THEN COALESCE(headers_complete_at, now()) ELSE headers_complete_at END,
        bodies_complete_at = CASE WHEN ${report.pending === 0} THEN COALESCE(bodies_complete_at, now()) ELSE bodies_complete_at END
      WHERE id = ${id}
    `
    return {
      folders: 0,
      fetched: report.fetched,
      removed: report.removed,
      pending: report.pending,
      throttled: report.throttled,
    }
  } catch (error) {
    if (error instanceof ReauthRequired) return undefined
    throw error
  }
}

/** Mail whose rule says archive leaves the inbox. A failed sweep must not fail the pass: the next pass finds the same candidates. */
async function sweepArchive(deps: SyncDeps, account: AccountConfig, id: string): Promise<void> {
  if (!deps.writer) return
  const label = id.split(':')[0]
  const archived = await archiveSweep(deps.sql, deps.writer, account).catch((error: unknown) => {
    deps.log(`[sync] ${label}: archive sweep failed (${errorCode(error)})`)
    return 0
  })
  if (archived > 0) deps.log(`[sync] ${label}: ${archived} archived by rule`)
}

/**
 * One pass over one account. A Gmail account with a credential Google has not refused syncs through the API; one whose
 * credential was refused (or never given) syncs over IMAP when its app password is set, else waits for a consent.
 *
 * A pass that fails records that on the account itself (status `error`, the error class as `last_error`) before the
 * error leaves, so `/accounts` never reads `ok` while a pass is failing, whichever caller ran the pass.
 */
export async function runPass(
  deps: SyncDeps,
  account: AccountConfig,
): Promise<SyncReport | undefined> {
  const id = accountId(account)
  try {
    return await passAccount(deps, account, id)
  } catch (error) {
    await deps.sql`
      UPDATE accounts SET status = 'error', last_error = ${errorCode(error)}, last_sync_at = now()
      WHERE id = ${id}
    `.catch(() => {})
    throw error
  }
}

async function passAccount(
  deps: SyncDeps,
  account: AccountConfig,
  id: string,
): Promise<SyncReport | undefined> {
  const now = deps.now ?? Date.now
  const stopping = deps.stopping ?? (() => false)
  const gmail = deps.gmail?.accountId === id ? deps.gmail : undefined
  if (gmail && (await gmail.credentialValid())) {
    const report = await runApiPass(deps, gmail, id)
    if (report) {
      await sweepArchive(deps, account, id)
      return report
    }
  }
  if (account.password === undefined) {
    await deps.sql`UPDATE accounts SET last_error = 'awaiting_consent', last_sync_at = now() WHERE id = ${id}`
    return undefined
  }
  const started = now()
  await deps.sql`
    UPDATE accounts SET status = CASE WHEN status = 'pending' THEN 'syncing' ELSE status END,
      last_sync_started_at = now(), backfill_started_at = COALESCE(backfill_started_at, now())
    WHERE id = ${id}
  `
  const session = await deps.connect(account)
  try {
    const classifyFrom = new Date(started - deps.classifyWindowDays * 86_400_000)
    const report = await syncAccount(
      deps.sql,
      session,
      { id, provider: account.provider },
      {
        batch: HEADER_BATCH,
        budget: HEADER_BUDGET,
        classifyFrom,
        stopping,
      },
    )
    await fetchBodies(deps.sql, session, id, {
      deadline: started + BODY_BUDGET_MS,
      since: report.pending > 0 ? classifyFrom : undefined,
      now,
      stopping,
    })
    const left = report.pending > 0 ? 1 : await bodiesPending(deps.sql, id)
    await deps.sql`
      UPDATE accounts SET status = 'ok', last_error = NULL, last_sync_at = now(), last_success_at = now(),
        bodies_complete_at = CASE WHEN ${left === 0} THEN COALESCE(bodies_complete_at, now()) ELSE bodies_complete_at END
      WHERE id = ${id}
    `
    await sweepArchive(deps, account, id)
    return report
  } finally {
    await session.close()
  }
}

export type SyncLoop = { readonly stop: () => Promise<void> }

export function startSync(options: SyncDeps): SyncLoop {
  let stopped = false
  const deps: SyncDeps = { ...options, stopping: () => stopped }
  const running = new Set<Promise<void>>()
  const timers = new Set<ReturnType<typeof setTimeout>>()
  const failing = new Set<string>()

  const loop = (account: AccountConfig, label: string) => {
    /** Consecutive passes Google throttled: each rests longer, never less than the cool-off. */
    let throttled = 0
    const tick = async () => {
      if (stopped) return
      const started = Date.now()
      let wait = deps.intervalMs
      try {
        const report = await runPass(deps, account)
        failing.delete(label)
        throttled = report?.throttled === true ? throttled + 1 : 0
        if (throttled > 0) {
          wait = Math.max(RATE_LIMIT_COOLOFF_MS, deps.intervalMs * 2 ** Math.min(throttled, 3))
        }
        if (report && (report.fetched > 0 || report.removed > 0)) {
          deps.log(
            `[sync] ${label}: ${report.fetched} new, ${report.removed} gone, ${report.pending} headers pending`,
          )
        }
      } catch (error) {
        failing.add(label)
        throttled = 0
        if (error instanceof GoogleError && error.code === 'rate_limited') {
          wait = Math.max(wait, RATE_LIMIT_COOLOFF_MS)
        }
        deps.log(`[sync] ${label}: pass failed (${errorCode(error)})`)
      }
      deps.onHealth(failing.size)
      if (stopped) return
      const delay = Math.max(1_000, wait - (Date.now() - started))
      if (throttled > 0) {
        deps.log(
          `[sync] ${label}: throttled by Google (${throttled} in a row), next pass in ${Math.round(delay / 1_000)} s`,
        )
      }
      const timer = setTimeout(() => {
        timers.delete(timer)
        track(tick())
      }, delay)
      timers.add(timer)
    }
    track(tick())
  }

  const track = (work: Promise<void>) => {
    running.add(work)
    void work.finally(() => running.delete(work))
  }

  const counts = { proton: 0, gmail: 0 }
  for (const account of deps.accounts) {
    counts[account.provider] += 1
    loop(account, `${account.provider}#${counts[account.provider]}`)
  }

  return {
    async stop() {
      stopped = true
      for (const timer of timers) clearTimeout(timer)
      await Promise.allSettled(running)
    },
  }
}
