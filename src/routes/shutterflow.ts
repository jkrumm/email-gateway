import { Elysia, t } from 'elysia'
import { extractBearerToken, timingSafeEqualStrings } from '../auth'
import { env } from '../env'
import { SHUTTERFLOW_CODE_KINDS, shutterflowCodeSubject } from '../emails/shutterflow/code-mail'
import { TEMPLATE_IDS } from '../emails/registry'
import {
  INVALID_IDEMPOTENCY_KEY,
  readIdempotencyKey,
  routeOutbox,
  type RouteOutbox,
} from '../services/route-send'
import { log } from '../telemetry/log'
import { errorName } from '../telemetry/otel-format'

const shutterflowBody = t.Object({
  kind: t.Union(SHUTTERFLOW_CODE_KINDS.map((kind) => t.Literal(kind))),
  to: t.String({ format: 'email', maxLength: 320 }),
  code: t.String({ pattern: '^[A-Za-z0-9]{4,16}$' }),
  expiresInMinutes: t.Integer({ minimum: 1, maximum: 1440 }),
})

// Own guard on a fresh instance, so SECRET_KEY opens nothing here. Unset key
// -> 404 like /api without API_KEY. No spam gate: a user is waiting for the
// code. The send is queued; the job drops itself once the code has expired and
// its payload is wiped when it ends. The code is never logged and never reaches
// send_log (`sensitiveSubject`, since the subject leads with it); the stored
// copy of the mail has it replaced by `[redacted]` (the template registry's
// `redact`).
export function createShutterflowRoutes({
  secretKey,
  fromEmail,
  outbox = routeOutbox,
}: {
  secretKey: string | undefined
  fromEmail?: string | undefined
  outbox?: RouteOutbox
}) {
  return new Elysia()
    .onBeforeHandle(({ headers, set }) => {
      if (secretKey === undefined) {
        set.status = 404
        return { message: 'Not Found' }
      }

      const token = extractBearerToken(headers.authorization)
      if (token && timingSafeEqualStrings(token, secretKey)) return undefined

      set.status = 401
      set.headers['WWW-Authenticate'] = `Bearer realm='shutterflow', error="invalid_token"`
      return { message: 'Unauthorized' }
    })
    .post(
      '/shutterflow',
      ({ body, headers, set }) => {
        const idempotency = readIdempotencyKey(headers['idempotency-key'])
        if (!idempotency.ok) {
          set.status = 422
          return INVALID_IDEMPOTENCY_KEY
        }

        try {
          const request = { route: '/shutterflow', key: idempotency.key } as const
          if (!outbox.isRepeat(request)) {
            outbox.enqueue({
              ...request,
              mails: [
                {
                  to: body.to,
                  from: fromEmail,
                  subject: shutterflowCodeSubject(body.kind, body.code),
                  templateId: TEMPLATE_IDS.shutterflowCode,
                  templateProps: {
                    kind: body.kind,
                    code: body.code,
                    expiresInMinutes: body.expiresInMinutes,
                  },
                  sensitiveSubject: true,
                  expiresAt: new Date(Date.now() + body.expiresInMinutes * 60_000).toISOString(),
                },
              ],
            })
          }
        } catch (error) {
          // Never the error object: it could embed the props (the code).
          log.error('Shutterflow code enqueue failed', { reason: errorName(error) })
          set.status = 500
          return { message: 'Send failed' }
        }

        set.status = 202
        return { message: 'Code queued' }
      },
      { body: shutterflowBody },
    )
}

export const shutterflowRoutes = createShutterflowRoutes({
  secretKey: env.SHUTTERFLOW_SECRET_KEY,
  fromEmail: env.SHUTTERFLOW_FROM_EMAIL,
})
