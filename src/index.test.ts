import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { freePort, until } from 'basalt-server/test'

// The process smoke: the real entry file boots, answers /health with the build it was given, and ends 0 on SIGTERM.
// src/test/setup.ts has put the required environment into process.env, which the child inherits; NODE_ENV=test keeps
// the job system and every IMAP connection off.
const GIT_SHA = '0123456789abcdef0123456789abcdef01234567'
const dataDir = mkdtempSync(join(tmpdir(), 'email-gateway-smoke-'))

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true })
})

describe('src/index.ts', () => {
  test('boots, reports its version on /health, and drains on SIGTERM with exit 0', async () => {
    const port = await freePort()
    const child = Bun.spawn(['bun', 'src/index.ts'], {
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, GIT_SHA },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    try {
      const health = await until(
        async () => {
          try {
            const response = await fetch(`http://127.0.0.1:${port}/health`)
            return response.ok ? await response.json() : undefined
          } catch {
            return undefined
          }
        },
        'the server answers /health',
        15_000,
      )
      expect(health).toEqual({ status: 'ok', version: GIT_SHA, reasons: [] })

      child.kill('SIGTERM')
      expect(await child.exited).toBe(0)
      expect(await new Response(child.stdout).text()).toContain('draining')
    } finally {
      child.kill('SIGKILL')
    }
  }, 30_000)

  test('a bad environment ends the boot with one named line and exit 1', async () => {
    const child = Bun.spawn(['bun', 'src/index.ts'], {
      env: { ...process.env, SECRET_KEY: 'short', DATA_DIR: dataDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const exitCode = await child.exited
    const stderr = await new Response(child.stderr).text()
    expect(exitCode).toBe(1)
    expect(stderr).toContain('boot failed at "environment"')
    expect(stderr).not.toContain('short')
  }, 30_000)
})
