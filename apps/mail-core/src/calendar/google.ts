/**
 * Google Calendar reads for the one Google account: the calendar list and events in a time range. Live, nothing is
 * stored. Only these two GET endpoints are reachable; writes arrive with row mail-writes.
 */
import type { FetchLike } from '../google/auth.ts'
import { GoogleError } from '../google/errors.ts'
import { asJson, list, text, type Json } from '../google/json.ts'

const unanswered = (): never => {
  throw new GoogleError(0)
}

const BASE = 'https://www.googleapis.com/calendar/v3'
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

export interface CalendarPort {
  calendars(): Promise<CalendarInfo[]>
  events(query: EventQuery): Promise<CalendarEvent[]>
}

export type CalendarDeps = {
  readonly accessToken: (options?: { fresh?: boolean }) => Promise<string>
  readonly fetch?: FetchLike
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

  const get = async (path: string, query: Record<string, string> = {}): Promise<Json> => {
    const url = `${BASE}${path}?${new URLSearchParams(query).toString()}`
    for (let attempt = 0; ; attempt += 1) {
      const token = await deps.accessToken(attempt === 0 ? undefined : { fresh: true })
      const response = await doFetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
      }).catch(unanswered)
      if (response.status === 401 && attempt === 0) continue
      if (!response.ok) throw new GoogleError(response.status)
      return asJson(await response.json().catch(unanswered))
    }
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
            const item = asJson(entry)
            const id = text(item['id'])
            const start = timeOf(item['start'])
            const end = timeOf(item['end'])
            if (!id || !start || !end) continue
            taken += 1
            events.push({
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
            })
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
  }
}
