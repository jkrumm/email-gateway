/**
 * The process: the VPS server. Boot is environment, telemetry, migrations, composition, listener, schedules, each a
 * named lifecycle step; the drain is the listener, the job loops, then the telemetry flush. basalt-server owns the
 * signals, the crash handlers and /health. The modules that read `env` load inside the steps, after the environment
 * is parsed, so a bad environment ends as one `boot failed at "environment"` line.
 */
import { hostname } from 'node:os'
import { createLifecycle, drainListener } from 'basalt-server/lifecycle'
import { log } from './telemetry/log'
import { parseOtlpHeadersEnv } from './telemetry/otel-format'
import { startRedactedTelemetry } from './telemetry/start'

const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('environment', async () => (await import('./env')).env)
const telemetry = await lifecycle.boot('telemetry', () =>
  startRedactedTelemetry({
    serviceName: env.OTEL_SERVICE_NAME,
    namespace: 'email-gateway',
    appEnv: env.APP_ENV ?? (env.NODE_ENV === 'production' ? 'prod' : 'dev'),
    gitSha: env.GIT_SHA,
    hostName: hostname(),
    endpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT,
    headers: parseOtlpHeadersEnv(env.OTEL_EXPORTER_OTLP_HEADERS ?? ''),
  }),
)
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
// Opening mail.sqlite runs its migrations; the first query would do it later, with the listener already up.
await lifecycle.boot('migrations', async () => {
  const { mailDb } = await import('./db/mail-index')
  mailDb.query('SELECT 1').get()
})
const { app, startSchedules } = await lifecycle.boot('composition', async () => {
  const { createApp } = await import('./app')
  const { syncTemplateRegistry } = await import('./emails/sync-registry')
  const { startJobSystem } = await import('./jobs/register')
  return {
    app: createApp({ health: lifecycle.health }),
    startSchedules: () => {
      // Must never take startJobSystem() down with it — a boot-time DB hiccup here
      // (e.g. SQLITE_BUSY during the two-container deploy overlap) would otherwise
      // leave send and jev_submission dark behind a health check that
      // only pings the process, not the job system.
      try {
        syncTemplateRegistry()
      } catch (error) {
        log.error('[boot] syncTemplateRegistry failed', { error })
      }
      return startJobSystem()
    },
  }
})
const server = await lifecycle.boot('listener', async () => {
  // autoHead and the static plugin register their routes asynchronously: no request before they are in.
  await app.modules
  const listening = app.listen(env.PORT).server
  if (!listening) throw new Error('the listener did not start')
  return listening
})

lifecycle.onDrain('listener', async () => {
  await drainListener(server)
  await app.stop(true)
})
const stopSchedules = await lifecycle.boot('schedules', startSchedules)
// Waits for the send in flight. Bounded so a hung one leaves the telemetry flush its share of the 20 s deadline.
lifecycle.onDrain('schedules', stopSchedules, { timeoutMs: 7_000 })

log.info(`listening on ${server.hostname}:${server.port} (${env.APP_ENV ?? env.NODE_ENV ?? 'dev'})`)
