/**
 * mail-core-deploy.sh without launchd: the DRY_RUN plan against a throwaway checkout, and the version answer with and
 * without a recorded deploy. The rest of the script drives launchctl and the live service, so it is not run here.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT = resolve(import.meta.dir, 'mail-core-deploy.sh')

let tmp: string
let repo: string
let root: string
let env: Record<string, string>

async function run(command: string[], extra: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: repo,
    env: { ...env, ...extra },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, out: out.trim(), err: err.trim() }
}

async function git(...args: string[]) {
  const result = await run(['git', ...args])
  if (result.code !== 0) throw new Error(`git ${args.join(' ')}: ${result.err}`)
  return result.out
}

const script = (args: string[], extra?: Record<string, string>) =>
  run(['bash', SCRIPT, ...args], extra)

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'mail-core-deploy-test-'))
  repo = join(tmp, 'repo')
  root = join(tmp, 'home', '.mail-core')
  const bin = join(tmp, 'bin')
  await mkdir(repo, { recursive: true })
  await mkdir(bin, { recursive: true })
  // The installed LaunchAgent the script reads its Label from.
  const agents = join(tmp, 'home', 'Library', 'LaunchAgents')
  await mkdir(agents, { recursive: true })
  await writeFile(join(agents, 'com.example.mail-core.plist'), '')
  // No launchd here: a launchctl that reports the service as not loaded.
  await writeFile(join(bin, 'launchctl'), '#!/bin/sh\nexit 1\n')
  await chmod(join(bin, 'launchctl'), 0o755)
  // Nothing of the caller's git setup, and a home that is not the real one.
  env = {
    PATH: `${bin}:${process.env['PATH']}`,
    HOME: join(tmp, 'home'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    MAIL_CORE_REPO: repo,
    MAIL_CORE_ROOT: root,
  }
  await git('init', '-q', '-b', 'master')
  await git('commit', '--allow-empty', '-qm', 'first')
  // origin/master is the commit just made: the deploy reads that ref, so no remote is needed.
  await git('update-ref', 'refs/remotes/origin/master', 'HEAD')
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

describe('deploy with DRY_RUN', () => {
  test('prints the plan and changes nothing', async () => {
    const sha = await git('rev-parse', 'HEAD')
    const result = await script(['deploy'], { DRY_RUN: '1' })
    expect(result.code).toBe(0)
    expect(result.out).toContain(sha)
    expect(result.out).toContain('com.example.mail-core')
    expect(result.out).toContain('127.0.0.1:7742/health')
    expect(result.out).toContain('.local/bin/mail')
    expect(existsSync(root)).toBe(false)
  })

  test('says so when HEAD is not on origin/master', async () => {
    await git('commit', '--allow-empty', '-qm', 'local only')
    const result = await script(['deploy'], { DRY_RUN: '1' })
    expect(result.code).toBe(0)
    expect(result.out).toContain('would refuse: HEAD')
  })
})

describe('version', () => {
  test('fails before the first deploy', async () => {
    const result = await script(['version'])
    expect(result.code).toBe(1)
    expect(result.err).toContain('no deploy recorded')
  })

  test('answers the recorded commit', async () => {
    const sha = await git('rev-parse', 'HEAD')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'deployed-sha'), `${sha}\n`)
    const result = await script(['version'])
    expect(result).toMatchObject({ code: 0, out: sha })
  })
})
