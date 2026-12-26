import { describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { runMailMigrations } from './mail-migrations'

describe('mail migration 6', () => {
  const insert = (db: Database, id: string, source: string) =>
    db.run(
      `INSERT INTO submissions (id, received_at, source, verdict, confidence, reason, delivered, submission)
       VALUES (?, '2026-10-13T08:00:00.000Z', ?, 'legit', 1, 'ok', 1, '{}')`,
      [id, source],
    )

  test('accepts the jkrumm-contact source and rejects an unknown one', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)

    expect(() => insert(db, 'new', 'jkrumm-contact')).not.toThrow()
    expect(() => insert(db, 'bad', 'other')).toThrow()
  })

  test('recreates the submissions indexes', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)
    const names = db
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'submissions'",
      )
      .all()
      .map((row) => row.name)
    expect(names).toContain('idx_submissions_received_at')
    expect(names).toContain('idx_submissions_verdict')
  })
})

describe('mail migrations 7-9 (Wave 18)', () => {
  test('keeps send_log rows and adds the bounce columns, null for old rows', () => {
    const db = new Database(':memory:')
    runMailMigrations(db, { targetVersion: 6 })
    db.run(
      `INSERT INTO send_log (id, recipients, provider, requested_by, created_at, updated_at)
       VALUES ('old', '[]', 'ses', 'route', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
    )

    runMailMigrations(db)

    expect(
      db
        .query("SELECT bounce_type, bounce_subtype, diagnostic_code FROM send_log WHERE id = 'old'")
        .get(),
    ).toEqual({
      bounce_type: null,
      bounce_subtype: null,
      diagnostic_code: null,
    })
  })

  test('send_events rejects a duplicate (send_id, event_type, occurred_at)', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)
    const insert = (occurredAt: string) =>
      db.run(
        `INSERT INTO send_events (send_id, event_type, occurred_at, received_at)
         VALUES ('s1', 'Delivery', ?, '2026-10-14T00:00:00.000Z')`,
        [occurredAt],
      )

    insert('2026-10-14T08:00:00.000Z')
    expect(() => insert('2026-10-14T08:00:00.000Z')).toThrow()
    expect(() => insert('2026-10-14T08:00:01.000Z')).not.toThrow()
  })

  test('ses_account holds a single row', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)

    db.run("INSERT INTO ses_account (id, data, fetched_at) VALUES (1, '{}', 'now')")

    expect(() =>
      db.run("INSERT INTO ses_account (id, data, fetched_at) VALUES (2, '{}', 'now')"),
    ).toThrow()
  })

  test('send_bodies is keyed by the send id', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)
    const insert = () =>
      db.run(
        "INSERT INTO send_bodies (send_id, html, text, created_at) VALUES ('s1', 'h', 't', 'now')",
      )

    insert()
    expect(insert).toThrow()
  })
})

describe('mail migration 10 (idempotency keys)', () => {
  const insert = (db: Database, route: string) =>
    db.run(
      `INSERT INTO idempotency_keys (route, key, send_ids, created_at)
       VALUES (?, 'k', '[]', '2026-12-01T00:00:00.000Z')`,
      [route],
    )

  function expectUniquePerRoute(db: Database) {
    insert(db, '/fpp')
    insert(db, '/shutterflow')
    expect(() => insert(db, '/fpp')).toThrow()
  }

  test('applies on a fresh store', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)

    expectUniquePerRoute(db)
  })
})

describe('mail migration 12 (send door only)', () => {
  const MAIL_TABLES = [
    'accounts',
    'messages',
    'message_locations',
    'classifications',
    'body_cache',
    'thread_summaries',
    'topics',
    'message_refs',
    'messages_fts',
  ]
  const KEPT_TABLES = [
    'send_log',
    'send_events',
    'send_bodies',
    'submissions',
    'templates',
    'ses_account',
    'idempotency_keys',
  ]

  function tableNames(db: Database): string[] {
    return db
      .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name)
  }

  test('a fresh store has the send tables only', () => {
    const db = new Database(':memory:')
    runMailMigrations(db)

    const names = tableNames(db)
    for (const table of MAIL_TABLES) expect(names).not.toContain(table)
    for (const table of KEPT_TABLES) expect(names).toContain(table)
  })
})
