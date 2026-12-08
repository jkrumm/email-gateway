/**
 * What the triage has done and what it still has to do: counts by queue state, tier and rule, the tokens the model
 * used, the label write-back, and an estimate of the model calls still ahead. The estimate is in tokens: the core
 * does not know the model's price, so a cost is these numbers times the rate (see README.md, Triage).
 */
import { liveSql } from '../cleanup/keys.ts'
import type { Sql } from '../db/client.ts'
import type { Tier } from './rules.ts'

/** The system prompt and the JSON wrapper of one classification call, in tokens. */
const CLASSIFY_PROMPT_TOKENS = 700
const CLASSIFY_OUTPUT_TOKENS = 220
/** A topic call carries the message and up to eight candidate topics. */
const TOPIC_INPUT_TOKENS = 900
const TOPIC_OUTPUT_TOKENS = 120
/** The prompt text is capped at 12,000 characters (src/shared/html.ts); mixed German and English runs ~3.5 per token. */
const PROMPT_TEXT_CAP = 12_000
const CHARS_PER_TOKEN = 3.5

export type TriageStatus = {
  queue: {
    /** live messages with no classification row yet: what a backfill would queue */
    unqueued: number
    awaitingRules: number
    /** the rules left them to the model; the body is not stored yet */
    awaitingBody: number
    awaitingModel: number
    awaitingTopic: number
    done: number
    failed: number
  }
  tiers: Record<Tier, number>
  decided: { byRules: number; byModel: number }
  rules: { rule: string; messages: number }[]
  labels: { written: number; retrying: number; failed: number }
  usage: { inputTokens: number; outputTokens: number }
  estimate: {
    classifyCalls: number
    topicCalls: number
    inputTokens: number
    outputTokens: number
  }
}

type Count = { n: number }

export async function triageStatus(sql: Sql): Promise<TriageStatus> {
  const [queue] = await sql<
    {
      awaiting_rules: number
      awaiting_body: number
      awaiting_model: number
      awaiting_topic: number
      done: number
      failed: number
      prompt_chars_known: number
      prompt_chars_body_pending: number
      model_calls_known: number
    }[]
  >`
    SELECT
      count(*) FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NULL) AS awaiting_rules,
      count(*) FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL AND m.body_fetched_at IS NULL) AS awaiting_body,
      count(*) FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL AND m.body_fetched_at IS NOT NULL) AS awaiting_model,
      count(*) FILTER (WHERE c.status = 'done' AND c.topic_status = 'pending') AS awaiting_topic,
      count(*) FILTER (WHERE c.status = 'done') AS done,
      count(*) FILTER (WHERE c.status = 'failed') AS failed,
      coalesce(sum(least(length(coalesce(m.body_text, m.body_html, '')), ${PROMPT_TEXT_CAP}))
        FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL AND m.body_fetched_at IS NOT NULL), 0) AS prompt_chars_known,
      coalesce(sum(least(coalesce(m.size, 0) / 2, ${PROMPT_TEXT_CAP}))
        FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL AND m.body_fetched_at IS NULL), 0) AS prompt_chars_body_pending,
      count(*) FILTER (WHERE c.status = 'pending' AND c.rules_checked_at IS NOT NULL) AS model_calls_known
    FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE m.gone_at IS NULL
  `
  const [unqueued] = await sql<Count[]>`
    SELECT count(*) AS n FROM messages m
    WHERE ${liveSql(sql)} AND NOT EXISTS (SELECT 1 FROM classifications c WHERE c.message_id = m.id)
  `
  const tierRows = await sql<{ tier: Tier; n: number }[]>`
    SELECT c.tier, count(*) AS n FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE c.status = 'done' AND c.tier IS NOT NULL AND m.gone_at IS NULL GROUP BY c.tier
  `
  const ruleRows = await sql<{ rule: string; n: number }[]>`
    SELECT substring(c.model from 6) AS rule, count(*) AS n
    FROM classifications c JOIN messages m ON m.id = c.message_id
    WHERE c.status = 'done' AND c.model LIKE 'rule:%' AND m.gone_at IS NULL GROUP BY 1 ORDER BY n DESC
  `
  const [decided] = await sql<{ rules: number; model: number }[]>`
    SELECT count(*) FILTER (WHERE c.model LIKE 'rule:%') AS rules, count(*) FILTER (WHERE c.model NOT LIKE 'rule:%') AS model
    FROM classifications c JOIN messages m ON m.id = c.message_id WHERE c.status = 'done' AND m.gone_at IS NULL
  `
  const [labels] = await sql<{ written: number; retrying: number; failed: number }[]>`
    SELECT count(*) FILTER (WHERE c.labeled_tier IS NOT NULL) AS written,
      count(*) FILTER (WHERE c.label_attempts BETWEEN 1 AND 4) AS retrying,
      count(*) FILTER (WHERE c.label_attempts >= 5) AS failed -- five tries and still refused; tried daily from here
    FROM classifications c WHERE c.status = 'done'
  `
  const [usage] = await sql<{ input: number; output: number }[]>`
    SELECT coalesce(sum(input_tokens), 0) AS input, coalesce(sum(output_tokens), 0) AS output FROM classifications
  `
  const tiers: Record<Tier, number> = { needs_me: 0, worth_reading: 0, records: 0, noise: 0 }
  for (const row of tierRows) tiers[row.tier] = row.n
  const q = queue
  const classifyCalls = q?.model_calls_known ?? 0
  // Every message the model will classify and every one it already classified (outside noise) is a topic call; the
  // estimate counts the ones still ahead: the classified-but-unfiled, plus the share of the classify calls that is not noise.
  const classified = Object.values(tiers).reduce((sum, n) => sum + n, 0)
  const nonNoiseShare = classified === 0 ? 0.6 : 1 - tiers.noise / classified
  const topicCalls = (q?.awaiting_topic ?? 0) + Math.round(classifyCalls * nonNoiseShare)
  const chars = (q?.prompt_chars_known ?? 0) + (q?.prompt_chars_body_pending ?? 0)
  return {
    queue: {
      unqueued: unqueued?.n ?? 0,
      awaitingRules: q?.awaiting_rules ?? 0,
      awaitingBody: q?.awaiting_body ?? 0,
      awaitingModel: q?.awaiting_model ?? 0,
      awaitingTopic: q?.awaiting_topic ?? 0,
      done: q?.done ?? 0,
      failed: q?.failed ?? 0,
    },
    tiers,
    decided: { byRules: decided?.rules ?? 0, byModel: decided?.model ?? 0 },
    rules: ruleRows.map((row) => ({ rule: row.rule, messages: row.n })),
    labels: labels ?? { written: 0, retrying: 0, failed: 0 },
    usage: { inputTokens: usage?.input ?? 0, outputTokens: usage?.output ?? 0 },
    estimate: {
      classifyCalls,
      topicCalls,
      inputTokens:
        classifyCalls * CLASSIFY_PROMPT_TOKENS +
        Math.round(chars / CHARS_PER_TOKEN) +
        topicCalls * TOPIC_INPUT_TOKENS,
      outputTokens: classifyCalls * CLASSIFY_OUTPUT_TOKENS + topicCalls * TOPIC_OUTPUT_TOKENS,
    },
  }
}
