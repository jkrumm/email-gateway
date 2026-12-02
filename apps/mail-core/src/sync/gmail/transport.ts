/** The Gmail API as the scheduler's transport for the one Google account. */
import type { Sql } from '../../db/client.ts'
import type { GoogleAuth } from '../../google/auth.ts'
import type { GmailTransport } from '../scheduler.ts'
import type { GmailApi } from './api.ts'
import { createUnitBudget } from './budget.ts'
import { runGmailPass } from './pass.ts'

/** Google allows 6,000 query units a minute per user; the pass spends at most two thirds, leaving room for the rest. */
export const UNITS_PER_MINUTE = 4_000

export function createGmailTransport(input: {
  readonly sql: Sql
  readonly auth: GoogleAuth
  readonly api: GmailApi
  /** For tests: how long a budget wait or a rate-limit backoff takes. */
  readonly sleep?: (ms: number) => Promise<void>
}): GmailTransport {
  const { sql, auth, api } = input
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  // One budget for the account, across passes: the quota is per minute, not per pass.
  const units = createUnitBudget({ unitsPerMinute: UNITS_PER_MINUTE, sleep })
  return {
    accountId: auth.accountId,
    credentialValid: () => auth.credentialValid(),
    pass: (pass) => runGmailPass({ ...pass, sql, api, units }),
  }
}
