/**
 * The rules pass: every pending classification meets the rules before it can meet the model. A verdict closes the row
 * (done, with its tier, no model call); no verdict leaves it pending with `rules_checked_at` set, which is what lets
 * the model pass pick it up. Signals come from one query, so the pass costs the database, never the provider.
 */
import { listKeySql } from '../cleanup/keys.ts'
import type { Sql } from '../db/client.ts'
import { tierByRules, type Signals, type Tier } from './rules.ts'

type Row = {
  message_id: number
  from_addr: string
  subject: string
  list_id: string | null
  list_unsubscribe: string | null
  list_unsubscribe_post: boolean
  precedence: string | null
  auto_submitted: string | null
  provider_labels: string[]
  in_spam: boolean
  from_owner: boolean
  cleanup: 'noise' | 'keep' | null
  replied: boolean
  sender_history: Tier | null
}

/** A sender's earlier mail counts as history from this many messages that all got the same tier. */
const HISTORY_MINIMUM = 3

function pendingSignals(sql: Sql, limit: number): Promise<Row[]> {
  return sql<Row[]>`
    SELECT c.message_id, m.from_addr, m.subject, m.list_id, m.list_unsubscribe, m.list_unsubscribe_post,
      m.precedence, m.auto_submitted, m.provider_labels,
      (${'SPAM'} = ANY(m.provider_labels) OR EXISTS (
        SELECT 1 FROM locations lo JOIN mailboxes bx ON bx.account_id = lo.account_id AND bx.path = lo.mailbox
        WHERE lo.message_id = m.id AND (bx.special_use = ${'\\Junk'} OR lo.mailbox = ${'Spam'})
      )) AS in_spam,
      (m.from_addr <> '' AND m.from_addr IN (SELECT lower(address) FROM accounts)) AS from_owner,
      (SELECT CASE WHEN count(*) = 0 THEN NULL WHEN bool_or(r.action <> 'keep') THEN 'noise' ELSE 'keep' END
        FROM cleanup_rules r
        WHERE r.account_id = m.account_id
          AND ((r.kind = 'sender' AND r.key = lower(btrim(m.from_addr))) OR (r.kind = 'list' AND r.key = ${listKeySql(sql)}))
      ) AS cleanup,
      (m.from_addr <> '' AND EXISTS (
        SELECT 1 FROM messages o
        WHERE o.gone_at IS NULL AND o.to_addrs @> ARRAY[m.from_addr]::text[]
          AND o.from_addr IN (SELECT lower(address) FROM accounts)
      )) AS replied,
      (SELECT CASE WHEN count(*) >= ${HISTORY_MINIMUM} AND count(DISTINCT h.tier) = 1 THEN min(h.tier) END
        FROM classifications h JOIN messages p ON p.id = h.message_id
        WHERE p.from_addr = m.from_addr AND m.from_addr <> '' AND p.gone_at IS NULL AND h.status = 'done'
          AND h.tier IS NOT NULL AND h.message_id <> m.id
      ) AS sender_history
    FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE c.status = 'pending' AND c.rules_checked_at IS NULL AND m.gone_at IS NULL
    ORDER BY m.date DESC NULLS LAST, m.id DESC
    LIMIT ${limit}
  `
}

const signalsOf = (row: Row): Signals => ({
  fromAddr: row.from_addr,
  subject: row.subject,
  listId: row.list_id,
  listUnsubscribe: row.list_unsubscribe,
  listUnsubscribePost: row.list_unsubscribe_post,
  precedence: row.precedence,
  autoSubmitted: row.auto_submitted,
  providerLabels: row.provider_labels,
  inSpam: row.in_spam,
  fromOwner: row.from_owner,
  cleanup: row.cleanup,
  replied: row.replied,
  senderHistory: row.sender_history,
})

/** Runs the rules over up to `limit` pending rows; returns how many it looked at. */
export async function rulePass(sql: Sql, limit: number): Promise<number> {
  const rows = await pendingSignals(sql, limit)
  for (const row of rows) {
    const decided = tierByRules(signalsOf(row))
    if (!decided) {
      await sql`UPDATE classifications SET rules_checked_at = now() WHERE message_id = ${row.message_id}`
      continue
    }
    await sql`
      UPDATE classifications SET
        status = 'done', tier = ${decided.tier}, category = ${decided.category}, priority = 'normal',
        action_required = ${decided.actionRequired}, model = ${`rule:${decided.rule}`},
        topic_status = ${decided.tier === 'noise' ? 'skipped' : 'pending'},
        classified_at = now(), rules_checked_at = now(), last_error = NULL
      WHERE message_id = ${row.message_id}
    `
  }
  return rows.length
}
