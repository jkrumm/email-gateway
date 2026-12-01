import { describe, expect, test } from 'bun:test'
import { createJobQueue, JOB_MAX_ATTEMPTS, WIPED_PAYLOAD } from './jobs'
import { openMailDatabase } from './mail-client'

const secret = { code: '482913', wipePayloadOnFinish: true }

function setup(payload: unknown) {
  const db = openMailDatabase(':memory:')
  const queue = createJobQueue({ db, claimedBy: 'test:1' })
  queue.enqueue({ kind: 'send', payload })
  const stored = () =>
    db.query<{ payload_json: string }, []>('SELECT payload_json FROM jobs').get()!.payload_json
  return { db, queue, stored, claim: () => queue.claimNext()! }
}

describe('payload wipe', () => {
  test('a completed job that asks for it is wiped; another keeps its payload', () => {
    const wiped = setup(secret)
    wiped.queue.complete(wiped.claim())
    expect(wiped.stored()).toBe(WIPED_PAYLOAD)

    const kept = setup({ name: 'Jane' })
    kept.queue.complete(kept.claim())
    expect(kept.stored()).toBe('{"name":"Jane"}')
  })

  test('kept across a retry, wiped on the terminal failure', () => {
    const { db, queue, stored, claim } = setup(secret)
    queue.fail({ ...claim(), error: 'x' })
    expect(stored()).toContain('482913')

    db.run('UPDATE jobs SET attempts = ?, next_attempt_at = NULL', [JOB_MAX_ATTEMPTS - 1])
    queue.fail({ ...claim(), error: 'x' })
    expect(stored()).toBe(WIPED_PAYLOAD)
  })

  test('a corrupt payload can still be failed', () => {
    const { db, queue, stored } = setup(secret)
    db.run("UPDATE jobs SET payload_json = '{oops', attempts = ?", [JOB_MAX_ATTEMPTS - 1])

    expect(queue.claimNext()).toBeNull()
    expect(stored()).toBe('{oops')
    expect(queue.counts().failed).toBe(1)
  })

  test('wipeFinishedPayloads takes only finished jobs of that kind before the cutoff', () => {
    const { db, queue, claim } = setup({ name: 'old' })
    queue.complete({ ...claim(), now: new Date('2026-01-01T00:00:00.000Z') })
    queue.enqueue({ kind: 'send', payload: { name: 'pending' } })
    queue.enqueue({ kind: 'classify', payload: { name: 'other' } })
    queue.complete(queue.claimNext({ kinds: ['classify'] })!)

    const input = { kind: 'send', finishedBefore: '2026-06-01T00:00:00.000Z' }
    expect(queue.wipeFinishedPayloads(input)).toBe(1)
    expect(queue.wipeFinishedPayloads(input)).toBe(0)
    expect(
      db.query<{ payload_json: string }, []>('SELECT payload_json FROM jobs ORDER BY rowid').all(),
    ).toEqual([
      { payload_json: WIPED_PAYLOAD },
      { payload_json: '{"name":"pending"}' },
      { payload_json: '{"name":"other"}' },
    ])
  })
})
