import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { env } from '../env'
import { openDatabase } from './client'

// The old `email-gateway.sqlite` still holds copies of the first submissions and
// the mails sent for them, so the retention of mail.sqlite applies to it too.
// A deploy without that file (or a test on ":memory:") prunes nothing, and the
// file is never created here. Returns how many rows went.
export function pruneLegacyStore(
  iso: string,
  { path = join(env.DATA_DIR, 'email-gateway.sqlite') }: { path?: string } = {},
): number {
  if (!existsSync(path)) return 0

  const db = openDatabase(path)
  try {
    return db.transaction(() => {
      db.run(
        'DELETE FROM emails_fts WHERE email_id IN (SELECT id FROM emails WHERE created_at < ?)',
        [iso],
      )
      // email_enrichments goes with its email (ON DELETE CASCADE).
      const emails = db.query('DELETE FROM emails WHERE created_at < ? RETURNING id').all(iso)
      const submissions = db
        .query('DELETE FROM submissions WHERE received_at < ? RETURNING id')
        .all(iso)
      return emails.length + submissions.length
    })()
  } finally {
    db.close()
  }
}
