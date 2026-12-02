/** The app the contract is checked on: no database, no provider; the document never runs a query. */
import { parseTokens } from 'basalt-server/elysia'
import { createHealth } from 'basalt-server/lifecycle'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../src/app.ts'
import { createBackground } from '../../src/cleanup/execute.ts'
import type { Sql } from '../../src/db/client.ts'

export function contractApp() {
  return createApp({
    health: createHealth('abc1234'),
    tokens: parseTokens(`ci:${'c'.repeat(32)}`, 'MAIL_CORE_TOKENS'),
    report: () => {},
    mail: {
      sql: {} as Sql,
      live: { source: async () => null, attachment: async () => null },
      files: { fetch: async () => ({ kind: 'not_found' }), pathOf: () => '' },
      exportOne: async () => ({ status: 'not_found' }),
    },
    google: {
      auth: {
        accountId: 'gmail:owner@example.org',
        authorizeUrl: () => 'https://accounts.example/auth',
        complete: async () => ({ ok: true }),
        accessToken: async () => 'token',
        credentialValid: async () => true,
      },
      calendar: {
        calendars: async () => [],
        events: async () => [],
        create: async () => {
          throw new Error('unused')
        },
        update: async () => null,
        remove: async () => false,
      },
    },
    writes: {
      writers: new Set(['ci']),
      sql: {} as Sql,
      drafts: {
        sql: {} as Sql,
        accounts: [],
        provider: {
          saveDraft: async () => ({ ref: '', status: 'saved' }),
          discardDraft: async () => false,
          addLabel: async () => {},
          removeLabel: async () => false,
          setFlags: async () => {},
        },
      },
    },
    triage: { sql: {} as Sql, writers: new Set(['ci']), now: () => new Date() },
    cleanup: {
      sql: {} as Sql,
      background: createBackground(),
      execute: {
        sql: {} as Sql,
        accounts: [],
        writer: {
          trash: async () => ({ moved: [], failed: [], reason: undefined }),
          archive: async () => ({ moved: [], failed: [], reason: undefined }),
          trashByApi: async () => ({ moved: [], failed: [], reason: undefined }),
          archiveByApi: async () => ({ moved: [], failed: [], reason: undefined }),
        },
        unsubscribe: async () => ({ ok: false, status: 'unused' }),
        log: () => {},
      },
    },
  })
}

export const OPENAPI_FILE = fileURLToPath(new URL('../../openapi.json', import.meta.url))
