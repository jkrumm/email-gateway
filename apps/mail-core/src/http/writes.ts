/**
 * The write routes: drafts, labels and flags on a message, and calendar events. A write needs a key named in
 * `MAIL_CORE_WRITE_KEYS` or the owner's session; every other key answers 403. Nothing here sends mail.
 */
import { Elysia, t } from 'elysia'
import type { CalendarPort, EventFields, SendUpdates } from '../calendar/google.ts'
import type { Sql } from '../db/client.ts'
import {
  createDraft,
  discardDraft,
  getDraft,
  listDrafts,
  updateDraft,
  type Actor,
  type DraftDeps,
  type DraftResult,
} from '../write/drafts.ts'
import { createEvent, deleteEvent, updateEvent, type EventResult } from '../write/events.ts'
import { changeFlags, changeLabels, type EditFailure } from '../write/labels.ts'
import { OWNER_CALLER } from './cleanup.ts'
import { guardedProblems, Problem, problem } from './problem.ts'

export type WritePorts = {
  /** The names of the keys that may write (the owner's session always may). */
  readonly writers: ReadonlySet<string>
  readonly drafts: DraftDeps
  readonly sql: Sql
}

export type EventWritePorts = {
  readonly writers: ReadonlySet<string>
  readonly sql: Sql
  readonly calendar: CalendarPort
}

const nullableNumber = t.Union([t.Number(), t.Null()])

const draftView = t.Object({
  id: t.Number(),
  account: t.String(),
  createdBy: t.String(),
  state: t.Union([t.Literal('active'), t.Literal('discarded')]),
  version: t.Number(),
  replyTo: nullableNumber,
  createdAt: t.String(),
  updatedAt: t.String(),
})

const draftBody = t.Object({
  draft: draftView,
  /** True when the new version is saved but the replaced one could not be removed from the provider. */
  previousRemains: t.Boolean(),
})

const failures = {
  403: Problem,
  404: Problem,
  409: Problem,
  422: Problem,
  502: Problem,
  ...guardedProblems,
}

const idParams = t.Object({ id: t.Numeric({ minimum: 1 }) })
const addresses = t.Array(t.String({ minLength: 3, maxLength: 320 }), { maxItems: 50 })

function callerOf(context: object): string {
  return 'caller' in context && typeof context.caller === 'string' ? context.caller : ''
}

const actorOf = (context: object): Actor => {
  const name = callerOf(context)
  return { name, owner: name === OWNER_CALLER }
}

export const mayWrite = (writers: ReadonlySet<string>, context: object): boolean => {
  const name = callerOf(context)
  return name === OWNER_CALLER || writers.has(name)
}

export const writeKeyOnly = () =>
  problem(403, 'forbidden', 'Forbidden', 'This route needs a write key; this key is read-only.')

const refusals = {
  no_account: () => problem(404, 'not_found', 'Not Found', 'No account matches.'),
  no_message: () => problem(404, 'not_found', 'Not Found', 'No message has this id.'),
  not_found: () => problem(404, 'not_found', 'Not Found', 'No such draft or message.'),
  account_mismatch: () =>
    problem(
      422,
      'validation',
      'Unprocessable Content',
      "The account is not the message's account.",
    ),
  invalid: () =>
    problem(
      422,
      'validation',
      'Unprocessable Content',
      'The request names nothing valid to write.',
    ),
  forbidden: () => problem(403, 'forbidden', 'Forbidden', 'This draft was made by another key.'),
  discarded: () => problem(409, 'discarded', 'Conflict', 'This draft was discarded.'),
  draft_gone: () =>
    problem(
      409,
      'draft_gone',
      'Conflict',
      'The draft is no longer on the provider; it was sent or deleted.',
    ),
  no_location: () =>
    problem(
      409,
      'no_location',
      'Conflict',
      'The provider has no place to address this message in (only in Trash, or not synced yet).',
    ),
  not_ours: () =>
    problem(
      409,
      'not_ours',
      'Conflict',
      'The gateway did not create this event; it is never deleted here.',
    ),
} as const

/** The answer to a provider failure: the consent is gone (409), the account has no API leg (409), or the provider refused (502). */
function providerProblem(code: string) {
  if (code === 'reauth_required') {
    return problem(
      409,
      'reauth_required',
      'Conflict',
      'The Google account needs its consent again.',
    )
  }
  if (code === 'gmail_api_not_configured') {
    return problem(
      409,
      'provider_not_configured',
      'Conflict',
      'This account has no Gmail API credential.',
    )
  }
  return problem(502, 'provider_error', 'Bad Gateway', `The provider refused the write (${code}).`)
}

type Failed = Extract<DraftResult | EditFailure | EventResult, { ok: false }>

function failure(result: Failed) {
  if (result.reason === 'provider_error') return providerProblem(result.code)
  return refusals[result.reason]()
}

const draftAnswer = (result: DraftResult) =>
  result.ok ? { draft: result.draft, previousRemains: result.previousRemains } : failure(result)

export function writeRoutes(ports: WritePorts) {
  const { sql, writers } = ports
  return new Elysia()
    .get(
      '/drafts',
      {
        query: t.Object({
          state: t.Optional(t.Union([t.Literal('active'), t.Literal('discarded')])),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 200 })),
        }),
        response: {
          200: t.Object({ drafts: t.Array(draftView) }),
          422: Problem,
          ...guardedProblems,
        },
      },
      async ({ query }) => ({
        drafts: await listDrafts(sql, { state: query.state, limit: query.limit ?? 50 }),
      }),
    )
    .get(
      '/drafts/:id',
      {
        params: idParams,
        response: { 200: draftView, 404: Problem, 422: Problem, ...guardedProblems },
      },
      async ({ params }) =>
        (await getDraft(sql, params.id)) ??
        problem(404, 'not_found', 'Not Found', 'No draft has this id.'),
    )
    .post(
      '/drafts',
      {
        body: t.Object({
          account: t.Optional(t.String({ maxLength: 330 })),
          replyTo: t.Optional(t.Number({ minimum: 1 })),
          to: t.Optional(addresses),
          cc: t.Optional(addresses),
          subject: t.Optional(t.String({ maxLength: 500 })),
          body: t.String({ maxLength: 200_000 }),
        }),
        response: { 200: draftBody, ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        return draftAnswer(await createDraft(ports.drafts, actorOf(context), context.body))
      },
    )
    .put(
      '/drafts/:id',
      {
        params: idParams,
        body: t.Object({
          to: t.Optional(addresses),
          cc: t.Optional(addresses),
          subject: t.Optional(t.String({ maxLength: 500 })),
          body: t.String({ maxLength: 200_000 }),
        }),
        response: { 200: draftBody, ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        return draftAnswer(
          await updateDraft(ports.drafts, actorOf(context), context.params.id, context.body),
        )
      },
    )
    .post(
      '/drafts/:id/discard',
      {
        params: idParams,
        response: { 200: draftBody, ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        return draftAnswer(await discardDraft(ports.drafts, actorOf(context), context.params.id))
      },
    )
    .post(
      '/messages/:id/labels',
      {
        params: idParams,
        body: t.Object({
          add: t.Optional(t.Array(t.String({ maxLength: 40 }), { maxItems: 20 })),
          remove: t.Optional(t.Array(t.String({ maxLength: 40 }), { maxItems: 20 })),
        }),
        response: {
          200: t.Object({
            added: t.Array(t.String()),
            removed: t.Array(t.String()),
            /** removals of labels the message did not carry */
            absent: t.Array(t.String()),
          }),
          ...failures,
        },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        const result = await changeLabels(ports.drafts, callerOf(context), context.params.id, {
          add: context.body.add ?? [],
          remove: context.body.remove ?? [],
        })
        return result.ok
          ? { added: [...result.added], removed: [...result.removed], absent: [...result.absent] }
          : failure(result)
      },
    )
    .post(
      '/messages/:id/flags',
      {
        params: idParams,
        body: t.Object({ seen: t.Optional(t.Boolean()), starred: t.Optional(t.Boolean()) }),
        response: { 200: t.Object({ ok: t.Literal(true) }), ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        const result = await changeFlags(ports.drafts, callerOf(context), context.params.id, {
          seen: context.body.seen,
          starred: context.body.starred,
        })
        return result.ok ? { ok: true as const } : failure(result)
      },
    )
}

const nullableString = t.Union([t.String(), t.Null()])
const calendarEvent = t.Object({
  id: t.String(),
  calendarId: t.String(),
  calendarName: t.String(),
  title: t.String(),
  description: nullableString,
  location: nullableString,
  start: t.String(),
  end: t.String(),
  allDay: t.Boolean(),
  status: t.String(),
  recurring: t.Boolean(),
  htmlLink: nullableString,
})

const sendUpdates = t.Union([t.Literal('none'), t.Literal('all'), t.Literal('externalOnly')])
const eventFields = {
  title: t.Optional(t.String({ minLength: 1, maxLength: 1000 })),
  description: t.Optional(t.String({ maxLength: 8000 })),
  location: t.Optional(t.String({ maxLength: 1000 })),
  start: t.Optional(t.String({ maxLength: 40 })),
  end: t.Optional(t.String({ maxLength: 40 })),
  timeZone: t.Optional(t.String({ maxLength: 64 })),
  attendees: t.Optional(t.Array(t.String({ maxLength: 320 }), { maxItems: 100 })),
  /** Only the owner's own call may set anything but 'none'. */
  sendUpdates: t.Optional(sendUpdates),
}
const eventParams = t.Object({
  calendarId: t.String({ minLength: 1, maxLength: 320 }),
  eventId: t.String({ pattern: '^[A-Za-z0-9_-]{1,1024}$' }),
})

/** What the call may ask Google to send: 'none' for every key, anything for the owner's session. */
function sendFor(context: object, asked: SendUpdates | undefined): SendUpdates | undefined {
  if (asked === undefined || asked === 'none') return 'none'
  return callerOf(context) === OWNER_CALLER ? asked : undefined
}

const noInvitations = () =>
  problem(
    403,
    'forbidden',
    'Forbidden',
    "Only the owner's own call may send invitations or updates; agents write with sendUpdates none.",
  )

function fieldsOf(
  body: Omit<EventFields, 'attendees'> & { attendees?: string[] | undefined },
): EventFields {
  return {
    title: body.title,
    description: body.description,
    location: body.location,
    start: body.start,
    end: body.end,
    timeZone: body.timeZone,
    attendees: body.attendees,
  }
}

const eventAnswer = (result: EventResult) => {
  if (!result.ok) return failure(result)
  return result.event ? { event: result.event } : refusals.not_found()
}

export function eventWriteRoutes(ports: EventWritePorts) {
  const { writers } = ports
  const deps = { sql: ports.sql, calendar: ports.calendar }
  return new Elysia({ prefix: '/api/calendar' })
    .post(
      '/events',
      {
        body: t.Object({
          ...eventFields,
          /** A calendar id; the owner's primary calendar when left out. */
          calendarId: t.Optional(t.String({ minLength: 1, maxLength: 320 })),
        }),
        response: { 200: t.Object({ event: calendarEvent }), ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        const send = sendFor(context, context.body.sendUpdates)
        if (send === undefined) return noInvitations()
        return eventAnswer(
          await createEvent(
            deps,
            callerOf(context),
            context.body.calendarId ?? 'primary',
            fieldsOf(context.body),
            send,
          ),
        )
      },
    )
    .patch(
      '/events/:calendarId/:eventId',
      {
        params: eventParams,
        body: t.Object(eventFields),
        response: { 200: t.Object({ event: calendarEvent }), ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        const send = sendFor(context, context.body.sendUpdates)
        if (send === undefined) return noInvitations()
        return eventAnswer(
          await updateEvent(
            deps,
            callerOf(context),
            context.params.calendarId,
            context.params.eventId,
            fieldsOf(context.body),
            send,
          ),
        )
      },
    )
    .delete(
      '/events/:calendarId/:eventId',
      {
        params: eventParams,
        response: { 200: t.Object({ ok: t.Literal(true) }), ...failures },
      },
      async (context) => {
        if (!mayWrite(writers, context)) return writeKeyOnly()
        const result = await deleteEvent(
          deps,
          callerOf(context),
          context.params.calendarId,
          context.params.eventId,
        )
        return result.ok ? { ok: true as const } : failure(result)
      },
    )
}
