/**
 * The weekly digest: what the owner should look at after a week away. Topics that have mail waiting for an answer, the
 * loose needs-me mail that belongs to no topic, new senders (the ones that look like lists are flagged for the cleanup
 * page, so junk cannot pile up unnoticed), and a count per tier. Read-only; nothing here touches a provider.
 */
import { ownAddressSql } from '../cleanup/keys.ts'
import type { Sql } from '../db/client.ts'
import type { Tier } from './rules.ts'

export type DigestTopic = {
  id: number
  title: string
  summary: string | null
  importance: number
  lastDate: string | null
  /** messages in the window that need the owner */
  needsMe: number
  accounts: string[]
}

export type DigestMessage = {
  id: number
  account: string
  from: string
  subject: string
  date: string | null
}

export type DigestSender = {
  address: string
  name: string | null
  messages: number
  firstSeen: string | null
  accounts: string[]
  tiers: Tier[]
  listLike: boolean
  /** a list-like sender that never needed the owner: a candidate for the cleanup page */
  suggestCleanup: boolean
}

export type Digest = {
  days: number
  since: string
  counts: Record<Tier, number>
  topics: DigestTopic[]
  loose: DigestMessage[]
  newSenders: DigestSender[]
}

const iso = (date: Date | null): string | null => (date ? date.toISOString() : null)
const TOPIC_LIMIT = 20
const LOOSE_LIMIT = 20
const SENDER_LIMIT = 30

export async function digest(sql: Sql, options: { days: number; now: Date }): Promise<Digest> {
  const since = new Date(options.now.getTime() - options.days * 86_400_000)
  const [countRows, topicRows, looseRows, senderRows] = await Promise.all([
    sql<{ tier: Tier; n: number }[]>`
      SELECT c.tier, count(*) AS n FROM classifications c JOIN messages m ON m.id = c.message_id
      WHERE c.status = 'done' AND c.tier IS NOT NULL AND m.gone_at IS NULL AND m.date >= ${since} GROUP BY c.tier
    `,
    sql<
      {
        id: number
        title: string
        summary: string | null
        importance: number
        last_date: Date | null
        needs_me: number
        accounts: string[]
      }[]
    >`
      SELECT t.id, t.title, t.summary, t.importance, t.last_date,
        count(*) FILTER (WHERE c.tier = 'needs_me' AND m.date >= ${since}) AS needs_me,
        ARRAY(SELECT DISTINCT a2.address FROM messages m2 JOIN accounts a2 ON a2.id = m2.account_id
          WHERE m2.topic_id = t.id AND m2.gone_at IS NULL ORDER BY a2.address) AS accounts
      FROM topics t
      JOIN messages m ON m.topic_id = t.id AND m.gone_at IS NULL
      JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
      WHERE t.state = 'open'
      GROUP BY t.id
      HAVING count(*) FILTER (WHERE c.tier = 'needs_me' AND m.date >= ${since}) > 0
      ORDER BY t.importance DESC, t.last_date DESC NULLS LAST
      LIMIT ${TOPIC_LIMIT}
    `,
    sql<{ id: number; address: string; from_addr: string; subject: string; date: Date | null }[]>`
      SELECT m.id, a.address, m.from_addr, m.subject, m.date
      FROM messages m JOIN accounts a ON a.id = m.account_id
      JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
      WHERE c.tier = 'needs_me' AND m.topic_id IS NULL AND m.gone_at IS NULL AND m.date >= ${since}
      ORDER BY m.date DESC
      LIMIT ${LOOSE_LIMIT}
    `,
    sql<
      {
        from_addr: string
        name: string | null
        messages: number
        first_seen: Date | null
        accounts: string[]
        tiers: Tier[]
        list_like: boolean
      }[]
    >`
      SELECT m.from_addr, max(m.from_name) AS name, count(*) AS messages, min(m.date) AS first_seen,
        array_agg(DISTINCT a.address ORDER BY a.address) AS accounts,
        coalesce(array_agg(DISTINCT c.tier) FILTER (WHERE c.tier IS NOT NULL), '{}') AS tiers,
        bool_or(m.list_id IS NOT NULL OR m.list_unsubscribe IS NOT NULL) AS list_like
      FROM messages m JOIN accounts a ON a.id = m.account_id
      LEFT JOIN classifications c ON c.message_id = m.id AND c.status = 'done'
      WHERE m.gone_at IS NULL AND m.from_addr <> '' AND NOT ${ownAddressSql(sql, sql`m.from_addr`)}
      GROUP BY m.from_addr
      HAVING min(m.date) >= ${since}
        AND NOT EXISTS (SELECT 1 FROM cleanup_rules r WHERE r.kind = 'sender' AND r.key = m.from_addr)
      ORDER BY count(*) DESC, min(m.date) DESC
      LIMIT ${SENDER_LIMIT}
    `,
  ])
  const counts: Record<Tier, number> = { needs_me: 0, worth_reading: 0, records: 0, noise: 0 }
  for (const row of countRows) counts[row.tier] = row.n
  return {
    days: options.days,
    since: since.toISOString(),
    counts,
    topics: topicRows.map((row) => ({
      id: row.id,
      title: row.title,
      summary: row.summary,
      importance: row.importance,
      lastDate: iso(row.last_date),
      needsMe: row.needs_me,
      accounts: row.accounts,
    })),
    loose: looseRows.map((row) => ({
      id: row.id,
      account: row.address,
      from: row.from_addr,
      subject: row.subject,
      date: iso(row.date),
    })),
    newSenders: senderRows.map((row) => ({
      address: row.from_addr,
      name: row.name,
      messages: row.messages,
      firstSeen: iso(row.first_seen),
      accounts: row.accounts,
      tiers: row.tiers,
      listLike: row.list_like,
      suggestCleanup: row.list_like && !row.tiers.includes('needs_me'),
    })),
  }
}
