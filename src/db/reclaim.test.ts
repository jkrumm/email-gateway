import { describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMailDatabase } from './mail-client'
import { reclaimFreePages } from './reclaim'

const MARKER = 'zebramarker'

function bytesOnDisk(path: string): string {
  return [path, `${path}-wal`]
    .filter((file) => existsSync(file))
    .map((file) => readFileSync(file, 'latin1'))
    .join('')
}

function withStore(run: (path: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'reclaim-'))
  try {
    run(join(dir, 'mail.sqlite'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('reclaiming the store', () => {
  test('opening shrinks a store full of free pages and leaves none of their text', () => {
    withStore((path) => {
      const old = openMailDatabase(path)
      old.run('PRAGMA secure_delete = OFF')
      old.run('CREATE TABLE dropped (body TEXT)')
      for (let i = 0; i < 600; i++) {
        old.run('INSERT INTO dropped VALUES (?)', [MARKER.repeat(400)])
      }
      old.run('DROP TABLE dropped')
      old.query('PRAGMA wal_checkpoint(TRUNCATE)').get()
      expect(bytesOnDisk(path)).toContain(MARKER)

      // The old container still has the file open during a deploy.
      const db = openMailDatabase(path)

      expect(db.query('PRAGMA freelist_count').get()).toEqual({ freelist_count: 0 })
      expect(statSync(path).size).toBeLessThan(1_000_000)
      expect(bytesOnDisk(path)).not.toContain(MARKER)
      db.close()
      old.close()
    })
  })

  test('a deleted row leaves no copy of its text in the file or the WAL', () => {
    withStore((path) => {
      const db = openMailDatabase(path)
      db.run('CREATE TABLE kept (body TEXT)')
      db.run('INSERT INTO kept VALUES (?)', [MARKER])
      db.query('PRAGMA wal_checkpoint(TRUNCATE)').get()

      db.run('DELETE FROM kept')
      reclaimFreePages(db)

      expect(bytesOnDisk(path)).not.toContain(MARKER)
      db.close()
    })
  })
})
