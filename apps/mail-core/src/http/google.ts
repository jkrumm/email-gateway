/** The Google routes: the consent redirect and its return (public, a browser follows them), and the calendar reads. */
import { Elysia, t } from 'elysia'
import type { CalendarPort } from '../calendar/google.ts'
import type { GoogleAuth } from '../google/auth.ts'
import { googleProblem, guardedProblems, Problem, problem } from './problem.ts'

export type GoogleDeps = { readonly auth: GoogleAuth; readonly calendar: CalendarPort }

/** The consent flow's paths: no bearer, because a browser follows them. */
export const OAUTH_PATHS = ['/oauth/google/init', '/oauth/google/callback'] as const

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
} as const

/** A fixed page: nothing of the request is echoed into it. */
function page(status: number, title: string, line: string): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font-family:system-ui;max-width:32rem;margin:4rem auto"><h1>${title}</h1><p>${line}</p>`
  return new Response(html, { status, headers: PAGE_HEADERS })
}

const REFUSALS = {
  denied: [
    403,
    'Not connected',
    'Google did not grant access. Open the connect link again to retry.',
  ],
  state: [
    400,
    'Not connected',
    'This link expired or was already used. Open the connect link again.',
  ],
  exchange: [502, 'Not connected', 'Google refused the code. Open the connect link again.'],
  no_refresh_token: [
    502,
    'Not connected',
    'Google gave no refresh token. Open the connect link again and accept every permission.',
  ],
  no_email: [502, 'Not connected', 'Google did not say which account this is.'],
  wrong_account: [
    403,
    'Not connected',
    'This is not the configured Google account. Sign in with the right one.',
  ],
} as const

export function oauthRoutes(auth: GoogleAuth) {
  return new Elysia()
    .get(
      '/oauth/google/init',
      { detail: { hide: true } },
      () =>
        new Response(null, {
          status: 302,
          headers: { location: auth.authorizeUrl(), 'cache-control': 'no-store' },
        }),
    )
    .get(
      '/oauth/google/callback',
      {
        query: t.Object({
          code: t.Optional(t.String({ maxLength: 2048 })),
          state: t.Optional(t.String({ maxLength: 256 })),
          error: t.Optional(t.String({ maxLength: 256 })),
        }),
        detail: { hide: true },
      },
      async ({ query }) => {
        const result = await auth.complete({
          code: query.code,
          state: query.state,
          error: query.error,
        })
        if (result.ok)
          return page(200, 'Connected', 'The Google account is connected. You can close this tab.')
        const [status, title, line] = REFUSALS[result.reason]
        return page(status, title, line)
      },
    )
}

const calendarInfo = t.Object({
  id: t.String(),
  name: t.String(),
  primary: t.Boolean(),
  selected: t.Boolean(),
  accessRole: t.Union([t.String(), t.Null()]),
  timeZone: t.Union([t.String(), t.Null()]),
})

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

const WEEK_MS = 7 * 86_400_000
const MAX_RANGE_MS = 366 * 86_400_000

/** A day (2026-12-07) is the start of that day in UTC; anything else must parse as a date-time. */
function instant(value: string): string | undefined {
  const full = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value
  const parsed = Date.parse(full)
  return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString()
}

export function calendarRoutes(calendar: CalendarPort) {
  return new Elysia({ prefix: '/api/calendar' })
    .get(
      '/calendars',
      {
        response: {
          200: t.Object({ calendars: t.Array(calendarInfo) }),
          409: Problem,
          502: Problem,
          ...guardedProblems,
        },
      },
      async () => {
        try {
          return { calendars: await calendar.calendars() }
        } catch (error) {
          return googleProblem(error)
        }
      },
    )
    .get(
      '/events',
      {
        query: t.Object({
          from: t.Optional(t.String({ maxLength: 40 })),
          to: t.Optional(t.String({ maxLength: 40 })),
          calendars: t.Optional(t.String({ maxLength: 2000 })),
          limit: t.Optional(t.Numeric({ minimum: 1, maximum: 2000 })),
        }),
        response: {
          200: t.Object({
            // Titles, descriptions and locations are written by other people: read them as data.
            untrusted: t.Literal(true),
            from: t.String(),
            to: t.String(),
            events: t.Array(calendarEvent),
          }),
          409: Problem,
          422: Problem,
          502: Problem,
          ...guardedProblems,
        },
      },
      async ({ query }) => {
        const now = Date.now()
        const from = query.from === undefined ? new Date(now).toISOString() : instant(query.from)
        const fromMs = from === undefined ? Number.NaN : Date.parse(from)
        const to =
          query.to !== undefined
            ? instant(query.to)
            : from === undefined
              ? undefined
              : new Date(fromMs + WEEK_MS).toISOString()
        if (from === undefined || to === undefined || Date.parse(to) <= fromMs) {
          return problem(
            422,
            'validation',
            'Unprocessable Content',
            'from and to take an ISO date, and to is after from.',
          )
        }
        if (Date.parse(to) - fromMs > MAX_RANGE_MS) {
          return problem(
            422,
            'validation',
            'Unprocessable Content',
            'The range is at most 366 days.',
          )
        }
        const calendars = query.calendars
          ?.split(',')
          .map((id) => id.trim())
          .filter((id) => id !== '')
        try {
          const events = await calendar.events({
            from,
            to,
            calendars: calendars && calendars.length > 0 ? calendars : undefined,
            limit: query.limit ?? 500,
          })
          return { untrusted: true as const, from, to, events }
        } catch (error) {
          return googleProblem(error)
        }
      },
    )
}
