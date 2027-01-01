import { describe, expect, test } from 'bun:test'
import { until } from 'basalt-server/test'
import { startEnqueueJob } from './register'

describe('startEnqueueJob', () => {
  test('keeps its schedule after a failed enqueue and enqueues nothing once stopped', async () => {
    let calls = 0
    const job = startEnqueueJob(
      'test',
      () => {
        calls += 1
        if (calls === 1) throw new Error('database is locked')
      },
      1,
      1,
    )

    await until(() => Promise.resolve(calls >= 2 ? true : undefined), 'a second enqueue', 5_000)
    await job.stop()
    const stoppedAt = calls
    await Bun.sleep(20)

    expect(calls).toBe(stoppedAt)
  })
})
