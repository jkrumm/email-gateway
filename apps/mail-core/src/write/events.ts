/**
 * Calendar events: created and changed on any of the owner's calendars, deleted only when this core created them
 * (`calendar_events`). Every write is audited. Google mails attendees only when the call says so: the agents' routes
 * pass 'none' (the owner's own session may pass another value).
 */
import type { CalendarEvent, CalendarPort, EventFields, SendUpdates } from '../calendar/google.ts'
import type { Sql } from '../db/client.ts'
import { errorCode } from '../sync/scheduler.ts'
import { recordWrite } from './audit.ts'
import { isAddress, isHeaderSafe } from './mime.ts'

export type EventDeps = { readonly sql: Sql; readonly calendar: CalendarPort }

export type EventResult =
  | { readonly ok: true; readonly event: CalendarEvent | null }
  | { readonly ok: false; readonly reason: 'invalid' | 'not_found' | 'not_ours' }
  | { readonly ok: false; readonly reason: 'provider_error'; readonly code: string }

const DAY = /^\d{4}-\d{2}-\d{2}$/
const MAX_TEXT = 8000

/** A date or an RFC 3339 date-time; the instant it names, or undefined. */
function instantOf(value: string): number | undefined {
  if (!DAY.test(value) && !/^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?$/.test(value))
    return undefined
  const parsed = Date.parse(DAY.test(value) ? `${value}T00:00:00Z` : value)
  return Number.isNaN(parsed) ? undefined : parsed
}

function valid(fields: EventFields): boolean {
  const { title, description, location, start, end, attendees } = fields
  const texts = [title, description, location].filter((value) => value !== undefined)
  if (!texts.every((value) => value.length <= MAX_TEXT && !value.includes('\u0000'))) return false
  if (title !== undefined && !isHeaderSafe(title)) return false
  if (attendees !== undefined && (attendees.length > 100 || !attendees.every(isAddress)))
    return false
  const from = start === undefined ? undefined : instantOf(start)
  const to = end === undefined ? undefined : instantOf(end)
  if ((start !== undefined && from === undefined) || (end !== undefined && to === undefined))
    return false
  if (start !== undefined && end !== undefined && DAY.test(start) !== DAY.test(end)) return false
  // An all-day event ends the day after it starts (Google's end date is exclusive), so the end is after the start.
  return from === undefined || to === undefined || to > from
}

async function audited<T>(
  deps: EventDeps,
  actor: string,
  action: 'event.create' | 'event.update' | 'event.delete',
  detail: Record<string, string>,
  work: () => Promise<T>,
): Promise<{ value: T } | { code: string }> {
  try {
    const value = await work()
    return { value }
  } catch (error) {
    const code = errorCode(error)
    await recordWrite(deps.sql, { actor, action, result: code, detail })
    return { code }
  }
}

/**
 * The id the owner's primary calendar goes by in Google's own answers (the account address), for the alias 'primary':
 * ownership is recorded and looked up under that one spelling, never under the alias. A calendar list that cannot be
 * read is the provider's failure and ends the call before anything is written.
 */
async function resolve(
  deps: EventDeps,
  actor: string,
  action: 'event.create' | 'event.update' | 'event.delete',
  requested: string,
): Promise<{ readonly id: string } | { readonly code: string }> {
  if (requested !== 'primary') return { id: requested }
  const found = await audited(deps, actor, action, { calendar: requested }, async () => {
    const primary = (await deps.calendar.calendars()).find((entry) => entry.primary)
    if (!primary)
      throw Object.assign(new Error('no_primary_calendar'), { code: 'no_primary_calendar' })
    return primary.id
  })
  return 'code' in found ? found : { id: found.value }
}

export async function createEvent(
  deps: EventDeps,
  actor: string,
  requested: string,
  fields: EventFields,
  sendUpdates: SendUpdates,
): Promise<EventResult> {
  if (
    fields.title === undefined ||
    fields.start === undefined ||
    fields.end === undefined ||
    !valid(fields)
  ) {
    return { ok: false, reason: 'invalid' }
  }
  const target = await resolve(deps, actor, 'event.create', requested)
  if ('code' in target) return { ok: false, reason: 'provider_error', code: target.code }
  const calendarId = target.id
  const made = await audited(deps, actor, 'event.create', { calendar: calendarId }, () =>
    deps.calendar.create(calendarId, fields, sendUpdates),
  )
  if ('code' in made) return { ok: false, reason: 'provider_error', code: made.code }
  const event = made.value
  await deps.sql.begin(async (tx) => {
    await tx`
      INSERT INTO calendar_events (calendar_id, event_id, created_by) VALUES (${calendarId}, ${event.id}, ${actor})
      ON CONFLICT (calendar_id, event_id) DO NOTHING
    `
    await recordWrite(tx, {
      actor,
      action: 'event.create',
      result: 'ok',
      detail: { calendar: calendarId, event: event.id, sendUpdates },
    })
  })
  return { ok: true, event }
}

export async function updateEvent(
  deps: EventDeps,
  actor: string,
  requested: string,
  eventId: string,
  fields: EventFields,
  sendUpdates: SendUpdates,
): Promise<EventResult> {
  const changes = Object.values(fields).filter((value) => value !== undefined)
  if (changes.length === 0 || !valid(fields)) return { ok: false, reason: 'invalid' }
  const target = await resolve(deps, actor, 'event.update', requested)
  if ('code' in target) return { ok: false, reason: 'provider_error', code: target.code }
  const calendarId = target.id
  const detail = { calendar: calendarId, event: eventId, sendUpdates }
  const changed = await audited(deps, actor, 'event.update', detail, () =>
    deps.calendar.update(calendarId, eventId, fields, sendUpdates),
  )
  if ('code' in changed) return { ok: false, reason: 'provider_error', code: changed.code }
  await recordWrite(deps.sql, {
    actor,
    action: 'event.update',
    result: changed.value === null ? 'not_found' : 'ok',
    detail,
  })
  return changed.value === null
    ? { ok: false, reason: 'not_found' }
    : { ok: true, event: changed.value }
}

/** Deletes an event this core created; any other is refused before a request leaves. */
export async function deleteEvent(
  deps: EventDeps,
  actor: string,
  requested: string,
  eventId: string,
): Promise<EventResult> {
  const target = await resolve(deps, actor, 'event.delete', requested)
  if ('code' in target) return { ok: false, reason: 'provider_error', code: target.code }
  const calendarId = target.id
  const detail = { calendar: calendarId, event: eventId }
  const [ours] = await deps.sql`
    SELECT 1 FROM calendar_events WHERE calendar_id = ${calendarId} AND event_id = ${eventId} AND deleted_at IS NULL
  `
  if (!ours) {
    await recordWrite(deps.sql, { actor, action: 'event.delete', result: 'not_ours', detail })
    return { ok: false, reason: 'not_ours' }
  }
  const removed = await audited(deps, actor, 'event.delete', detail, () =>
    deps.calendar.remove(calendarId, eventId),
  )
  if ('code' in removed) return { ok: false, reason: 'provider_error', code: removed.code }
  await deps.sql.begin(async (tx) => {
    await tx`
      UPDATE calendar_events SET deleted_at = now() WHERE calendar_id = ${calendarId} AND event_id = ${eventId}
    `
    await recordWrite(tx, {
      actor,
      action: 'event.delete',
      result: removed.value ? 'ok' : 'already_gone',
      detail,
    })
  })
  return { ok: true, event: null }
}
