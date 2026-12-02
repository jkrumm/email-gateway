/**
 * The one error body: an RFC 9457 problem document, `{type, title, status, detail}`. A handler returns
 * `problem()`, so the route's response schema and Eden see it; `errorProblem` maps what was thrown.
 */
import { Problem, problemResponse } from 'basalt-server/elysia'
import { GoogleError, ReauthRequired } from '../google/errors.ts'
import { problem as elysiaProblem, ValidationError } from 'elysia'

export { Problem }

/** What every route behind the guard can answer besides its own statuses. */
export const guardedProblems = { 401: Problem, 500: Problem } as const

export function problem<const Status extends number>(
  status: Status,
  type: string,
  title: string,
  detail: string,
) {
  return elysiaProblem(status, { type, title, detail })
}

function statusOf(error: unknown): number {
  if (typeof error !== 'object' || error === null || !('status' in error)) return 500
  return typeof error.status === 'number' ? error.status : 500
}

/** What a client error is called, and what it says. A validation names the part that failed. */
function clientError(error: unknown, status: number) {
  if (error instanceof ValidationError) {
    const detail = `The request ${error.type ?? 'input'} does not match its schema.`
    return { type: 'validation', title: 'Unprocessable Content', detail }
  }
  if (status === 404) {
    return { type: 'not_found', title: 'Not Found', detail: 'No route serves this request.' }
  }
  return { type: 'bad_request', title: 'Bad Request', detail: 'The request could not be read.' }
}

/** What a failed Google call answers: 409 when the consent is gone, 502 when Google fails; anything else is thrown on. */
export function googleProblem(error: unknown) {
  if (error instanceof ReauthRequired) {
    return problem(
      409,
      'reauth_required',
      'Conflict',
      'The Google account needs its consent again.',
    )
  }
  if (error instanceof GoogleError) {
    return problem(
      502,
      'provider_error',
      'Bad Gateway',
      `Google answered ${error.code}${error.reason ? ` (${error.reason})` : ''}.`,
    )
  }
  throw error
}

/** The answer to a thrown error. Nothing of the error reaches the body of a server error. */
export function errorProblem(error: unknown, report: (error: unknown) => void): Response {
  const status = statusOf(error)
  if (status >= 500) {
    report(error)
    return problemResponse({
      status: 500,
      type: 'internal_server_error',
      title: 'Internal Server Error',
      detail: 'The server could not complete the request.',
    })
  }
  return problemResponse({ status, ...clientError(error, status) })
}
