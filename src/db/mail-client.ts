import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Database } from 'bun:sqlite'
import { openSqlite } from 'basalt-server/sqlite'
import { env } from '../env'
import { ensureJobsSchema } from './jobs'
import { runMailMigrations } from './mail-migrations'
import { reclaimFreePages } from './reclaim'

/**
 * Opens (and migrates) the lean `mail.sqlite` database at the given path —
 * the new store from Wave 4 (docs/architecture.md §Lean store), kept
 * alongside the untouched `email-gateway.sqlite` (D4: the old file is
 * abandoned in place: only pruned and reclaimed, never deleted by code). Tests pass
 * ":memory:" for an isolated, ephemeral database.
 */
export function openMailDatabase(path: string): Database {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true })
  }

  // 5 s, not the helper's 10: a queue write sits inside the send routes' callers' 7 s abort.
  const database = openSqlite(path, { busyTimeoutMs: 5000 })
  // A delete overwrites its bytes with zeros: /privacy promises deleted data is gone.
  database.run('PRAGMA secure_delete = ON')
  runMailMigrations(database)
  ensureJobsSchema(database)
  reclaimFreePages(database)

  return database
}

let defaultMailDatabase: Database | null = null

function getDefaultMailDatabase(): Database {
  if (!defaultMailDatabase) {
    // Tests set DATA_DIR=":memory:" so the default singleton never
    // touches disk; every other value is a directory to store the file in.
    const path = env.DATA_DIR === ':memory:' ? ':memory:' : join(env.DATA_DIR, 'mail.sqlite')
    defaultMailDatabase = openMailDatabase(path)
  }
  return defaultMailDatabase
}

// Lazily opened so importing this module (e.g. for types) never touches the
// filesystem — only the first real query does. Named `mailDb` (not `db`) so
// the name stays distinct from the old store.
// oxlint-disable-next-line typescript/no-unsafe-class-instance-assignment -- lazy proxy stands in for the Database instance
export const mailDb: Database = new Proxy({} as Database, {
  get(_target, prop, _receiver) {
    const instance = getDefaultMailDatabase()
    const value = Reflect.get(instance, prop, instance)
    return typeof value === 'function' ? value.bind(instance) : value
  },
})
