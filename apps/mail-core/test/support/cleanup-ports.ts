/** The cleanup ports over a test database and a fake provider. */
import type { CleanupPorts } from '../../src/http/cleanup.ts'
import { createBackground } from '../../src/cleanup/execute.ts'
import type { Unsubscribe } from '../../src/cleanup/unsubscribe.ts'
import type { Sql } from '../../src/db/client.ts'
import type { AccountConfig } from '../../src/env.ts'
import type { FakeImap } from './fake-imap.ts'

export function cleanupPorts(options: {
  sql: Sql
  accounts: readonly AccountConfig[]
  imap: FakeImap
  unsubscribe?: Unsubscribe
}): CleanupPorts {
  return {
    sql: options.sql,
    background: createBackground(),
    execute: {
      sql: options.sql,
      accounts: options.accounts,
      writer: options.imap.writer,
      unsubscribe: options.unsubscribe ?? (async () => ({ ok: true, status: 'sent' })),
      log: () => {},
    },
  }
}
