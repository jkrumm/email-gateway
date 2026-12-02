/** The Gmail API as the scheduler's transport for the one Google account. */
import type { Sql } from '../../db/client.ts'
import type { GoogleAuth } from '../../google/auth.ts'
import type { GmailTransport } from '../scheduler.ts'
import type { GmailApi } from './api.ts'
import { runGmailPass } from './pass.ts'

export function createGmailTransport(input: {
  readonly sql: Sql
  readonly auth: GoogleAuth
  readonly api: GmailApi
}): GmailTransport {
  const { sql, auth, api } = input
  return {
    accountId: auth.accountId,
    credentialValid: () => auth.credentialValid(),
    pass: (pass) => runGmailPass({ ...pass, sql, api }),
  }
}
