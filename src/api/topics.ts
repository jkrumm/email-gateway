import { Elysia, t } from 'elysia'
import type { TopicsRepo } from '../db/topics'
import { CATEGORIES } from '../enrich/categories'
import { MAX_IMPORTANCE } from '../enrich/importance'
import { splitCsv as splitList } from '../utils/csv'
import { isInvalidCursorError } from '../services/agent-api'

const nullableString = t.Union([t.String(), t.Null()])

const topicSchema = t.Object({
  id: t.String(),
  title: t.String(),
  summary: t.String(),
  organisation: nullableString,
  category: nullableString,
  importance: t.Number({ description: '0 (hidden by default) to 4' }),
  needsMe: t.Boolean(),
  state: t.Union([t.Literal('open'), t.Literal('closed')]),
  firstAt: t.String(),
  lastAt: t.String(),
  messageCount: t.Number(),
  accounts: t.Array(t.String()),
})

const topicMessageSchema = t.Object({
  key: t.String(),
  account: t.String(),
  direction: t.Union([t.Literal('inbound'), t.Literal('outbound')]),
  fromAddress: nullableString,
  toAddresses: t.Array(t.String()),
  subject: nullableString,
  date: t.String(),
  threadKey: nullableString,
  category: nullableString,
  priority: nullableString,
  actionRequired: t.Union([t.Boolean(), t.Null()]),
  summary: nullableString,
  importance: t.Number(),
})

const errorSchema = t.Object({ error: t.String() })

const listQuery = t.Object({
  min_importance: t.Optional(
    t.Numeric({
      minimum: 0,
      maximum: MAX_IMPORTANCE,
      description: 'Importance at least; default 1 hides noise, 0 shows everything',
    }),
  ),
  category: t.Optional(t.Union(CATEGORIES.map((category) => t.Literal(category)))),
  needs_me: t.Optional(t.Union([t.Literal('0'), t.Literal('1')])),
  account: t.Optional(t.String({ description: 'Comma-separated account ids' })),
  state: t.Optional(t.Union([t.Literal('open'), t.Literal('closed')])),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 100 })),
  cursor: t.Optional(t.String()),
})

const idParams = t.Object({ id: t.String() })

const detail = (summary: string) => ({ summary, tags: ['topics'] })

// The topic routes of /api (auth is the parent's, src/api/plugin.ts).
export function createTopicRoutes({
  topics,
  // Queues the rebuild of a corrected topic's cached summary.
  refreshSummary,
}: {
  topics: TopicsRepo
  refreshSummary: (id: string) => void
}) {
  return new Elysia({ prefix: '/topics' })
    .get(
      '/',
      ({ query, status }) => {
        try {
          return topics.listTopics({
            minImportance: query.min_importance,
            category: query.category,
            needsMe: query.needs_me === undefined ? undefined : query.needs_me === '1',
            accountIds: splitList(query.account),
            state: query.state,
            limit: query.limit,
            cursor: query.cursor,
          })
        } catch (error) {
          if (!isInvalidCursorError(error)) throw error
          return status(400, { error: 'invalid_cursor' })
        }
      },
      {
        query: listQuery,
        response: {
          200: t.Object({ rows: t.Array(topicSchema), nextCursor: nullableString }),
          400: errorSchema,
        },
        detail: detail('Topics, open before closed, then by importance and recency'),
      },
    )
    .get(
      '/:id',
      ({ params, status }) => {
        const topic = topics.getTopic(params.id)
        if (!topic) return status(404, { error: 'not_found' })
        return { topic, messages: topics.listTopicMessages(params.id) }
      },
      {
        params: idParams,
        response: {
          200: t.Object({ topic: topicSchema, messages: t.Array(topicMessageSchema) }),
          404: errorSchema,
        },
        detail: detail('One topic with its messages, oldest first'),
      },
    )
    .post(
      '/:id/merge',
      ({ params, body, status }) => {
        const outcome = topics.merge(params.id, body.topicIds)
        if (!outcome.ok) return status(404, { error: outcome.error })
        refreshSummary(params.id)
        return { topic: outcome.topic }
      },
      {
        params: idParams,
        body: t.Object({ topicIds: t.Array(t.String(), { minItems: 1, maxItems: 100 }) }),
        response: { 200: t.Object({ topic: topicSchema }), 404: errorSchema },
        detail: detail('Correction: move every message of other topics into this one'),
      },
    )
    .post(
      '/:id/split',
      ({ params, body, status }) => {
        const outcome = topics.split(params.id, body.messageKeys, body.title)
        if (!outcome.ok) {
          return status(outcome.error === 'not_found' ? 404 : 400, { error: outcome.error })
        }
        refreshSummary(outcome.source.id)
        refreshSummary(outcome.topic.id)
        return { topic: outcome.topic, source: outcome.source }
      },
      {
        params: idParams,
        body: t.Object({
          messageKeys: t.Array(t.String(), { minItems: 1, maxItems: 500 }),
          title: t.Optional(t.String({ minLength: 1, maxLength: 100 })),
        }),
        response: {
          200: t.Object({ topic: topicSchema, source: topicSchema }),
          400: errorSchema,
          404: errorSchema,
        },
        detail: detail('Correction: move the named messages into a topic of their own'),
      },
    )
}
