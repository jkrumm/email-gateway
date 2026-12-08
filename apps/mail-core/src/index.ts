/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, migrate, compose, listen, schedules;
 * the drain is the listener, the sync and classifier loops, the pool, then the telemetry flush. A drain step is
 * registered as soon as the boot step that opens its resource returns, so a failed boot drains what is open.
 */
import { createLifecycle, drainListener, errorLine } from 'basalt-server/lifecycle'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.ts'
import { compose } from './compose.ts'
import { migrateOnStart } from './db/client.ts'
import { parseEnv } from './env.ts'
import { startAppTelemetry } from './telemetry.ts'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))
// Bun drops a request that has sent nothing for 10 s by default; provider writes and a busy host take longer.
const IDLE_TIMEOUT_SECONDS = 120

const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('env', () => parseEnv(process.env))
const telemetry = await lifecycle.boot('telemetry', () => startAppTelemetry(env))
lifecycle.onDrain('telemetry', () => telemetry.shutdown(), { last: true })
await lifecycle.boot('migrate', async () => {
  const applied = await migrateOnStart(env.databaseUrl, MIGRATIONS)
  if (applied.length > 0) console.log(`migrations applied: ${applied.join(', ')}`)
})
// The listener drains first, so its step is registered before composition's; there is nothing to close until it listens.
let closeListener: (() => Promise<void>) | undefined
lifecycle.onDrain('listener', () => closeListener?.())
const { start, release, app } = await lifecycle.boot('compose', async () => {
  const composed = await compose(env, {
    health: lifecycle.health,
    report: (error) => console.error(`failed: ${errorLine(error)}`),
    log: (line) => console.log(line),
  })
  return { ...composed, app: createApp(composed.deps) }
})
for (const step of release) lifecycle.onDrain(step.name, () => step.run())
const server = await lifecycle.boot('listen', () => {
  const listening = app.listen({
    port: env.port,
    hostname: env.host,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
  }).server
  if (!listening) throw new Error('no server')
  return listening
})
closeListener = async () => {
  await drainListener(server)
  // Closes the idle kept-alive sockets and runs Elysia's stop hooks.
  await app.stop(true)
}

console.log(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
await lifecycle.boot('schedules', start)
