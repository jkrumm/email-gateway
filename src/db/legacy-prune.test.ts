import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './client'
import { pruneLegacyStore } from './legacy-prune'

describe('pruneLegacyStore', () => {
  test('deletes old submissions and mails, with their search and enrichment rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-prune-'))
    const path = join(dir, 'email-gateway.sqlite')
    const db = openDatabase(path)
    for (const [id, at] of [
      ['old', '2026-09-15T08:00:00.000Z'],
      ['new', '2027-06-01T08:00:00.000Z'],
    ] as const) {
      db.run(
        `INSERT INTO submissions (id, received_at, source, verdict, confidence, reason, delivered, submission)
         VALUES (?, ?, 'fpp', 'legit', 0, 'r', 1, '{}')`,
        [id, at],
      )
      db.run(
        `INSERT INTO emails (id, direction, from_address, to_addresses, subject, created_at, attachments, synced_at)
         VALUES (?, 'outbound', 'a@example.com', '[]', 's', ?, '[]', ?)`,
        [id, at, at],
      )
      db.run(
        `INSERT INTO email_enrichments (email_id, status, attempts, updated_at)
         VALUES (?, 'pending', 0, ?)`,
        [id, at],
      )
      db.run(
        `INSERT INTO emails_fts (subject, from_address, to_addresses, text, summary, email_id)
         VALUES ('s', 'a@example.com', '', '', '', ?)`,
        [id],
      )
    }

    expect(pruneLegacyStore('2027-01-01T00:00:00.000Z', { path })).toBe(2)

    const ids = (sql: string) => db.query<{ id: string }, []>(sql).all()
    expect(ids('SELECT id FROM submissions')).toEqual([{ id: 'new' }])
    expect(ids('SELECT id FROM emails')).toEqual([{ id: 'new' }])
    expect(ids('SELECT email_id AS id FROM email_enrichments')).toEqual([{ id: 'new' }])
    expect(ids('SELECT email_id AS id FROM emails_fts')).toEqual([{ id: 'new' }])
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('leaves no copy of a pruned mail in the file, its search index included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'legacy-prune-'))
    const path = join(dir, 'email-gateway.sqlite')
    const db = openDatabase(path)
    db.run(
      `INSERT INTO emails_fts (subject, from_address, to_addresses, text, summary, email_id)
       VALUES ('zebramarker', 'a@example.com', '', 'zebramarker', '', 'old')`,
    )
    db.run(
      `INSERT INTO emails (id, direction, from_address, to_addresses, subject, created_at, attachments, synced_at)
       VALUES ('old', 'outbound', 'a@example.com', '[]', 'zebramarker', '2026-09-15', '[]', '2026-09-15')`,
    )
    db.close()

    expect(pruneLegacyStore('2027-01-01T00:00:00.000Z', { path })).toBe(1)

    expect(readFileSync(path, 'latin1')).not.toContain('zebramarker')
    expect(existsSync(`${path}-wal`) ? readFileSync(`${path}-wal`, 'latin1') : '').not.toContain(
      'zebramarker',
    )
    rmSync(dir, { recursive: true, force: true })
  })

  test('does nothing, and creates no file, where there is no old store', () => {
    const path = join(tmpdir(), `no-legacy-${crypto.randomUUID()}.sqlite`)

    expect(pruneLegacyStore('2027-01-01T00:00:00.000Z', { path })).toBe(0)
    expect(existsSync(path)).toBe(false)
  })
})
