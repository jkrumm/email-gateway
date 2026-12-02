/**
 * The triage routes: how far the rules and the model have got (any key), the digest (any key), and the backfill that
 * queues the unclassified history (a write key: it spends model calls, it changes no mailbox).
 */
import { Elysia, t } from 'elysia'
import type { Sql } from '../db/client.ts'
import { backfill } from '../triage/backfill.ts'
import { digest } from '../triage/digest.ts'
import { triageStatus } from '../triage/report.ts'
import { guardedProblems, Problem } from './problem.ts'
import { mayWrite, writeKeyOnly } from './writes.ts'

export type TriagePorts = {
  readonly sql: Sql
  /** The names of the keys that may write (the owner's session always may). */
  readonly writers: ReadonlySet<string>
  readonly now: () => Date
}

const tier = t.Union([
  t.Literal('needs_me'),
  t.Literal('worth_reading'),
  t.Literal('records'),
  t.Literal('noise'),
])
const tierCounts = t.Object({
  needs_me: t.Number(),
  worth_reading: t.Number(),
  records: t.Number(),
  noise: t.Number(),
})
const nullableString = t.Union([t.String(), t.Null()])

const status = t.Object({
  queue: t.Object({
    unqueued: t.Number(),
    awaitingRules: t.Number(),
    awaitingBody: t.Number(),
    awaitingModel: t.Number(),
    awaitingTopic: t.Number(),
    done: t.Number(),
    failed: t.Number(),
  }),
  tiers: tierCounts,
  decided: t.Object({ byRules: t.Number(), byModel: t.Number() }),
  rules: t.Array(t.Object({ rule: t.String(), messages: t.Number() })),
  labels: t.Object({ written: t.Number(), retrying: t.Number(), failed: t.Number() }),
  usage: t.Object({ inputTokens: t.Number(), outputTokens: t.Number() }),
  estimate: t.Object({
    classifyCalls: t.Number(),
    topicCalls: t.Number(),
    inputTokens: t.Number(),
    outputTokens: t.Number(),
  }),
})

const digestView = t.Object({
  days: t.Number(),
  since: t.String(),
  counts: tierCounts,
  topics: t.Array(
    t.Object({
      id: t.Number(),
      title: t.String(),
      summary: nullableString,
      importance: t.Number(),
      lastDate: nullableString,
      needsMe: t.Number(),
      accounts: t.Array(t.String()),
    }),
  ),
  loose: t.Array(
    t.Object({
      id: t.Number(),
      account: t.String(),
      from: t.String(),
      subject: t.String(),
      date: nullableString,
    }),
  ),
  newSenders: t.Array(
    t.Object({
      address: t.String(),
      name: nullableString,
      messages: t.Number(),
      firstSeen: nullableString,
      accounts: t.Array(t.String()),
      tiers: t.Array(tier),
      listLike: t.Boolean(),
      suggestCleanup: t.Boolean(),
    }),
  ),
})

export function triageRoutes(ports: TriagePorts) {
  const { sql, writers } = ports
  return new Elysia()
    .get('/triage', { response: { 200: status, ...guardedProblems } }, async () =>
      triageStatus(sql),
    )
    .post(
      '/triage/backfill',
      {
        body: t.Object({ dryRun: t.Optional(t.Boolean()) }),
        response: {
          200: t.Object({ queued: t.Number(), dryRun: t.Boolean() }),
          403: Problem,
          ...guardedProblems,
        },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        return backfill(sql, { dryRun: context.body.dryRun ?? false })
      },
    )
    .get(
      '/digest',
      {
        query: t.Object({ days: t.Optional(t.Numeric({ minimum: 1, maximum: 90 })) }),
        response: { 200: digestView, 422: Problem, ...guardedProblems },
      },
      async ({ query }) => digest(sql, { days: query.days ?? 7, now: ports.now() }),
    )
}
