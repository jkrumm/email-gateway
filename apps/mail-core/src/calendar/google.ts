/**
 * Google Calendar reads for the one Google account: the calendar list and events in a time range. Live, nothing is
 * stored. Only these two GET endpoints are reachable; writes arrive with row mail-writes.
 */
import type { FetchLike } from '../google/auth.ts'
import { GoogleError, googleFailure } from '../google/errors.ts'
import { asJson, list, text, type Json } from '../google/json.ts'

const unanswered = (): never => {
  throw new GoogleError(0)
}

const BASE = 'https://www.googleapis.com/calendar/v3'

/** The only paths a request may name: the calendar list and one calendar's events (no import, move, watch or quickAdd). */
const ALLOWED = {
  GET: [/^\/users\/me\/calendarList$/, /^\/calendars\/[^/]+\/events$/],
  POST: [/^\/calendars\/[^/]+\/events$/],
  PATCH: [/^\/calendars\/[^/]+\/events\/[A-Za-z0-9_-]+$/],
  DELETE: [/^\/calendars\/[^/]+\/events\/[A-Za-z0-9_-]+$/],
} as const
const PAGE_SIZE = 250

export type CalendarInfo = {
  id: string
  name: string
  primary: boolean
  /** The owner has it ticked in Google Calendar. */
  selected: boolean
  accessRole: string | null
  timeZone: string | null
}

export type CalendarEvent = {
  id: string
  calendarId: string
  calendarName: string
  title: string
  description: string | null
  location: string | null
  /** An ISO date-time with its offset, or a date for an all-day event. */
  start: string
  end: string
  allDay: boolean
  status: string
  recurring: boolean
  htmlLink: string | null
}

export type EventQuery = {
  /** RFC 3339 instants. */
  readonly from: string
  readonly to: string
  /** Calendar ids; every calendar the owner has selected when undefined. */
  readonly calendars: readonly string[] | undefined
  readonly limit: number
}

/** Whether Google mails the attendees about a change. The core's own writes use 'none' unless the owner's call says otherwise. */
export type SendUpdates = 'none' | 'all' | 'externalOnly'

/** What an event write sets. A time is an RFC 3339 date-time, or a date (2026-12-07) for an all-day event. */
export type EventFields = {
  readonly title?: string | undefined
  readonly description?: string | undefined
  readonly location?: string | undefined
  readonly start?: string | undefined
  readonly end?: string | undefined
  /** IANA zone for a date-time without an offset */
  readonly timeZone?: string | undefined
  readonly attendees?: readonly string[] | undefined
}

export interface CalendarPort {
  calendars(): Promise<CalendarInfo[]>
  events(query: EventQuery): Promise<CalendarEvent[]>
  create(calendarId: string, fields: EventFields, sendUpdates: SendUpdates): Promise<CalendarEvent>
  /** Changes the fields given; null when the event does not exist. */
  update(
    calendarId: string,
    eventId: string,
    fields: EventFields,
    sendUpdates: SendUpdates,
  ): Promise<CalendarEvent | null>
  /** Deletes one event; false when it does not exist. */
  remove(calendarId: string, eventId: string): Promise<boolean>
}

export type CalendarDeps = {
  readonly accessToken: (options?: { fresh?: boolean }) => Promise<string>
  readonly fetch?: FetchLike
}

const whenOf = (value: string, timeZone: string | undefined) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? { date: value }
    : { dateTime: value, ...(timeZone === undefined ? {} : { timeZone }) }

/** The Calendar API's event resource for the fields set. */
function eventBody(fields: EventFields): Record<string, unknown> {
  return {
    ...(fields.title === undefined ? {} : { summary: fields.title }),
    ...(fields.description === undefined ? {} : { description: fields.description }),
    ...(fields.location === undefined ? {} : { location: fields.location }),
    ...(fields.start === undefined ? {} : { start: whenOf(fields.start, fields.timeZone) }),
    ...(fields.end === undefined ? {} : { end: whenOf(fields.end, fields.timeZone) }),
    ...(fields.attendees === undefined
      ? {}
      : { attendees: fields.attendees.map((email) => ({ email })) }),
  }
}

function toEvent(item: Json, calendar: { id: string; name: string }): CalendarEvent | undefined {
  const id = text(item['id'])
  const start = timeOf(item['start'])
  const end = timeOf(item['end'])
  if (!id || !start || !end) return undefined
  return {
    id,
    calendarId: calendar.id,
    calendarName: calendar.name,
    title: text(item['summary']) ?? '',
    description: text(item['description']),
    location: text(item['location']),
    start: start.at,
    end: end.at,
    allDay: start.allDay,
    status: text(item['status']) ?? 'confirmed',
    recurring: text(item['recurringEventId']) !== null,
    htmlLink: text(item['htmlLink']),
  }
}

const timeOf = (value: unknown): { at: string; allDay: boolean } | undefined => {
  const moment = asJson(value)
  const dateTime = text(moment['dateTime'])
  if (dateTime) return { at: dateTime, allDay: false }
  const date = text(moment['date'])
  return date ? { at: date, allDay: true } : undefined
}

export function createCalendar(deps: CalendarDeps): CalendarPort {
  const doFetch: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init))

  /** One request to an allowed method and path; undefined for a 404 on a write, the JSON otherwise. */
  const call = async (
    method: keyof typeof ALLOWED,
    path: string,
    query: Record<string, string> = {},
    body?: unknown,
  ): Promise<Json | undefined> => {
    if (!ALLOWED[method].some((pattern) => pattern.test(path))) {
      throw new Error('calendar_path_not_allowed')
    }
    const url = `${BASE}${path}?${new URLSearchParams(query).toString()}`
    for (let attempt = 0; ; attempt += 1) {
      const token = await deps.accessToken(attempt === 0 ? undefined : { fresh: true })
      const response = await doFetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).catch(unanswered)
      if (response.status === 401 && attempt === 0) continue
      if (response.status === 404 && method !== 'GET' && method !== 'POST') return undefined
      // Google answers a deleted event with 410 when it was deleted before.
      if (response.status === 410 && method === 'DELETE') return undefined
      if (!response.ok) throw await googleFailure(response)
      if (response.status === 204) return {}
      return asJson(await response.json().catch(unanswered))
    }
  }

  const get = async (path: string, query: Record<string, string> = {}): Promise<Json> =>
    (await call('GET', path, query)) ?? {}

  const nameOf = async (calendarId: string) => {
    const known = (await calendars()).find((calendar) => calendar.id === calendarId)
    return { id: calendarId, name: known?.name ?? calendarId }
  }

  const calendars = async (): Promise<CalendarInfo[]> => {
    const found: CalendarInfo[] = []
    let pageToken: string | undefined
    do {
      const body = await get('/users/me/calendarList', pageToken ? { pageToken } : {})
      for (const entry of list(body['items'])) {
        const item = asJson(entry)
        const id = text(item['id'])
        if (!id) continue
        found.push({
          id,
          name: text(item['summaryOverride']) ?? text(item['summary']) ?? id,
          primary: item['primary'] === true,
          selected: item['selected'] === true,
          accessRole: text(item['accessRole']),
          timeZone: text(item['timeZone']),
        })
      }
      pageToken = text(body['nextPageToken']) ?? undefined
    } while (pageToken)
    return found
  }

  return {
    calendars,
    async events(query) {
      const known = await calendars()
      const chosen = query.calendars
        ? query.calendars.map(
            (id) => known.find((calendar) => calendar.id === id) ?? { id, name: id },
          )
        : known.filter((calendar) => calendar.selected || calendar.primary)
      const events: CalendarEvent[] = []
      for (const calendar of chosen) {
        let pageToken: string | undefined
        let taken = 0
        do {
          const body = await get(`/calendars/${encodeURIComponent(calendar.id)}/events`, {
            timeMin: query.from,
            timeMax: query.to,
            singleEvents: 'true',
            orderBy: 'startTime',
            maxResults: String(Math.min(PAGE_SIZE, query.limit)),
            ...(pageToken ? { pageToken } : {}),
          })
          for (const entry of list(body['items'])) {
            const event = toEvent(asJson(entry), calendar)
            if (!event) continue
            taken += 1
            events.push(event)
          }
          pageToken = taken < query.limit ? (text(body['nextPageToken']) ?? undefined) : undefined
        } while (pageToken)
      }
      return events
        .toSorted(
          (a, b) =>
            Date.parse(a.start) - Date.parse(b.start) || a.calendarId.localeCompare(b.calendarId),
        )
        .slice(0, query.limit)
    },
    async create(calendarId, fields, sendUpdates) {
      const body = await call(
        'POST',
        `/calendars/${encodeURIComponent(calendarId)}/events`,
        { sendUpdates },
        eventBody(fields),
      )
      const event = toEvent(asJson(body), await nameOf(calendarId))
      if (!event) throw new GoogleError(502)
      return event
    },
    async update(calendarId, eventId, fields, sendUpdates) {
      const body = await call(
        'PATCH',
        `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`,
        { sendUpdates },
        eventBody(fields),
      )
      if (body === undefined) return null
      const event = toEvent(body, await nameOf(calendarId))
      if (!event) throw new GoogleError(502)
      return event
    },
    async remove(calendarId, eventId) {
      const body = await call(
        'DELETE',
        `/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`,
        { sendUpdates: 'none' },
      )
      return body !== undefined
    },
  }
}
