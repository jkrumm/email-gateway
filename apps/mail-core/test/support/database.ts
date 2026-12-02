/** One migrated Postgres database for a test file. */
import { startTestDatabase } from 'basalt-server/test'
import { fileURLToPath } from 'node:url'
import { createSql, migrateOnStart, type Sql } from '../../src/db/client.ts'

export const MIGRATIONS = fileURLToPath(new URL('../../migrations', import.meta.url))

export type TestDb = { readonly sql: Sql; readonly url: string; readonly stop: () => Promise<void> }

export async function migratedDatabase(): Promise<TestDb> {
  const database = await startTestDatabase()
  await migrateOnStart(database.url, MIGRATIONS)
  const sql = createSql(database.url, 4)
  return {
    sql,
    url: database.url,
    stop: async () => {
      await sql.end({ timeout: 5 })
      await database.stop()
    },
  }
}

/** Empties every table between tests. */
export async function truncate(sql: Sql): Promise<void> {
  await sql`TRUNCATE accounts, topics, audit RESTART IDENTITY CASCADE`
}
