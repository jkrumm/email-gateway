/**
 * The core never sends mail: no code under src/ names the Gmail send calls, and the Gmail client refuses any request
 * outside its allowlist (the reads and messages.batchModify) before it leaves.
 */
import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGmailApi } from '../src/sync/gmail/api.ts'

const SRC = join(import.meta.dir, '..', 'src')

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  )
}

test('no source file calls drafts.send or messages.send', () => {
  const files = sources(SRC)
  expect(files.length).toBeGreaterThan(20)
  const send = /\b(?:drafts|messages)\s*(?:\.|\/|:)\s*send\b|users\/me\/(?:drafts|messages)\/send/i
  const offenders = files.filter((file) => send.test(readFileSync(file, 'utf8')))
  expect(offenders).toEqual([])
})

test('the Gmail client sends GETs and the one batchModify POST, and refuses a path off its allowlist', async () => {
  const seen: { method: string; url: string }[] = []
  const api = createGmailApi({
    accessToken: async () => 'token',
    fetch: async (input, init) => {
      seen.push({ method: init?.method ?? 'GET', url: input })
      return new Response(JSON.stringify({ historyId: '1', messages: [], labels: [] }), {
        status: 200,
      })
    },
  })
  await api.profile()
  await api.labels()
  await api.list(undefined)
  expect(seen.every((request) => request.method === 'GET')).toBe(true)
  await api.batchModify({ ids: ['1a', '2b'], addLabelIds: ['TRASH'] })
  expect(seen.filter((request) => request.method !== 'GET')).toEqual([
    { method: 'POST', url: 'https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify' },
  ])
  // More than Gmail takes in one call is refused before a request leaves.
  const tooMany = await api
    .batchModify({ ids: Array.from({ length: 1001 }, (_, n) => n.toString(16)) })
    .catch((error: unknown) => error)
  expect(tooMany).toBeInstanceOf(Error)
  // An id that is not a hex id would reach /messages/send or /drafts/send: refused before any request.
  const failures = await Promise.all([
    api.raw('send').catch((error: unknown) => error),
    api.minimal('../drafts/send').catch((error: unknown) => error),
  ])
  expect(failures.map((failure) => (failure instanceof Error ? failure.message : ''))).toEqual([
    'gmail_path_not_allowed',
    'gmail_path_not_allowed',
  ])
  expect(seen).toHaveLength(4)
})
