/**
 * Triage of the queue: the rules decide first (src/triage/rulepass.ts), the model reads only what they leave, once,
 * with no tools. A message enters the queue at ingest when it is in the classification window (src/sync/ingest.ts),
 * and the history enters through the backfill (src/triage/backfill.ts); the model reads it once its body is stored.
 */
import { isNoise, rankMessage } from '../../../../src/enrich/importance.ts'
import { senderOrganisation } from '../../../../src/enrich/sender-organisation.ts'
import type { Sql } from '../db/client.ts'
import { rulePass } from '../triage/rulepass.ts'
import type { Tier } from '../triage/rules.ts'
import { labelBatch, type LabelDeps } from '../triage/labels.ts'
import { errorCode } from '../sync/scheduler.ts'
import type { Classification, Classifier } from './model.ts'

export type { Tier }

/** The tier of a model verdict: the rules (src/triage/rules.ts) decide first, this is for what they leave. */
export function tierOf(result: Pick<Classification, 'category' | 'actionRequired'>): Tier {
  if (isNoise(result.category)) return 'noise'
  if (result.actionRequired) return 'needs_me'
  if (result.category === 'invoice' || result.category === 'notification') return 'records'
  return 'worth_reading'
}

const MAX_ATTEMPTS = 9
const BACKOFF_MINUTES = [1, 5, 15, 60, 180, 360, 720, 1440]
/** Topics are searched among the sender's matters active within this many days of the message. */
const CANDIDATE_WINDOW_DAYS = 180
const MAX_CANDIDATES = 8

type Queued = {
  message_id: number
  subject: string
  from_addr: string
  to_addrs: string[]
  body_text: string | null
  body_html: string | null
  address: string
}

/** Model calls in flight at once when the caller names no number (LLM_CONCURRENCY): a call takes seconds. */
const DEFAULT_CONCURRENCY = 6

/** Runs `work` over the items, `size` at a time. */
async function inPool<T>(items: readonly T[], size: number, work: (item: T) => Promise<void>) {
  for (let start = 0; start < items.length; start += size) {
    await Promise.all(items.slice(start, start + size).map(work))
  }
}

export async function classifyBatch(
  sql: Sql,
  classifier: Classifier,
  limit: number,
  concurrency = DEFAULT_CONCURRENCY,
): Promise<number> {
  const rows = await sql<Queued[]>`
    SELECT c.message_id, m.subject, m.from_addr, m.to_addrs, m.body_text, m.body_html, a.address
    FROM classifications c
    JOIN messages m ON m.id = c.message_id
    JOIN accounts a ON a.id = m.account_id
    WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL AND c.next_attempt_at <= now()
      AND m.body_fetched_at IS NOT NULL AND m.gone_at IS NULL
    ORDER BY m.date DESC NULLS LAST
    LIMIT ${limit}
  `
  await inPool(rows, concurrency, async (row) => {
    try {
      const result = await classifier.classify({
        direction: row.from_addr === row.address ? 'outbound' : 'inbound',
        fromAddress: row.from_addr,
        toAddresses: row.to_addrs,
        subject: row.subject,
        text: row.body_text,
        html: row.body_text ? null : row.body_html,
      })
      await sql`
        UPDATE classifications SET
          status = 'done', category = ${result.category}, priority = ${result.priority},
          action_required = ${result.actionRequired}, summary = ${result.summary},
          suggested_action = ${result.suggestedAction}, language = ${result.language},
          facts = ${sql.json(result.facts.map((fact) => ({ label: fact.label, value: fact.value })))}, tier = ${tierOf(result)}, model = ${result.model},
          input_tokens = ${result.usage?.inputTokens ?? null}, output_tokens = ${result.usage?.outputTokens ?? null},
          topic_status = ${isNoise(result.category) ? 'skipped' : 'pending'},
          classified_at = now(), last_error = NULL, attempts = attempts + 1
        WHERE message_id = ${row.message_id}
      `
    } catch (error) {
      await fail(sql, row.message_id, errorCode(error))
    }
  })
  return rows.length
}

async function fail(sql: Sql, messageId: number, code: string): Promise<void> {
  const [row] = await sql<{ attempts: number }[]>`
    UPDATE classifications SET attempts = attempts + 1, last_error = ${code} WHERE message_id = ${messageId}
    RETURNING attempts
  `
  const attempts = row?.attempts ?? MAX_ATTEMPTS
  if (attempts >= MAX_ATTEMPTS) {
    await sql`UPDATE classifications SET status = 'failed' WHERE message_id = ${messageId}`
    return
  }
  const minutes = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] ?? 60
  await sql`
    UPDATE classifications SET next_attempt_at = now() + make_interval(mins => ${minutes}) WHERE message_id = ${messageId}
  `
}

type Assignable = {
  message_id: number
  subject: string
  from_addr: string
  to_addrs: string[]
  date: Date | null
  thread_id: number | null
  address: string
  category: string | null
  priority: string | null
  action_required: boolean | null
  summary: string | null
}

type CandidateRow = { id: number; title: string; summary: string | null; last_date: Date | null }

export async function assignTopics(
  sql: Sql,
  classifier: Classifier,
  limit: number,
  concurrency = DEFAULT_CONCURRENCY,
): Promise<number> {
  const rows = await sql<Assignable[]>`
    SELECT c.message_id, m.subject, m.from_addr, m.to_addrs, m.date, m.thread_id, a.address,
      c.category, c.priority, c.action_required, c.summary
    FROM classifications c
    JOIN messages m ON m.id = c.message_id
    JOIN accounts a ON a.id = m.account_id
    WHERE c.status = 'done' AND c.topic_status = 'pending' AND m.topic_id IS NULL
    ORDER BY m.date ASC NULLS LAST
    LIMIT ${limit}
  `
  // One sender's organisation is filed in order, so two mails of one matter never open two topics; organisations run side by side.
  const groups = new Map<string, Assignable[]>()
  for (const row of rows) {
    const key =
      senderOrganisation({
        fromAddress: row.from_addr,
        toAddresses: row.to_addrs,
        ownAddress: row.address,
      }) ?? `message:${row.message_id}`
    groups.set(key, [...(groups.get(key) ?? []), row])
  }
  await inPool([...groups.values()], concurrency, async (group) => {
    for (const row of group) {
      try {
        await assignOne(sql, classifier, row)
      } catch (error) {
        await sql`
          UPDATE classifications SET topic_status = 'failed', last_error = ${errorCode(error)} WHERE message_id = ${row.message_id}
        `
      }
    }
  })
  return rows.length
}

async function assignOne(sql: Sql, classifier: Classifier, row: Assignable): Promise<void> {
  const organisation = senderOrganisation({
    fromAddress: row.from_addr,
    toAddresses: row.to_addrs,
    ownAddress: row.address,
  })
  const date = row.date ?? new Date()
  const [threadTopic] = row.thread_id
    ? await sql<CandidateRow[]>`
        SELECT t.id, t.title, t.summary, t.last_date FROM topics t
        WHERE t.id = (SELECT topic_id FROM messages WHERE thread_id = ${row.thread_id} AND topic_id IS NOT NULL LIMIT 1)
      `
    : []
  const candidates: CandidateRow[] = threadTopic
    ? [threadTopic]
    : organisation
      ? await sql<CandidateRow[]>`
          SELECT id, title, summary, last_date FROM topics
          WHERE organisation = ${organisation} AND state = 'open'
            AND last_date >= ${date}::timestamptz - make_interval(days => ${CANDIDATE_WINDOW_DAYS})
          ORDER BY last_date DESC
          LIMIT ${MAX_CANDIDATES}
        `
      : []
  const choice = await classifier.assignTopic({
    message: {
      fromAddress: row.from_addr,
      subject: row.subject,
      date: date.toISOString(),
      category: row.category,
      summary: row.summary,
    },
    candidates: candidates.map((candidate) => ({
      title: candidate.title,
      summary: candidate.summary ?? '',
      lastAt: candidate.last_date?.toISOString() ?? date.toISOString(),
    })),
    assigned: threadTopic ? 0 : null,
  })
  const importance = rankMessage({
    category: row.category,
    priority: row.priority,
    actionRequired: row.action_required,
  })
  const target = choice.candidate === null ? undefined : candidates[choice.candidate]
  await sql.begin(async (tx) => {
    let topicId = target?.id
    if (topicId === undefined) {
      const [created] = await tx<{ id: number }[]>`
        INSERT INTO topics (title, summary, importance, first_date, last_date, organisation)
        VALUES (${choice.title}, ${choice.summary}, ${importance}, ${date}, ${date}, ${organisation})
        RETURNING id
      `
      topicId = created?.id
    } else {
      await tx`
        UPDATE topics SET title = ${choice.title}, summary = ${choice.summary},
          importance = GREATEST(importance, ${importance}),
          first_date = LEAST(first_date, ${date}), last_date = GREATEST(last_date, ${date}), updated_at = now()
        WHERE id = ${topicId}
      `
    }
    if (topicId === undefined) throw new Error('topic insert returned no row')
    await tx`UPDATE messages SET topic_id = ${topicId} WHERE id = ${row.message_id}`
    await tx`
      UPDATE classifications SET topic_status = 'done',
        input_tokens = coalesce(input_tokens, 0) + ${choice.usage?.inputTokens ?? 0},
        output_tokens = coalesce(output_tokens, 0) + ${choice.usage?.outputTokens ?? 0}
      WHERE message_id = ${row.message_id}
    `
  })
}

export type ClassifyLoop = { readonly stop: () => Promise<void> }

/** The rules pass looks at this many pending rows per turn: it costs the database, not a provider. */
const RULE_BATCH = 200
/** A batch holds this many rows per call in flight, so a pool never waits on a short batch. */
const BATCH_PER_CALL = 4
const LABEL_BATCH = 10

/**
 * Works the queue, rules first: a batch through the rules, a batch to the model for what they left (when there is a
 * model), a batch to file into topics, a batch of gw/ labels to write back (when labels are on), a pause when there was
 * nothing to do. Each step fails alone: a provider that refuses a label does not stop the classification.
 */
export function startClassifier(deps: {
  readonly sql: Sql
  readonly classifier: Classifier | undefined
  readonly labels?: LabelDeps | undefined
  /** Model calls in flight at once. */
  readonly concurrency?: number | undefined
  readonly idleMs: number
  readonly log: (line: string) => void
}): ClassifyLoop {
  const state = { stopped: false }
  let wake: (() => void) | undefined
  const step = async (name: string, work: () => Promise<number>): Promise<number> => {
    if (state.stopped) return 0
    try {
      return await work()
    } catch (error) {
      deps.log(`[classify] ${name} failed (${errorCode(error)})`)
      return 0
    }
  }
  const run = (async () => {
    while (!state.stopped) {
      const { sql, classifier, labels } = deps
      const concurrency = deps.concurrency ?? DEFAULT_CONCURRENCY
      const batch = concurrency * BATCH_PER_CALL
      // The rules cost the database only: the whole queue goes through them before a model call is waited on.
      let worked = 0
      for (;;) {
        const looked = await step('rules', () => rulePass(sql, RULE_BATCH))
        worked += looked
        if (looked === 0) break
      }
      if (classifier) {
        worked += await step('model', () => classifyBatch(sql, classifier, batch, concurrency))
        worked += await step('topics', () => assignTopics(sql, classifier, batch, concurrency))
      }
      if (labels) worked += await step('labels', () => labelBatch(labels, LABEL_BATCH))
      if (worked > 0 || state.stopped) continue
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, deps.idleMs)
        wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
    }
  })()
  return {
    async stop() {
      state.stopped = true
      wake?.()
      await run
    },
  }
}
