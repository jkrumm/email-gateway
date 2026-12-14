import { describe, expect, test } from 'bun:test'
import { openDatabase } from './client'
import { openMailDatabase } from './mail-client'

describe('openMailDatabase', () => {
  test('creates the send door tables, the shared jobs table and no mail table', () => {
    const db = openMailDatabase(':memory:')

    const tables = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name",
      )
      .all()
      .map((row) => row.name)

    for (const table of ['send_log', 'send_events', 'send_bodies', 'submissions', 'templates']) {
      expect(tables).toContain(table)
    }
    // Proves ensureJobsSchema ran as part of opening the mail database.
    expect(tables).toContain('jobs')
    for (const table of ['accounts', 'messages', 'message_locations', 'topics', 'messages_fts']) {
      expect(tables).not.toContain(table)
    }
  })

  test('lands on the expected user_version', () => {
    const db = openMailDatabase(':memory:')
    const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
    expect(user_version).toBe(12)
  })

  test('is idempotent — running twice does not throw or duplicate schema', () => {
    const db = openMailDatabase(':memory:')
    expect(() => openMailDatabase(':memory:')).not.toThrow()

    const tableCount = db
      .query<{ count: number }, []>(
        "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'send_log'",
      )
      .get()!.count
    expect(tableCount).toBe(1)
  })
})

test('both stores open with foreign keys, secure delete and the 5 s busy timeout', () => {
  for (const db of [openDatabase(':memory:'), openMailDatabase(':memory:')]) {
    expect(db.query('PRAGMA foreign_keys').get()).toEqual({ foreign_keys: 1 })
    expect(db.query('PRAGMA secure_delete').get()).toEqual({ secure_delete: 1 })
    expect(db.query('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 })
  }
})
