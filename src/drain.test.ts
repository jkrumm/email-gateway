import { describe, expect, test } from 'bun:test'
import { drainListener } from './drain'

function fakeListener(pending: number[]) {
  const stops: boolean[] = []
  let reads = 0
  return {
    stops,
    server: {
      get pendingRequests() {
        const value = pending[Math.min(reads, pending.length - 1)] ?? 0
        reads += 1
        return value
      },
      stop(closeActiveConnections?: boolean) {
        stops.push(closeActiveConnections ?? false)
      },
    },
  }
}

describe('drainListener', () => {
  test('stops accepting once, without closing active connections, when nothing is in flight', async () => {
    const { server, stops } = fakeListener([0])
    await drainListener(server, 50)
    expect(stops).toEqual([false])
  })

  test('waits for the requests in flight before it stops, then until none is left', async () => {
    const { server, stops } = fakeListener([2, 2, 1, 0])
    await drainListener(server, 1_000)
    expect(stops).toEqual([false])
  })

  test('steady traffic cannot hold the drain past the grace', async () => {
    const started = performance.now()
    const stopped: number[] = []
    let open = true
    await drainListener(
      {
        get pendingRequests() {
          return open ? 1 : 0
        },
        stop() {
          stopped.push(performance.now() - started)
          open = false
        },
      },
      60,
    )
    expect(stopped).toHaveLength(1)
    expect(stopped[0]).toBeGreaterThanOrEqual(55)
  })
})
