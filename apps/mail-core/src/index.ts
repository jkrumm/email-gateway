/**
 * The process: the only place that reads `process.env`. Boot is env, telemetry, migrate, compose, listen, schedules;
 * the drain is the listener, the sync and classifier loops, the pool, then the telemetry flush.
 */
import { createLifecycle, errorLine } from 'basalt-server/lifecycle'
import { fileURLToPath } from 'node:url'
import { createApp } from './app.ts'
import { compose } from './compose.ts'
import { migrateOnStart } from './db/client.ts'
import { parseEnv } from './env.ts'
import { drainListener } from './listener.ts'
import { startAppTelemetry } from './telemetry.ts'

const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url))

const lifecycle = createLifecycle({ version: process.env['GIT_SHA'] })

const env = await lifecycle.boot('env', () => parseEnv(process.env))
const telemetry = await lifecycle.boot('telemetry', () => startAppTelemetry(env))
await lifecycle.boot('migrate', async () => {
  const applied = await migrateOnStart(env.databaseUrl, MIGRATIONS)
  if (applied.length > 0) console.log(`migrations applied: ${applied.join(', ')}`)
})
const { start, release, app } = await lifecycle.boot('compose', async () => {
  const composed = await compose(env, {
    health: lifecycle.health,
    report: (error) => console.error(`failed: ${errorLine(error)}`),
    log: (line) => console.log(line),
  })
  return { ...composed, app: createApp(composed.deps) }
})
const server = await lifecycle.boot('listen', () => {
  const listening = app.listen({ port: env.port, hostname: env.host }).server
  if (!listening) throw new Error('no server')
  return listening
})

lifecycle.onDrain('listener', async () => {
  await drainListener(server)
  await app.stop(true)
})
for (const step of release) lifecycle.onDrain(step.name, () => step.run())
lifecycle.onDrain('telemetry', () => telemetry.shutdown())

console.log(`listening on ${server.url.origin} (${env.appEnv}, ${env.version})`)
await lifecycle.boot('schedules', start)
