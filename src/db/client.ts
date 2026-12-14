import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Database } from 'bun:sqlite'
import { openSqlite } from 'basalt-server/sqlite'
import { runMigrations } from './migrations'

/**
 * Opens (and migrates) a SQLite database at the given path. Tests pass
 * ":memory:" for an isolated, ephemeral database.
 */
export function openDatabase(path: string): Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true })
  }

  // 5 s, not the helper's 10: a queue write sits inside the send routes' callers' 7 s abort.
  const database = openSqlite(path, { busyTimeoutMs: 5000 })
  // A delete overwrites its bytes with zeros: /privacy promises deleted data is gone.
  database.run('PRAGMA secure_delete = ON')
  runMigrations(database)

  return database
}
