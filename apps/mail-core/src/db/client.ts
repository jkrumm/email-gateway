/**
 * The postgres-js client and the boot migration. Migrations are plain SQL files in `migrations/`, applied in name
 * order, each in its own transaction, under a session advisory lock held on a connection of its own (the pattern of
 * basalt-server's reference app). The journal is `mail.schema_migrations`.
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import postgres from 'postgres'

export type Sql = postgres.Sql
/** The client inside `sql.begin`. */
export type Tx = postgres.TransactionSql

const APPLICATION_NAME = 'mail-core'
const SCHEMA = 'mail'

/** int8 as a number: ids, UIDs, sizes and counts all stay far below 2^53. */
const int8 = {
  to: 20,
  from: [20],
  serialize: (value: number) => String(value),
  parse: (value: string) => Number(value),
}

/** The limits of a serving connection, in milliseconds. */
const SERVING_LIMITS = {
  statement_timeout: 30_000,
  lock_timeout: 10_000,
  idle_in_transaction_session_timeout: 60_000,
}

function open(url: string, max: number, limits: Record<string, number>): Sql {
  return postgres(url, {
    max,
    types: { int8 },
    connection: { application_name: APPLICATION_NAME, search_path: SCHEMA, ...limits },
    onnotice: () => {},
  })
}

/** The serving pool. Nothing connects before the first query. */
export function createSql(url: string, max = 8): Sql {
  return open(url, max, SERVING_LIMITS)
}

const LOCK_NAMESPACE = 1_835_100_492
const LOCK_MIGRATE = 1

/** Applies every migration not yet in the journal. Two processes that start together run them one after the other. */
export async function migrateOnStart(url: string, folder: string): Promise<string[]> {
  const lock = open(url, 1, {})
  const work = open(url, 1, {})
  try {
    await lock`SELECT pg_advisory_lock(${LOCK_NAMESPACE}, ${LOCK_MIGRATE})`
    await work.unsafe(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`)
    await work`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`
    const done = new Set(
      (await work<{ name: string }[]>`SELECT name FROM schema_migrations`).map((row) => row.name),
    )
    const files = (await readdir(folder)).filter((name) => name.endsWith('.sql')).toSorted()
    const applied: string[] = []
    for (const name of files) {
      if (done.has(name)) continue
      const text = await Bun.file(join(folder, name)).text()
      await work.begin(async (tx) => {
        await tx.unsafe(text).simple()
        await tx`INSERT INTO schema_migrations (name) VALUES (${name})`
      })
      applied.push(name)
    }
    return applied
  } finally {
    await work.end({ timeout: 5 })
    await lock.end({ timeout: 5 })
  }
}
