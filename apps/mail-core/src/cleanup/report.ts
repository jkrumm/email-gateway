/** The cleanup report: senders and mailing lists ranked by volume, from the header mirror alone. */
import type { Sql } from '../db/client.ts'
import { liveSql, listKeySql, ownAddressSql, type Action, type Kind } from './keys.ts'
import { oneClickUrl } from './unsubscribe.ts'

export type UnsubscribeOffer = 'one_click' | 'link' | 'mailto' | 'none'

export type ReportRow = {
  account: string
  kind: Kind
  key: string
  messages: number
  bytes: number
  firstDate: string | null
  lastDate: string | null
  unread: number
  unreadShare: number
  lastReplyAt: string | null
  unsubscribe: UnsubscribeOffer
  sampleSubjects: string[]
  rule: { id: number; action: Action; archive: boolean } | null
}

export type ReportOptions = {
  /** an account id or address; every account when absent */
  account?: string | undefined
  kind: Kind
  order: 'count' | 'size' | 'last'
  limit: number
  /** only keys whose first message is newer than this and that look like a list; no decided rows */
  newSince?: Date | undefined
}

type Aggregate = {
  account_id: string
  address: string
  key: string
  messages: number
  bytes: number
  first_date: Date | null
  last_date: Date | null
  unread: number
  senders: string[]
  latest_unsubscribe: string | null
  latest_post: boolean | null
  subjects: string[]
}

const iso = (value: Date | null) => (value ? value.toISOString() : null)

/** The message date cannot be later than the first time the mirror saw it. */
export const reportDateSql = (sql: Sql) =>
  sql`CASE WHEN m.date > m.first_seen_at THEN m.first_seen_at ELSE m.date END`

/** What the newest List-Unsubscribe header lets the gateway do. */
export function offerOf(header: string | null, post: boolean | null): UnsubscribeOffer {
  if (!header) return 'none'
  // The executor's own test decides what counts as https: an offer is only as good as what can be requested.
  if (oneClickUrl(header)) return post ? 'one_click' : 'link'
  const targets = [...header.matchAll(/<([^>]+)>/g)].map(
    (match) => match[1]?.trim().toLowerCase() ?? '',
  )
  return targets.some((target) => target.startsWith('mailto:')) ? 'mailto' : 'none'
}

export async function buildReport(sql: Sql, options: ReportOptions): Promise<ReportRow[]> {
  const accounts = await sql<{ id: string; address: string }[]>`
    SELECT id, address FROM accounts
    WHERE ${options.account ? sql`(id = ${options.account} OR address = lower(${options.account}))` : sql`true`}
    ORDER BY provider DESC, address
  `
  const rows: ReportRow[] = []
  for (const account of accounts) rows.push(...(await accountRows(sql, account, options)))
  return rows
}

async function accountRows(
  sql: Sql,
  account: { id: string; address: string },
  options: ReportOptions,
): Promise<ReportRow[]> {
  const key = options.kind === 'list' ? listKeySql(sql) : sql`m.from_addr`
  const date = reportDateSql(sql)
  const order =
    options.order === 'size'
      ? sql`bytes DESC, messages DESC`
      : options.order === 'last'
        ? sql`last_date DESC NULLS LAST, messages DESC`
        : sql`messages DESC, bytes DESC`
  const since = options.newSince
  const aggregates = await sql<Aggregate[]>`
    SELECT ${account.id}::text AS account_id, ${account.address}::text AS address, ${key} AS key,
      count(*) AS messages, coalesce(sum(m.size), 0) AS bytes, min(${date}) AS first_date, max(${date}) AS last_date,
      count(*) FILTER (WHERE NOT (${'\\Seen'} = ANY(m.flags))) AS unread,
      (array_agg(DISTINCT m.from_addr))[1:20] AS senders,
      (array_agg(m.list_unsubscribe ORDER BY ${date} DESC NULLS LAST, m.id DESC) FILTER (WHERE m.list_unsubscribe IS NOT NULL))[1]
        AS latest_unsubscribe,
      (array_agg(m.list_unsubscribe_post ORDER BY ${date} DESC NULLS LAST, m.id DESC) FILTER (WHERE m.list_unsubscribe IS NOT NULL))[1]
        AS latest_post,
      (array_agg(m.subject ORDER BY ${date} DESC NULLS LAST, m.id DESC))[1:3] AS subjects
    FROM messages m
    WHERE m.account_id = ${account.id} AND ${liveSql(sql)} AND m.from_addr <> ''
      AND NOT ${ownAddressSql(sql, sql`m.from_addr`)}
      AND ${key} IS NOT NULL
      ${
        since
          ? sql`AND NOT EXISTS (
              SELECT 1 FROM cleanup_rules r
              WHERE r.account_id = m.account_id AND r.kind = ${options.kind} AND r.key = ${key}
            )`
          : sql``
      }
    GROUP BY ${key}
    ${
      since
        ? sql`HAVING min(${date}) >= ${since} AND bool_or(m.list_id IS NOT NULL OR m.list_unsubscribe IS NOT NULL)`
        : sql``
    }
    ORDER BY ${order}
    LIMIT ${options.limit}
  `
  if (aggregates.length === 0) return []
  const addresses = [...new Set(aggregates.flatMap((row) => row.senders))]
  const replies = await sql<{ addr: string; at: Date }[]>`
    SELECT addr, max(${date}) AS at
    FROM messages m CROSS JOIN LATERAL unnest(m.to_addrs) AS addr
    WHERE m.gone_at IS NULL AND ${ownAddressSql(sql, sql`m.from_addr`)}
      AND addr = ANY(${sql.array(addresses)}::text[])
    GROUP BY addr
  `
  const repliedAt = new Map(replies.map((reply) => [reply.addr, reply.at]))
  const rules = await sql<{ id: number; key: string; action: Action; archive: boolean }[]>`
    SELECT id, key, action, archive FROM cleanup_rules WHERE account_id = ${account.id} AND kind = ${options.kind}
  `
  const ruleOf = new Map(rules.map((rule) => [rule.key, rule]))
  return aggregates.map((row) => {
    const replied = row.senders
      .map((sender) => repliedAt.get(sender))
      .filter((at) => at !== undefined)
      .toSorted((a, b) => b.getTime() - a.getTime())[0]
    const rule = ruleOf.get(row.key)
    return {
      account: row.address,
      kind: options.kind,
      key: row.key,
      messages: row.messages,
      bytes: row.bytes,
      firstDate: iso(row.first_date),
      lastDate: iso(row.last_date),
      unread: row.unread,
      unreadShare: row.messages === 0 ? 0 : Math.round((row.unread / row.messages) * 1000) / 1000,
      lastReplyAt: replied ? replied.toISOString() : null,
      unsubscribe: offerOf(row.latest_unsubscribe, row.latest_post),
      sampleSubjects: row.subjects,
      rule: rule ? { id: rule.id, action: rule.action, archive: rule.archive } : null,
    }
  })
}
