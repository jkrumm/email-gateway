import type { Database } from 'bun:sqlite'
import {
  DEFAULT_MIN_IMPORTANCE,
  HIDDEN_IMPORTANCE,
  NOISE_CATEGORIES,
  rankMessage,
} from '../enrich/importance'

// Topics above threads: one matter, whatever the subjects and senders. A
// message points at its topic (messages.topic_id); the topic row carries the
// aggregates the ranked list sorts and filters by, rewritten from its members
// by refresh() on every membership or classification change.

export const TOPIC_CLOSED_AFTER_MS = 60 * 24 * 60 * 60_000
// A topic is offered to a message this close to it, on either side: sync
// ingests newest first, so the older mail of a matter can arrive last.
export const TOPIC_CANDIDATE_WINDOW_MS = 30 * 24 * 60 * 60_000
// What keeps the assignment prompt short: the most recent matters of one sender.
const CANDIDATE_LIMIT = 12

const DEFAULT_LIMIT = 25
const MAX_LIMIT = 100

export type TopicState = 'open' | 'closed'

export interface Topic {
  id: string
  title: string
  summary: string
  organisation: string | null
  category: string | null
  importance: number
  needsMe: boolean
  state: TopicState
  firstAt: string
  lastAt: string
  messageCount: number
  accounts: string[]
}

export interface TopicMessage {
  key: string
  account: string
  direction: 'inbound' | 'outbound'
  fromAddress: string | null
  toAddresses: string[]
  subject: string | null
  date: string
  threadKey: string | null
  category: string | null
  priority: string | null
  actionRequired: boolean | null
  summary: string | null
  importance: number
}

// What topic assignment needs to know about one message.
export interface AssignableMessage {
  key: string
  account: string
  direction: 'inbound' | 'outbound'
  fromAddress: string | null
  toAddresses: string[]
  subject: string | null
  date: string
  threadKey: string | null
  messageId: string | null
  topicId: string | null
  classified: boolean
  category: string | null
  summary: string | null
}

export interface ListTopicsFilters {
  minImportance?: number
  category?: string
  needsMe?: boolean
  accountIds?: string[]
  state?: TopicState
  limit?: number
  cursor?: string
}

export interface ListTopicsResult {
  rows: Topic[]
  nextCursor: string | null
}

export type MergeResult = { ok: true; topic: Topic } | { ok: false; error: 'not_found' }

export type SplitResult =
  | { ok: true; topic: Topic; source: Topic }
  | { ok: false; error: 'not_found' | 'invalid_messages' }

interface TopicRow {
  id: string
  title: string
  summary: string
  organisation: string | null
  category: string | null
  importance: number
  needs_me: number
  first_at: string
  last_at: string
  message_count: number
  accounts: string | null
}

interface MemberRow {
  key: string
  account: string
  direction: 'inbound' | 'outbound'
  from_address: string | null
  to_addresses: string
  subject: string | null
  date: string
  thread_key: string | null
  organisation: string | null
  category: string | null
  priority: string | null
  action_required: number | null
  summary: string | null
}

const TOPIC_COLUMNS = `t.id, t.title, t.summary, t.organisation, t.category, t.importance,
  t.needs_me, t.first_at, t.last_at, t.message_count,
  (SELECT json_group_array(account) FROM
    (SELECT DISTINCT account FROM messages WHERE topic_id = t.id ORDER BY account)
  ) AS accounts`

// The one rule for what a message may join, by thread or by organisation:
// noise only a topic that is all noise, anything else only a topic that is not.
// So a spoofed mail never rewrites a matter the owner reads, and a topic spam
// opened never takes real mail in. (A merge by the owner may mix them.)
function sameSide(noise: boolean): string {
  const list = NOISE_CATEGORIES.map((category) => `'${category}'`).join(', ')
  return `${noise ? 'NOT ' : ''}EXISTS (
    SELECT 1 FROM messages s LEFT JOIN classifications sc ON sc.key = s.key
    WHERE s.topic_id = t.id AND (sc.category IS NULL OR sc.category NOT IN (${list}))
  )`
}

type CursorValues = [open: number, importance: number, lastAt: string, id: string]

function encodeCursor(values: CursorValues): string {
  return Buffer.from(JSON.stringify(values), 'utf-8').toString('base64url')
}

function decodeCursor(cursor: string): CursorValues {
  try {
    const values: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf-8'))
    if (
      Array.isArray(values) &&
      typeof values[0] === 'number' &&
      typeof values[1] === 'number' &&
      typeof values[2] === 'string' &&
      typeof values[3] === 'string'
    ) {
      return [values[0], values[1], values[2], values[3]]
    }
  } catch {
    // Falls through to the one error every cursor decoder throws.
  }
  throw new Error('Invalid cursor')
}

const toBoolean = (value: number | null): boolean | null => (value === null ? null : value === 1)

export function createTopicsRepo(db: Database, { now = () => new Date() } = {}) {
  const closedBefore = (): string => new Date(now().getTime() - TOPIC_CLOSED_AFTER_MS).toISOString()

  function toTopic(row: TopicRow, cutoff: string): Topic {
    return {
      id: row.id,
      title: row.title,
      summary: row.summary,
      organisation: row.organisation,
      category: row.category,
      importance: row.importance,
      needsMe: row.needs_me === 1,
      state: row.last_at >= cutoff ? 'open' : 'closed',
      firstAt: row.first_at,
      lastAt: row.last_at,
      messageCount: row.message_count,
      accounts: row.accounts ? (JSON.parse(row.accounts) as string[]) : [],
    }
  }

  function getTopic(id: string): Topic | null {
    const row = db
      .query<TopicRow, [string]>(`SELECT ${TOPIC_COLUMNS} FROM topics t WHERE t.id = ?`)
      .get(id)
    return row ? toTopic(row, closedBefore()) : null
  }

  function memberRows(topicId: string): MemberRow[] {
    return db
      .query<MemberRow, [string]>(
        `SELECT m.key, m.account, m.direction, m.from_address, m.to_addresses, m.subject,
                m.date, m.thread_key, m.organisation,
                c.category, c.priority, c.action_required, c.summary
         FROM messages m
         LEFT JOIN classifications c ON c.key = m.key
         WHERE m.topic_id = ?
         ORDER BY m.date ASC, m.key ASC`,
      )
      .all(topicId)
  }

  const rankRow = (row: MemberRow): number =>
    rankMessage({
      category: row.category,
      priority: row.priority,
      actionRequired: toBoolean(row.action_required),
    })

  // Oldest first.
  function listTopicMessages(topicId: string): TopicMessage[] {
    return memberRows(topicId).map((row) => ({
      key: row.key,
      account: row.account,
      direction: row.direction,
      fromAddress: row.from_address,
      toAddresses: JSON.parse(row.to_addresses) as string[],
      subject: row.subject,
      date: row.date,
      threadKey: row.thread_key,
      category: row.category,
      priority: row.priority,
      actionRequired: toBoolean(row.action_required),
      summary: row.summary,
      importance: rankRow(row),
    }))
  }

  // Rewrites the aggregates from the members; a topic with none is deleted.
  function refresh(topicId: string): void {
    const members = memberRows(topicId)
    if (members.length === 0) {
      db.run('DELETE FROM topics WHERE id = ?', [topicId])
      return
    }

    let top = members[0]!
    let importance = HIDDEN_IMPORTANCE
    let needsMe = false
    for (const member of members) {
      const rank = rankRow(member)
      // Members run oldest first, so the newest of the top-ranked ones wins.
      if (rank >= importance) {
        importance = rank
        top = member
      }
      if (rank >= DEFAULT_MIN_IMPORTANCE && member.action_required === 1) needsMe = true
    }

    db.run(
      `UPDATE topics SET category = ?, importance = ?, needs_me = ?, first_at = ?, last_at = ?,
         message_count = ?, organisation = ?, updated_at = ?
       WHERE id = ?`,
      [
        top.category,
        importance,
        needsMe ? 1 : 0,
        members[0]!.date,
        members.at(-1)!.date,
        members.length,
        members[0]!.organisation,
        now().toISOString(),
        topicId,
      ],
    )
  }

  function insertTopic({ title, summary }: { title: string; summary: string }): string {
    const id = crypto.randomUUID()
    const nowIso = now().toISOString()
    db.run(
      `INSERT INTO topics (id, title, summary, first_at, last_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, title, summary, nowIso, nowIso, nowIso, nowIso],
    )
    return id
  }

  function updateText(id: string, { title, summary }: { title?: string; summary: string }): void {
    db.run(
      'UPDATE topics SET title = COALESCE(?, title), summary = ?, updated_at = ? WHERE id = ?',
      [title ?? null, summary, now().toISOString(), id],
    )
  }

  function getAssignable(key: string): AssignableMessage | null {
    const row = db
      .query<
        Omit<MemberRow, 'organisation' | 'priority' | 'action_required'> & {
          message_id: string | null
          topic_id: string | null
          classified: number
        },
        [string]
      >(
        `SELECT m.key, m.account, m.direction, m.from_address, m.to_addresses, m.subject,
                m.date, m.thread_key, m.message_id, m.topic_id,
                c.category IS NOT NULL AS classified, c.category, c.summary
         FROM messages m
         LEFT JOIN classifications c ON c.key = m.key
         WHERE m.key = ?`,
      )
      .get(key)
    if (!row) return null
    return {
      key: row.key,
      account: row.account,
      direction: row.direction,
      fromAddress: row.from_address,
      toAddresses: JSON.parse(row.to_addresses) as string[],
      subject: row.subject,
      date: row.date,
      threadKey: row.thread_key,
      messageId: row.message_id,
      topicId: row.topic_id,
      classified: row.classified === 1,
      category: row.category,
      summary: row.summary,
    }
  }

  // The topic another message of the same thread already belongs to.
  function topicOfThread(threadKey: string, { noise }: { noise: boolean }): Topic | null {
    const row = db
      .query<{ id: string }, [string]>(
        `SELECT t.id FROM messages m
         JOIN topics t ON t.id = m.topic_id
         WHERE m.thread_key = ? AND ${sameSide(noise)}
         ORDER BY m.date DESC LIMIT 1`,
      )
      .get(threadKey)
    return row ? getTopic(row.id) : null
  }

  // Topics holding mail of this organisation near the message's date.
  function candidates({
    organisation,
    date,
    noise,
  }: {
    organisation: string
    date: string
    noise: boolean
  }): Topic[] {
    const at = new Date(date).getTime()
    const earliest = new Date(at - TOPIC_CANDIDATE_WINDOW_MS).toISOString()
    const latest = new Date(at + TOPIC_CANDIDATE_WINDOW_MS).toISOString()
    const cutoff = closedBefore()
    return db
      .query<TopicRow, [string, string, string, number]>(
        `SELECT ${TOPIC_COLUMNS} FROM topics t
         WHERE EXISTS (SELECT 1 FROM messages m WHERE m.topic_id = t.id AND m.organisation = ?)
           AND t.last_at >= ? AND t.first_at <= ?
           AND ${sameSide(noise)}
         ORDER BY t.last_at DESC
         LIMIT ?`,
      )
      .all(organisation, earliest, latest, CANDIDATE_LIMIT)
      .map((row) => toTopic(row, cutoff))
  }

  // Puts one message into a topic (an existing one, or a new one when topicId
  // is null) and stores the topic's current title and summary.
  function assign({
    key,
    topicId,
    organisation,
    title,
    summary,
  }: {
    key: string
    topicId: string | null
    organisation: string | null
    title: string
    summary: string
  }): string {
    return db.transaction(() => {
      // The topic may have been merged away while the model was answering.
      const existing = topicId && getTopic(topicId) ? topicId : null
      const id = existing ?? insertTopic({ title, summary })
      if (existing) updateText(id, { title, summary })
      db.run('UPDATE messages SET topic_id = ?, organisation = ? WHERE key = ?', [
        id,
        organisation,
        key,
      ])
      refresh(id)
      return id
    })()
  }

  function listTopics(filters: ListTopicsFilters = {}): ListTopicsResult {
    const limit = Math.min(Math.max(filters.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT)
    const cutoff = closedBefore()
    const conditions = ['t.importance >= ?']
    const params: (string | number)[] = [filters.minImportance ?? DEFAULT_MIN_IMPORTANCE]

    if (filters.needsMe !== undefined) {
      conditions.push('t.needs_me = ?')
      params.push(filters.needsMe ? 1 : 0)
    }
    if (filters.category) {
      conditions.push(
        `EXISTS (SELECT 1 FROM messages m JOIN classifications c ON c.key = m.key
                 WHERE m.topic_id = t.id AND c.category = ?)`,
      )
      params.push(filters.category)
    }
    if (filters.accountIds && filters.accountIds.length > 0) {
      conditions.push(
        `EXISTS (SELECT 1 FROM messages m WHERE m.topic_id = t.id
                 AND m.account IN (${filters.accountIds.map(() => '?').join(', ')}))`,
      )
      params.push(...filters.accountIds)
    }
    if (filters.state) {
      conditions.push(filters.state === 'open' ? 't.last_at >= ?' : 't.last_at < ?')
      params.push(cutoff)
    }
    if (filters.cursor) {
      conditions.push('((t.last_at >= ?), t.importance, t.last_at, t.id) < (?, ?, ?, ?)')
      params.push(cutoff, ...decodeCursor(filters.cursor))
    }

    const rows = db
      .query<TopicRow, (string | number)[]>(
        `SELECT ${TOPIC_COLUMNS} FROM topics t
         WHERE ${conditions.join(' AND ')}
         ORDER BY (t.last_at >= ?) DESC, t.importance DESC, t.last_at DESC, t.id DESC
         LIMIT ?`,
      )
      .all(...params, cutoff, limit + 1)

    const page = rows.slice(0, limit).map((row) => toTopic(row, cutoff))
    const last = page.at(-1)
    return {
      rows: page,
      nextCursor:
        rows.length > limit && last
          ? encodeCursor([last.state === 'open' ? 1 : 0, last.importance, last.lastAt, last.id])
          : null,
    }
  }

  // The owner's correction: every message of `sourceIds` joins `targetId`.
  // A data fix only — nothing learns from it.
  function merge(targetId: string, sourceIds: string[]): MergeResult {
    const sources = [...new Set(sourceIds)].filter((id) => id !== targetId)
    return db.transaction((): MergeResult => {
      if (![targetId, ...sources].every((id) => getTopic(id))) {
        return { ok: false, error: 'not_found' }
      }
      for (const source of sources) {
        db.run('UPDATE messages SET topic_id = ? WHERE topic_id = ?', [targetId, source])
        refresh(source)
      }
      refresh(targetId)
      return { ok: true, topic: getTopic(targetId)! }
    })()
  }

  // The reverse correction: the named messages leave for a topic of their own.
  function split(topicId: string, messageKeys: string[], title?: string): SplitResult {
    const keys = [...new Set(messageKeys)]
    return db.transaction((): SplitResult => {
      if (!getTopic(topicId)) return { ok: false, error: 'not_found' }
      const members = listTopicMessages(topicId)
      const moving = members.filter((member) => keys.includes(member.key))
      // Every key must be a member, and something has to stay behind.
      if (
        moving.length === 0 ||
        moving.length !== keys.length ||
        moving.length === members.length
      ) {
        return { ok: false, error: 'invalid_messages' }
      }

      const newest = moving.at(-1)!
      const id = insertTopic({
        title: title ?? (newest.subject || '(no subject)'),
        summary: newest.summary || newest.subject || '',
      })
      db.run(`UPDATE messages SET topic_id = ? WHERE key IN (${keys.map(() => '?').join(', ')})`, [
        id,
        ...keys,
      ])
      refresh(id)
      refresh(topicId)
      return { ok: true, topic: getTopic(id)!, source: getTopic(topicId)! }
    })()
  }

  // The oldest inbound message since `since` still outside every topic, after
  // the given position.
  function nextUnassigned(
    since: string,
    after?: { date: string; key: string },
  ): { key: string; date: string; classified: boolean } | null {
    const position = after ?? { date: since, key: '' }
    const row = db
      .query<{ key: string; date: string; classified: number }, [string, string, string]>(
        `SELECT m.key, m.date, c.category IS NOT NULL AS classified
         FROM messages m
         LEFT JOIN classifications c ON c.key = m.key
         WHERE m.direction = 'inbound' AND m.topic_id IS NULL AND m.date >= ?
           AND (m.date, m.key) > (?, ?)
         ORDER BY m.date ASC, m.key ASC
         LIMIT 1`,
      )
      .get(since, position.date, position.key)
    return row ? { key: row.key, date: row.date, classified: row.classified === 1 } : null
  }

  function countUnassigned(since: string): number {
    return db
      .query<{ count: number }, [string]>(
        `SELECT COUNT(*) AS count FROM messages
         WHERE direction = 'inbound' AND topic_id IS NULL AND date >= ?`,
      )
      .get(since)!.count
  }

  function counts(): { topics: number; messages: number } {
    return db
      .query<{ topics: number; messages: number }, []>(
        `SELECT (SELECT COUNT(*) FROM topics) AS topics,
                (SELECT COUNT(*) FROM messages WHERE topic_id IS NOT NULL) AS messages`,
      )
      .get()!
  }

  return {
    getTopic,
    listTopics,
    listTopicMessages,
    getAssignable,
    topicOfThread,
    candidates,
    assign,
    refresh,
    updateText,
    merge,
    split,
    nextUnassigned,
    countUnassigned,
    counts,
  }
}

export type TopicsRepo = ReturnType<typeof createTopicsRepo>
