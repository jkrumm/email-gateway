import type { Database } from 'bun:sqlite'
import { log } from '../telemetry/log'

// 1 MB at the 4 KB page size. Above it the free pages are not worth keeping, and
// they may hold rows deleted before secure_delete was on.
const KEEP_FREE_PAGES = 256

/**
 * Rewrites a store with many free pages (VACUUM) and empties its WAL, whose older
 * frames still hold what was deleted. VACUUM copies only the live pages, so it
 * costs memory and time by what is kept, not by the file's size. Never throws:
 * during a deploy the other container may hold the lock, and the daily prune
 * runs this again.
 */
export function reclaimFreePages(
  database: Database,
  { above = KEEP_FREE_PAGES }: { above?: number } = {},
): void {
  try {
    const free = database.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()!
    if (free.freelist_count > above) {
      database.run('VACUUM')
      log.info(`[db] reclaimed ${free.freelist_count} free pages`)
    }
    const wal = database.query<{ busy: number }, []>('PRAGMA wal_checkpoint(TRUNCATE)').get()!
    if (wal.busy) log.warn('[db] the WAL was not emptied, a reader holds it')
  } catch (error) {
    log.warn('[db] could not reclaim free pages', { error })
  }
}
