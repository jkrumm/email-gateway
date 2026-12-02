/**
 * The write-back: a message's tier becomes the provider label `gw/<name>` (Gmail) or `Labels/gw-<name>` (Proton), so
 * the triage shows in the providers' own apps. One switch per tier (TRIAGE_LABELS); a tier that is off is not
 * written. Only recent mail is labelled and never Spam, so a backfill of old mail does not become thousands of Bridge
 * writes. Every label goes through changeLabels: the gw/ namespace, one audit row, no path to anything else.
 */
import { changeLabels, type EditDeps } from '../write/labels.ts'
import type { Tier } from './rules.ts'

/** The label each tier is written as. */
export const TIER_LABELS: Readonly<Record<Tier, string>> = {
  needs_me: 'needs-me',
  worth_reading: 'worth-reading',
  records: 'records',
  noise: 'noise',
}

export const ACTOR = 'triage'

export type LabelDeps = EditDeps & {
  /** The tiers whose label is written. */
  readonly enabled: ReadonlySet<Tier>
  /** Mail older than this many days is not labelled. */
  readonly windowDays: number
}

const MAX_ATTEMPTS = 5
const BACKOFF_MINUTES = 15

type Pending = { message_id: number; tier: Tier; labeled_tier: Tier | null }

/** Writes up to `limit` labels; returns how many messages it tried. */
export async function labelBatch(deps: LabelDeps, limit: number): Promise<number> {
  if (deps.enabled.size === 0) return 0
  const { sql } = deps
  const rows = await sql<Pending[]>`
    SELECT c.message_id, c.tier, c.labeled_tier
    FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE c.status = 'done' AND c.tier IS NOT NULL AND c.labeled_tier IS DISTINCT FROM c.tier
      AND (c.tier = ANY(${sql.array([...deps.enabled])}::text[]) OR c.labeled_tier IS NOT NULL)
      AND c.label_attempts < ${MAX_ATTEMPTS} AND c.label_next_at <= now()
      AND m.gone_at IS NULL AND m.date >= now() - make_interval(days => ${deps.windowDays})
      AND NOT (${'SPAM'} = ANY(m.provider_labels) OR EXISTS (
        SELECT 1 FROM locations lo JOIN mailboxes bx ON bx.account_id = lo.account_id AND bx.path = lo.mailbox
        WHERE lo.message_id = m.id AND (bx.special_use = ${'\\Junk'} OR lo.mailbox = ${'Spam'})
      ))
    ORDER BY m.date DESC, m.id DESC
    LIMIT ${limit}
  `
  for (const row of rows) {
    const target = deps.enabled.has(row.tier) ? TIER_LABELS[row.tier] : undefined
    const previous = row.labeled_tier === null ? undefined : TIER_LABELS[row.labeled_tier]
    const result = await changeLabels(deps, ACTOR, row.message_id, {
      add: target === undefined ? [] : [target],
      remove: previous === undefined ? [] : [previous],
    })
    if (result.ok) {
      await sql`
        UPDATE classifications SET labeled_tier = ${target === undefined ? null : row.tier},
          labeled_at = now(), label_error = NULL, label_attempts = 0
        WHERE message_id = ${row.message_id}
      `
      continue
    }
    const code = result.reason === 'provider_error' ? result.code : result.reason
    // A message that cannot be named on its provider will not become nameable by waiting.
    const hopeless = result.reason !== 'provider_error'
    await sql`
      UPDATE classifications SET label_error = ${code},
        label_attempts = ${hopeless ? MAX_ATTEMPTS : sql`label_attempts + 1`},
        label_next_at = now() + make_interval(mins => ${BACKOFF_MINUTES} * (label_attempts + 1))
      WHERE message_id = ${row.message_id}
    `
  }
  return rows.length
}
