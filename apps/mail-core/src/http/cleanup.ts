/**
 * The cleanup API. Reads and proposals are open to every token; execution, dismissal and the rules are the owner's: the
 * caller must be the token named `session`, which only the owner's signed-in app holds (it checks the session cookie
 * before it forwards). An agent's key gets a 403 there.
 */
import { Elysia, status, t } from 'elysia'
import {
  claimBatch,
  dismissBatch,
  getBatch,
  listBatches,
  proposeBatch,
} from '../cleanup/batches.ts'
import { runBatch, type Background, type ExecuteDeps } from '../cleanup/execute.ts'
import type { Kind } from '../cleanup/keys.ts'
import { buildReport } from '../cleanup/report.ts'
import {
  deleteRule,
  listRules,
  normalizeKey,
  patchRule,
  resolveAccount,
  upsertRule,
} from '../cleanup/rules.ts'
import type { Sql } from '../db/client.ts'
import { guardedProblems, Problem, problem } from './problem.ts'

export const OWNER_CALLER = 'session'

export type CleanupPorts = {
  readonly sql: Sql
  readonly execute: ExecuteDeps
  readonly background: Background
}

const kind = t.Union([t.Literal('sender'), t.Literal('list')])
const batchAction = t.Union([
  t.Literal('trash'),
  t.Literal('unsubscribe'),
  t.Literal('trash_unsubscribe'),
])
const ruleAction = t.Union([
  t.Literal('trash'),
  t.Literal('unsubscribe'),
  t.Literal('trash_unsubscribe'),
  t.Literal('keep'),
])
const nullableString = t.Union([t.String(), t.Null()])
const offer = t.Union([
  t.Literal('one_click'),
  t.Literal('link'),
  t.Literal('mailto'),
  t.Literal('none'),
])

const rule = t.Object({
  id: t.Number(),
  account: t.String(),
  kind,
  key: t.String(),
  action: ruleAction,
  archive: t.Boolean(),
  createdBy: t.String(),
  createdAt: t.String(),
})

const reportRow = t.Object({
  account: t.String(),
  kind,
  key: t.String(),
  messages: t.Number(),
  bytes: t.Number(),
  firstDate: nullableString,
  lastDate: nullableString,
  unread: t.Number(),
  unreadShare: t.Number(),
  lastReplyAt: nullableString,
  unsubscribe: offer,
  sampleSubjects: t.Array(t.String()),
  rule: t.Union([t.Object({ id: t.Number(), action: ruleAction, archive: t.Boolean() }), t.Null()]),
})

const batch = t.Object({
  id: t.Number(),
  account: t.String(),
  kind,
  key: t.String(),
  action: batchAction,
  status: t.Union([
    t.Literal('proposed'),
    t.Literal('running'),
    t.Literal('executed'),
    t.Literal('failed'),
    t.Literal('dismissed'),
  ]),
  count: t.Number(),
  sample: t.Array(t.Object({ id: t.Number(), subject: t.String(), date: nullableString })),
  unsubscribe: offer,
  proposedBy: t.String(),
  executedBy: nullableString,
  trashed: t.Number(),
  failed: t.Number(),
  unsubscribeStatus: nullableString,
  error: nullableString,
  createdAt: t.String(),
  executedAt: nullableString,
})

const idParams = t.Object({ id: t.Numeric({ minimum: 1 }) })

/** The name of the token that made the request; the bearer guard sets it on the context. */
function callerOf(context: object): string | undefined {
  return 'caller' in context && typeof context.caller === 'string' ? context.caller : undefined
}

const ownerOnly = () =>
  problem(
    403,
    'forbidden',
    'Forbidden',
    'This route is the owner session only; an API key cannot use it.',
  )

const DAY_MS = 86_400_000

const proposeReasons = {
  no_account: () => problem(404, 'not_found', 'Not Found', 'No account matches.'),
  bad_key: () =>
    problem(422, 'validation', 'Unprocessable Content', 'The key names no sender or list.'),
  own_address: () =>
    problem(
      422,
      'own_address',
      'Unprocessable Content',
      'A mailbox of the owner is never a cleanup target.',
    ),
  kept: () => problem(409, 'kept', 'Conflict', 'The owner chose to keep this sender.'),
  empty: () =>
    problem(
      422,
      'empty',
      'Unprocessable Content',
      'No message of this sender or list is in a folder.',
    ),
  too_large: () =>
    problem(
      422,
      'too_large',
      'Unprocessable Content',
      'More messages than one batch holds; narrow the key.',
    ),
  no_one_click: () =>
    problem(
      422,
      'no_one_click',
      'Unprocessable Content',
      'This sender offers no https one-click unsubscribe; a mailto-only sender is left to the owner.',
    ),
} as const

export function cleanupRoutes(ports: CleanupPorts) {
  const { sql } = ports
  return new Elysia()
    .get(
      '/cleanup/report',
      {
        query: t.Object({
          account: t.Optional(t.String({ maxLength: 330 })),
          kind: t.Optional(kind),
          order: t.Optional(t.Union([t.Literal('count'), t.Literal('size'), t.Literal('last')])),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 500 })),
        }),
        response: { 200: t.Object({ rows: t.Array(reportRow) }), 422: Problem, ...guardedProblems },
      },
      async ({ query }) => ({
        rows: await buildReport(sql, {
          account: query.account,
          kind: query.kind ?? 'sender',
          order: query.order ?? 'count',
          limit: query.limit ?? 50,
        }),
      }),
    )
    .get(
      '/cleanup/new-senders',
      {
        query: t.Object({
          account: t.Optional(t.String({ maxLength: 330 })),
          days: t.Optional(t.Numeric({ minimum: 1, maximum: 90 })),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 500 })),
        }),
        response: {
          200: t.Object({ since: t.String(), rows: t.Array(reportRow) }),
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ query }) => {
        const since = new Date(Date.now() - (query.days ?? 7) * DAY_MS)
        return {
          since: since.toISOString(),
          rows: await buildReport(sql, {
            account: query.account,
            kind: 'sender',
            order: 'last',
            limit: query.limit ?? 100,
            newSince: since,
          }),
        }
      },
    )
    .get(
      '/cleanup/rules',
      {
        query: t.Object({ account: t.Optional(t.String({ maxLength: 330 })) }),
        response: { 200: t.Object({ rules: t.Array(rule) }), 422: Problem, ...guardedProblems },
      },
      async ({ query }) => ({ rules: await listRules(sql, query.account) }),
    )
    .post(
      '/cleanup/rules',
      {
        body: t.Object({
          account: t.String({ maxLength: 330 }),
          kind,
          key: t.String({ minLength: 1, maxLength: 500 }),
          action: ruleAction,
          archive: t.Optional(t.Boolean()),
        }),
        response: { 200: rule, 403: Problem, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async (context) => {
        if (callerOf(context) !== OWNER_CALLER) return ownerOnly()
        const { body } = context
        const account = await resolveAccount(sql, body.account)
        if (!account) return proposeReasons.no_account()
        const key = normalizeKey(body.kind, body.key)
        if (key === undefined) return proposeReasons.bad_key()
        const id = await upsertRule(sql, {
          accountId: account.id,
          kind: body.kind,
          key,
          action: body.action,
          archive: body.archive,
          actor: 'owner',
        })
        const created = (await listRules(sql, account.id)).find((entry) => entry.id === id)
        if (!created) throw new Error('rule vanished after upsert')
        return created
      },
    )
    .patch(
      '/cleanup/rules/:id',
      {
        params: idParams,
        body: t.Object({ archive: t.Optional(t.Boolean()), action: t.Optional(ruleAction) }),
        response: { 200: rule, 403: Problem, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async (context) => {
        if (callerOf(context) !== OWNER_CALLER) return ownerOnly()
        const updated = await patchRule(sql, context.params.id, context.body)
        return updated ?? problem(404, 'not_found', 'Not Found', 'No rule has this id.')
      },
    )
    .delete(
      '/cleanup/rules/:id',
      {
        params: idParams,
        response: {
          200: t.Object({ ok: t.Literal(true) }),
          403: Problem,
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async (context) => {
        if (callerOf(context) !== OWNER_CALLER) return ownerOnly()
        return (await deleteRule(sql, context.params.id))
          ? { ok: true as const }
          : problem(404, 'not_found', 'Not Found', 'No rule has this id.')
      },
    )
    .post(
      '/cleanup/proposals',
      {
        body: t.Object({
          account: t.String({ maxLength: 330 }),
          kind,
          key: t.String({ minLength: 1, maxLength: 500 }),
          action: batchAction,
        }),
        response: {
          200: batch,
          404: Problem,
          409: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async (context) => {
        const result = await proposeBatch(sql, {
          ...context.body,
          actor: callerOf(context) === OWNER_CALLER ? 'owner' : (callerOf(context) ?? 'unknown'),
        })
        return result.ok ? result.batch : proposeReasons[result.reason]()
      },
    )
    .get(
      '/cleanup/batches',
      {
        query: t.Object({
          status: t.Optional(
            t.Union([
              t.Literal('proposed'),
              t.Literal('running'),
              t.Literal('executed'),
              t.Literal('failed'),
              t.Literal('dismissed'),
            ]),
          ),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
        }),
        response: { 200: t.Object({ batches: t.Array(batch) }), 422: Problem, ...guardedProblems },
      },
      async ({ query }) => ({
        batches: await listBatches(sql, {
          status: query.status,
          limit: query.limit ?? 50,
        }),
      }),
    )
    .get(
      '/cleanup/batches/:id',
      {
        params: idParams,
        response: { 200: batch, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ params }) =>
        (await getBatch(sql, params.id)) ??
        problem(404, 'not_found', 'Not Found', 'No batch has this id.'),
    )
    .post(
      '/cleanup/batches/:id/execute',
      {
        params: idParams,
        response: {
          202: batch,
          403: Problem,
          404: Problem,
          409: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async (context) => {
        if (callerOf(context) !== OWNER_CALLER) return ownerOnly()
        const { id } = context.params
        const claimed = await claimBatch(sql, id, 'owner')
        if (claimed === 'not_found')
          return problem(404, 'not_found', 'Not Found', 'No batch has this id.')
        if (claimed === 'not_proposed') {
          return problem(
            409,
            'not_proposed',
            'Conflict',
            'This batch was already executed or dismissed.',
          )
        }
        ports.background.track(
          runBatch(ports.execute, id).catch((error: unknown) => {
            ports.execute.log(
              `[cleanup] batch ${id} crashed (${error instanceof Error ? error.name : 'unknown'})`,
            )
            return sql`UPDATE cleanup_batches SET status = 'failed', error = 'crashed', executed_at = now() WHERE id = ${id}`.then(
              () => undefined,
            )
          }),
        )
        const view = await getBatch(sql, id)
        if (!view) throw new Error('batch vanished after claim')
        return status(202, view)
      },
    )
    .post(
      '/cleanup/batches/:id/dismiss',
      {
        params: idParams,
        response: {
          200: batch,
          403: Problem,
          404: Problem,
          409: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async (context) => {
        if (callerOf(context) !== OWNER_CALLER) return ownerOnly()
        const { id } = context.params
        const result = await dismissBatch(sql, id)
        if (result === 'not_found')
          return problem(404, 'not_found', 'Not Found', 'No batch has this id.')
        if (result === 'not_proposed') {
          return problem(
            409,
            'not_proposed',
            'Conflict',
            'This batch was already executed or dismissed.',
          )
        }
        const view = await getBatch(sql, id)
        if (!view) throw new Error('batch vanished after dismiss')
        return view
      },
    )
}
export type { Kind }
