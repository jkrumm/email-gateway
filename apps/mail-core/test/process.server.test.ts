/**
 * The real entry file as a process: it boots and answers /health, drains on SIGTERM, and a boot that fails still
 * flushes telemetry.
 */
import {
  freePort,
  runServerProcess,
  startServerProcess,
  startTestDatabase,
} from 'basalt-server/test'
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const cacheDir = mkdtempSync(join(tmpdir(), 'mail-core-process-'))
const sha = 'abcdef1'
let database: Awaited<ReturnType<typeof startTestDatabase>>

/** The whole environment of the process: no account, no Google, no model, so nothing leaves the machine. */
const environment = (databaseUrl: string) => ({
  APP_ENV: 'dev',
  GIT_SHA: sha,
  DATABASE_URL: databaseUrl,
  MAIL_CORE_TOKENS: `session:${'s'.repeat(40)}`,
  ATTACHMENT_CACHE_DIR: cacheDir,
  OCR_BIN: 'off',
})

beforeAll(async () => {
  database = await startTestDatabase()
}, 60_000)

afterAll(async () => {
  await database.stop()
  rmSync(cacheDir, { recursive: true, force: true })
})

test('boots, answers /health with its sha, and drains on SIGTERM with exit 0', async () => {
  const server = await startServerProcess({
    entry: 'src/index.ts',
    cwd: root,
    env: environment(database.url),
  })
  try {
    const health = await server.health()
    expect(health.status).toBe(200)
    expect(await health.json()).toEqual({ status: 'ok', version: sha, reasons: [] })
    const exit = await server.stop()
    expect(exit.code).toBe(0)
    expect(exit.stdout).toContain('SIGTERM: draining')
    expect(exit.stdout).toContain('drained in')
    expect(exit.stderr).not.toContain('drain: ')
  } finally {
    server.kill()
  }
}, 60_000)

test('a boot that fails after telemetry started drains it, and exits 1', async () => {
  const received: { path: string; header: string | null }[] = []
  const collector = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      received.push({ path: new URL(request.url).pathname, header: request.headers.get('x-probe') })
      return new Response()
    },
  })
  try {
    const exit = await runServerProcess({
      entry: 'src/index.ts',
      cwd: root,
      env: {
        // Nothing listens there, so the migrate step fails.
        ...environment(`postgres://mail@127.0.0.1:${await freePort()}/mail`),
        OTEL_EXPORTER_OTLP_ENDPOINT: collector.url.origin,
        OTEL_EXPORTER_OTLP_HEADERS: 'x-probe=a%20b',
      },
    })
    expect(exit.code).toBe(1)
    expect(exit.stderr).toContain('boot failed at "migrate"')
    expect(exit.stdout).toContain('drained in')
    // The uptime gauge is exported by the flush: the boot ends long before the first interval.
    expect(received).toContainEqual({ path: '/v1/metrics', header: 'a b' })
  } finally {
    await collector.stop(true)
  }
}, 60_000)
