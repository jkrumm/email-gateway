import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Elysia, redirect, t } from 'elysia'
import type { Context } from 'elysia'
import { staticPlugin } from '@elysia/static'
import { timingSafeEqualStrings } from '../auth'
import { env } from '../env'
import {
  MIN_PASSWORD_LENGTH,
  SESSION_COOKIE,
  SESSION_MAX_AGE_SECONDS,
  handleCookieSignatureError,
  isSameOrigin,
  isSessionValue,
  sessionCookieOptions,
  sessionSecret,
  sessionValue,
} from '../session'
import { log } from '../telemetry/log'
import { createCleanupProxy, type CleanupProxyOptions } from './cleanup-proxy'

const ASSET_MAX_AGE_SECONDS = 365 * 24 * 60 * 60

async function serveIndex(assets: string, set: Context['set']) {
  const file = Bun.file(join(assets, 'index.html'))
  if (!(await file.exists())) {
    set.status = 404
    return 'Not Found'
  }
  set.headers['cache-control'] = 'no-store'
  set.headers['content-type'] = 'text/html; charset=utf-8'
  return file
}

// Routes serving the SPA at /app plus its session endpoints. The client bundle
// lives in `client/dist` (built by the Dockerfile's client stage). `/api` is not here — it stays bearer-first and lives in its own plugin.
export function createWebRoutes({
  password,
  cookieSecret,
  assets,
  now = Date.now,
  cleanup = { baseUrl: undefined, token: undefined },
}: {
  password: string | undefined
  cookieSecret: string | undefined
  assets: string
  now?: () => number
  // The mail core's cleanup door (the owner session only); unset answers 503.
  cleanup?: Pick<CleanupProxyOptions, 'baseUrl' | 'token' | 'fetch'>
}) {
  const secret = sessionSecret(password, cookieSecret)
  const proxyCleanup = createCleanupProxy({ ...cleanup, now })

  // sessionSecret only returns a secret once the password is set and long
  // enough, so a missing secret means the whole mail surface is disabled and
  // no /app route exists at all (not even /admin). One chain for the enabled
  // case keeps every route in `typeof webRoutes` — separate `app.post(...)`
  // statements would leave the binding's type at the empty initial instance.
  if (secret === undefined || password === undefined) {
    log.info(
      `[web] ADMIN_PASSWORD unset or shorter than ${MIN_PASSWORD_LENGTH} chars — /app disabled`,
    )
    return new Elysia().onError(({ error, set }) => handleCookieSignatureError(error, set))
  }

  return (
    new Elysia({ cookie: sessionCookieOptions(secret) })
      .onError(({ error, set }) => handleCookieSignatureError(error, set))
      .post(
        '/app/login',
        ({ body, cookie, request, set }) => {
          if (!isSameOrigin(request)) {
            set.status = 403
            return 'Forbidden'
          }
          if (!timingSafeEqualStrings(body.password, password)) {
            set.status = 401
            return { error: 'unauthorized' }
          }
          cookie.session.set({
            value: sessionValue(now()),
            httpOnly: true,
            sameSite: 'strict',
            path: '/',
            maxAge: SESSION_MAX_AGE_SECONDS,
            secure: process.env.NODE_ENV === 'production',
          })
          return { ok: true }
        },
        {
          body: t.Object({ password: t.String() }),
          cookie: t.Cookie({ [SESSION_COOKIE]: t.Optional(t.String()) }),
        },
      )
      .post('/app/logout', ({ cookie, request, set }) => {
        if (!isSameOrigin(request)) {
          set.status = 403
          return 'Forbidden'
        }
        cookie.session?.remove()
        return { ok: true }
      })
      .get('/app/session', ({ cookie }) => ({
        authenticated: isSessionValue(cookie.session?.value, now()),
      }))
      // The cleanup page's data and actions, forwarded to the mail core as the owner session. Cookie only: never the API key.
      // One verb at a time: the SPA's GET catch-all below would win over an .all() for GET.
      .get('/app/core/cleanup/*', ({ request, cookie, params }) =>
        proxyCleanup({ request, session: cookie.session?.value, path: params['*'] }),
      )
      .post('/app/core/cleanup/*', ({ request, cookie, params }) =>
        proxyCleanup({ request, session: cookie.session?.value, path: params['*'] }),
      )
      .patch('/app/core/cleanup/*', ({ request, cookie, params }) =>
        proxyCleanup({ request, session: cookie.session?.value, path: params['*'] }),
      )
      .delete('/app/core/cleanup/*', ({ request, cookie, params }) =>
        proxyCleanup({ request, session: cookie.session?.value, path: params['*'] }),
      )
      // The SPA is rebuilt into client/dist; `/admin` is a permanent redirect to
      // the client so old bookmarks keep working. Registered only while the mail
      // surface is enabled — otherwise /admin 404s like the rest of /app.
      .get('/admin', () => redirect('/app', 302))
      // The root has nothing of its own (the send routes live beside it), so a
      // bare host lands in the client.
      .get('/', () => redirect('/app', 302))
      // `@elysia/static` resolves real files only; index.html is served by the
      // no-store fallback routes below. An empty plugin when client/dist is
      // absent (a source checkout) so a missing build never breaks boot.
      .use(
        existsSync(assets)
          ? staticPlugin({
              assets,
              prefix: '/app',
              alwaysStatic: true,
              // Hashed Vite assets are immutable; index.html is served below with
              // no-store so a deploy is picked up immediately.
              indexHTML: false,
              maxAge: ASSET_MAX_AGE_SECONDS,
              directive: 'public',
              silent: true,
            })
          : new Elysia(),
      )
      // The static plugin only resolves real files; SPA routes need an explicit
      // fallback to index.html (`@elysia/static`'s indexHTML is a directory
      // index, not a client-side-router fallback).
      .get('/app', ({ set }) => serveIndex(assets, set))
      .get('/app/*', ({ set }) => serveIndex(assets, set))
  )
}

export const webRoutes = createWebRoutes({
  password: env.ADMIN_PASSWORD,
  cookieSecret: env.COOKIE_SECRET,
  assets: 'client/dist',
  cleanup: { baseUrl: env.MAIL_CORE_URL, token: env.MAIL_CORE_SESSION_TOKEN },
})
