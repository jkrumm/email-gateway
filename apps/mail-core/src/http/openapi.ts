/**
 * `GET /openapi.json`: the document of the routes, made by the package's contract check. A test compares it with the
 * committed apps/mail-core/openapi.json; `bun scripts/openapi.ts --write` rewrites that file.
 */
import { openApiDocument } from 'basalt-server/elysia'
import { Elysia, t, type AnyElysia } from 'elysia'
import { guardedProblems } from './problem.ts'

export const OPENAPI_INFO = {
  title: 'mail core',
  version: '1.0.0',
  contentTypes: { MessageSource: 'message/rfc822', AttachmentContent: 'application/octet-stream' },
  nonProblem: ['GET /health 503'],
} as const

export function openApiRoutes(app: () => AnyElysia) {
  return new Elysia().get(
    '/openapi.json',
    {
      response: { 200: t.Record(t.String(), t.Unknown()), ...guardedProblems },
      detail: { hide: true },
    },
    async (): Promise<Record<string, unknown>> => ({
      ...(await openApiDocument(app(), OPENAPI_INFO)),
    }),
  )
}
