/** The read API: accounts, search, a message with its raw source and attachments, threads and topics. */
import { Elysia, t } from 'elysia'
import type { Sql } from '../db/client.ts'
import type { AttachmentFiles } from '../attachments/files.ts'
import type { ExportOutcome } from '../attachments/export.ts'
import type { LiveMail } from '../read/live.ts'
import {
  attachmentText,
  getMessage,
  getThread,
  getTopic,
  listAccounts,
  listAttachments,
  listTopics,
  locate,
  messageExists,
  searchMessages,
} from '../read/queries.ts'
import { googleProblem, guardedProblems, Problem, problem } from './problem.ts'

export type MailPorts = {
  readonly sql: Sql
  readonly live: LiveMail
  readonly files: AttachmentFiles
  /** hands one attachment to the documents inbox; undefined while DOCUMENTS_DIR is unset */
  readonly exportOne:
    | ((target: { messageId: number; ordinal: number }) => Promise<ExportOutcome>)
    | undefined
}

const nullableString = t.Union([t.String(), t.Null()])
const nullableNumber = t.Union([t.Number(), t.Null()])

const mailbox = t.Object({
  path: t.String(),
  providerCount: nullableNumber,
  stored: t.Number(),
  pendingHeaders: t.Number(),
  lastSyncedAt: nullableString,
})

const account = t.Object({
  id: t.String(),
  provider: t.Union([t.Literal('proton'), t.Literal('gmail')]),
  address: t.String(),
  status: t.Union([
    t.Literal('pending'),
    t.Literal('syncing'),
    t.Literal('ok'),
    t.Literal('error'),
    t.Literal('reauth_required'),
  ]),
  transport: t.Union([t.Literal('gmail_api'), t.Literal('imap')]),
  lastError: nullableString,
  lastSyncAt: nullableString,
  lastSuccessAt: nullableString,
  backfillStartedAt: nullableString,
  headersCompleteAt: nullableString,
  bodiesCompleteAt: nullableString,
  messages: t.Number(),
  storedBytes: t.Number(),
  bodiesPending: t.Number(),
  backlog: t.Number(),
  mailboxes: t.Array(mailbox),
})

const summaryFields = {
  id: t.Number(),
  account: t.String(),
  subject: t.String(),
  from: t.String(),
  fromName: nullableString,
  to: t.Array(t.String()),
  date: nullableString,
  labels: t.Array(t.String()),
  hasAttachments: t.Boolean(),
  threadId: nullableNumber,
  topicId: nullableNumber,
  tier: nullableString,
  category: nullableString,
  snippet: nullableString,
}

const summary = t.Object(summaryFields)

const attachment = t.Object({
  ordinal: t.Number(),
  filename: nullableString,
  contentType: t.String(),
  size: nullableNumber,
  inline: t.Boolean(),
  sha256: nullableString,
  textStatus: t.Union([
    t.Literal('pending'),
    t.Literal('done'),
    t.Literal('scan'),
    t.Literal('skipped'),
    t.Literal('failed'),
  ]),
  exportStatus: t.Union([
    t.Literal('exported'),
    t.Literal('duplicate'),
    t.Literal('failed'),
    t.Literal('skipped_boilerplate'),
    t.Null(),
  ]),
})

const topicDocument = t.Object({
  messageId: t.Number(),
  ordinal: t.Number(),
  filename: nullableString,
  sha256: t.String(),
  name: nullableString,
  status: t.Union([t.Literal('exported'), t.Literal('duplicate')]),
  date: nullableString,
})

const classification = t.Object({
  category: nullableString,
  priority: nullableString,
  actionRequired: t.Union([t.Boolean(), t.Null()]),
  summary: nullableString,
  suggestedAction: nullableString,
  language: nullableString,
  tier: nullableString,
  model: nullableString,
  classifiedAt: nullableString,
})

const message = t.Object({
  ...summaryFields,
  cc: t.Array(t.String()),
  messageId: nullableString,
  inReplyTo: nullableString,
  references: t.Array(t.String()),
  flags: t.Array(t.String()),
  size: nullableNumber,
  listId: nullableString,
  listUnsubscribe: nullableString,
  // Mail is the most hostile text an agent reads: the flag says so where the body is.
  body: t.Object({
    untrusted: t.Literal(true),
    fetched: t.Boolean(),
    text: nullableString,
    html: nullableString,
  }),
  attachments: t.Array(attachment),
  classification: t.Union([classification, t.Null()]),
})

const topicFields = {
  id: t.Number(),
  title: t.String(),
  summary: nullableString,
  state: t.Union([t.Literal('open'), t.Literal('closed')]),
  importance: t.Number(),
  firstDate: nullableString,
  lastDate: nullableString,
  messages: t.Number(),
  accounts: t.Array(t.String()),
}

const tier = t.Union([
  t.Literal('needs_me'),
  t.Literal('worth_reading'),
  t.Literal('records'),
  t.Literal('noise'),
])

const searchQuery = t.Object({
  q: t.Optional(t.String({ maxLength: 500 })),
  from: t.Optional(t.String({ maxLength: 320 })),
  to: t.Optional(t.String({ maxLength: 320 })),
  after: t.Optional(t.String({ maxLength: 40 })),
  before: t.Optional(t.String({ maxLength: 40 })),
  account: t.Optional(t.String({ maxLength: 330 })),
  folder: t.Optional(t.String({ maxLength: 500 })),
  label: t.Optional(t.String({ maxLength: 500 })),
  hasAttachment: t.Optional(t.BooleanString()),
  tier: t.Optional(tier),
  topic: t.Optional(t.Numeric({ minimum: 1 })),
  thread: t.Optional(t.Numeric({ minimum: 1 })),
  limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
  offset: t.Optional(t.Numeric({ minimum: 0, maximum: 100_000 })),
})

const idParams = t.Object({ id: t.Numeric({ minimum: 1 }) })
const ordinalParams = t.Object({
  id: t.Numeric({ minimum: 1 }),
  ordinal: t.Numeric({ minimum: 1 }),
})

/** A binary answer; the contract maps the title to its content type. */
const binary = (title: string) => t.Unsafe<Response>(t.String({ format: 'binary', title }))

const notFound = (what: string) => problem(404, 'not_found', 'Not Found', `No ${what} has this id.`)

/** A date the caller wrote as a day (2026-01-31) is the start of that day in UTC. */
const asDate = (value: string | undefined) =>
  value && /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value

/** A filename safe to put in a header: the base name, printable ASCII, quotes removed. */
function headerFilename(name: string | null, fallback: string): string {
  const base = (name ?? '').split(/[\\/]/).pop() ?? ''
  const clean = base
    .replace(/[^\x20-\x7e]/g, '_')
    .replaceAll('"', '')
    .trim()
  return clean || fallback
}

export function mailRoutes(ports: MailPorts) {
  const { sql, live, files } = ports
  return new Elysia()
    .get(
      '/accounts',
      { response: { 200: t.Object({ accounts: t.Array(account) }), ...guardedProblems } },
      async () => ({
        accounts: await listAccounts(sql),
      }),
    )
    .get(
      '/search',
      {
        query: searchQuery,
        response: {
          200: t.Object({ total: t.Number(), messages: t.Array(summary) }),
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ query }) => {
        const after = asDate(query.after)
        const before = asDate(query.before)
        for (const value of [after, before]) {
          if (value !== undefined && Number.isNaN(Date.parse(value))) {
            return problem(
              422,
              'validation',
              'Unprocessable Content',
              'after and before take an ISO date.',
            )
          }
        }
        return searchMessages(sql, {
          q: query.q?.trim() || undefined,
          from: query.from,
          to: query.to,
          after,
          before,
          account: query.account,
          folder: query.folder,
          label: query.label,
          hasAttachment: query.hasAttachment,
          tier: query.tier,
          topic: query.topic,
          thread: query.thread,
          limit: query.limit ?? 50,
          offset: query.offset ?? 0,
        })
      },
    )
    .get(
      '/messages/:id',
      {
        params: idParams,
        query: t.Object({ html: t.Optional(t.BooleanString()) }),
        response: { 200: message, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ params, query }) => {
        const found = await getMessage(sql, params.id, { html: query.html === true })
        return found ?? notFound('message')
      },
    )
    .get(
      '/messages/:id/raw',
      {
        params: idParams,
        response: {
          200: binary('MessageSource'),
          404: Problem,
          409: Problem,
          422: Problem,
          502: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        const location = await locate(sql, params.id)
        if (!location) return notFound('message')
        const fetched = await live.source(location).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        if ('error' in fetched) return googleProblem(fetched.error)
        const source = fetched.value
        if (!source)
          return problem(
            502,
            'provider_missing',
            'Bad Gateway',
            'The provider no longer has this message.',
          )
        return new Response(source, { headers: { 'content-type': 'message/rfc822' } })
      },
    )
    .get(
      '/messages/:id/attachments',
      {
        params: idParams,
        response: {
          200: t.Object({ attachments: t.Array(attachment) }),
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        if (!(await messageExists(sql, params.id))) return notFound('message')
        return { attachments: await listAttachments(sql, params.id) }
      },
    )
    .get(
      '/messages/:id/attachments/:ordinal',
      {
        params: ordinalParams,
        response: {
          200: binary('AttachmentContent'),
          404: Problem,
          409: Problem,
          422: Problem,
          502: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        const fetched = await files.fetch(params.id, params.ordinal).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        )
        if ('error' in fetched) return googleProblem(fetched.error)
        const outcome = fetched.value
        if (outcome.kind === 'not_found') return notFound('attachment')
        if (outcome.kind === 'provider_missing')
          return problem(
            502,
            'provider_missing',
            'Bad Gateway',
            'The provider no longer has this attachment.',
          )
        const { file } = outcome
        const filename = headerFilename(file.filename, `attachment-${params.ordinal}`)
        return new Response(file.bytes, {
          headers: {
            'content-type': file.contentType,
            'content-disposition': `attachment; filename="${filename}"`,
            'x-content-sha256': file.sha256,
            'x-content-type-options': 'nosniff',
          },
        })
      },
    )
    .get(
      '/messages/:id/attachments/:ordinal/text',
      {
        params: ordinalParams,
        response: {
          200: t.Object({
            untrusted: t.Literal(true),
            status: t.String(),
            pages: nullableNumber,
            text: nullableString,
          }),
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        const found = await attachmentText(sql, params.id, params.ordinal)
        if (!found) return notFound('attachment')
        // Attachment text is as hostile as the mail it came with.
        return { untrusted: true as const, ...found }
      },
    )
    .post(
      '/messages/:id/attachments/:ordinal/export',
      {
        params: ordinalParams,
        response: {
          200: t.Object({
            status: t.Union([t.Literal('exported'), t.Literal('duplicate')]),
            sha256: t.String(),
            name: nullableString,
          }),
          404: Problem,
          413: Problem,
          422: Problem,
          502: Problem,
          503: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        if (!ports.exportOne) {
          return problem(
            503,
            'export_off',
            'Service Unavailable',
            'The documents inbox is not configured (DOCUMENTS_DIR).',
          )
        }
        const outcome = await ports
          .exportOne({ messageId: params.id, ordinal: params.ordinal })
          .catch(() => null)
        if (outcome === null)
          return problem(
            502,
            'share_failed',
            'Bad Gateway',
            'The documents inbox could not be written.',
          )
        if (outcome.status === 'not_found') return notFound('attachment')
        if (outcome.status === 'too_large')
          return problem(
            413,
            'too_large',
            'Content Too Large',
            'The attachment is over the size limit.',
          )
        if (outcome.status === 'provider_missing')
          return problem(
            502,
            'provider_missing',
            'Bad Gateway',
            'The provider no longer has this attachment.',
          )
        if (outcome.status === 'fetch_failed')
          return problem(502, 'provider_failed', 'Bad Gateway', 'The provider could not be read.')
        return { status: outcome.status, sha256: outcome.sha256, name: outcome.name }
      },
    )
    .get(
      '/threads/:id',
      {
        params: idParams,
        response: {
          200: t.Object({ id: t.Number(), account: t.String(), messages: t.Array(summary) }),
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => (await getThread(sql, params.id)) ?? notFound('thread'),
    )
    .get(
      '/topics',
      {
        query: t.Object({
          state: t.Optional(t.Union([t.Literal('open'), t.Literal('closed')])),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 500 })),
        }),
        response: {
          200: t.Object({ topics: t.Array(t.Object(topicFields)) }),
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ query }) => ({
        topics: await listTopics(sql, { state: query.state, limit: query.limit ?? 100 }),
      }),
    )
    .get(
      '/topics/:id',
      {
        params: idParams,
        response: {
          200: t.Object({
            ...topicFields,
            messages: t.Number(),
            items: t.Array(summary),
            documents: t.Array(topicDocument),
          }),
          404: Problem,
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ params }) => {
        const topic = await getTopic(sql, params.id)
        if (!topic) return notFound('topic')
        const { messages_list: items, ...rest } = topic
        return { ...rest, items }
      },
    )
}
