import type { Database } from 'bun:sqlite'

// Job kinds no handler serves any more: the mail sync and its enrichment moved to the mail core, and
// `reconcile_send_log` went with Resend. The runner never claims an unregistered kind, so these rows would sit
// pending forever.
const RETIRED_KINDS = [
  'sync_tick',
  'classify',
  'jev_message',
  'assign_topic',
  'topic_summary',
  'topic_backfill',
  'reconcile_send_log',
] as const

// Resend is no longer a provider (Wave 15). Migration 5 marks its in-flight send_log rows 'failed'; this drops
// the pending `send` jobs still pointing at them and every job of a retired kind. It lives at boot, not in a
// migration, because the jobs table is created by ensureJobsSchema *after* migrations run and may not exist yet.
// Run once after both and before the runner claims anything; idempotent.
export function discardRetiredJobs(db: Database): number {
  const sends = db.run(
    `DELETE FROM jobs
      WHERE kind = 'send' AND status = 'pending'
        AND json_extract(payload_json, '$.id') IN (
          SELECT id FROM send_log WHERE provider = 'resend'
        )`,
  ).changes
  const retired = db.run(
    `DELETE FROM jobs WHERE kind IN (${RETIRED_KINDS.map(() => '?').join(', ')})`,
    [...RETIRED_KINDS],
  ).changes
  return sends + retired
}
