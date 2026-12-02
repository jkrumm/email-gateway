/** The cleanup ports over a test database and a fake provider. */
import type { CleanupPorts } from '../../src/http/cleanup.ts'
import { createBackground } from '../../src/cleanup/execute.ts'
import type { Unsubscribe } from '../../src/cleanup/unsubscribe.ts'
import type { Sql } from '../../src/db/client.ts'
import type { AccountConfig } from '../../src/env.ts'
import { createMailWriter, type GmailWrites } from '../../src/write/mail-writer.ts'
import type { FakeImap } from './fake-imap.ts'

export function cleanupPorts(options: {
  sql: Sql
  accounts: readonly AccountConfig[]
  imap: FakeImap
  unsubscribe?: Unsubscribe
  /** the Gmail API leg of the writer, for an account read through the API */
  gmail?: GmailWrites
}): CleanupPorts {
  return {
    sql: options.sql,
    background: createBackground(),
    execute: {
      sql: options.sql,
      accounts: options.accounts,
      writer: createMailWriter({ imap: options.imap.writer, gmail: options.gmail }),
      unsubscribe: options.unsubscribe ?? (async () => ({ ok: true, status: 'sent' })),
      log: () => {},
    },
  }
}
