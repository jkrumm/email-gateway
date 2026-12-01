import { describe, expect, test } from 'bun:test'
import { createIdleWatchdog, type IdleTimers } from './idle-watchdog'

// A timer the test fires by hand: no real time passes, so the outcome never
// depends on how loaded the host is.
function manualTimers() {
  const pending = new Map<ReturnType<IdleTimers['set']>, () => void>()
  const windows: number[] = []
  const timers: IdleTimers = {
    set: (fire, ms) => {
      windows.push(ms)
      const handle = { unref: () => {} }
      pending.set(handle, fire)
      return handle
    },
    clear: (handle) => {
      pending.delete(handle)
    },
  }
  return { timers, pending, windows }
}

function onAbort(signal: AbortSignal): Promise<unknown> {
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(signal.reason), {
      once: true,
    })
  })
}

describe('createIdleWatchdog', () => {
  test('aborts after idleMs when arm() is never called at all', async () => {
    // The idle window starts at creation — a call that hangs before ever
    // making progress must still trip the guard.
    const watchdog = createIdleWatchdog(10)

    const reason = await onAbort(watchdog.signal)
    expect(String(reason)).toContain('idle: no activity for 10ms')
    watchdog.clear()
  })

  test('aborts after idleMs when arm() is not called again', async () => {
    const watchdog = createIdleWatchdog(10)
    watchdog.arm()

    const reason = await onAbort(watchdog.signal)
    expect(String(reason)).toContain('idle: no activity for 10ms')
    watchdog.clear()
  })

  test('arm() after abort is a no-op — the timer never restarts', async () => {
    const watchdog = createIdleWatchdog(10)
    watchdog.arm()
    await onAbort(watchdog.signal)

    watchdog.arm()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(watchdog.signal.aborted).toBe(true)
    watchdog.clear()
  })

  test('arm() resets the clock, so steady progress never trips it', () => {
    const { timers, pending, windows } = manualTimers()
    const watchdog = createIdleWatchdog(20, timers)
    let aborted = false
    watchdog.signal.addEventListener('abort', () => {
      aborted = true
    })

    for (let i = 0; i < 5; i++) {
      watchdog.arm()
      // Each arm() cancels the previous window: exactly one is ever pending.
      expect(pending.size).toBe(1)
    }

    // Every window is the full idle span, not a shorter one.
    expect(windows).toEqual([20, 20, 20, 20, 20, 20])
    expect(aborted).toBe(false)
    for (const fire of pending.values()) fire()
    expect(aborted).toBe(true)
  })

  test('clear() stops the timer so it never fires afterwards', async () => {
    const watchdog = createIdleWatchdog(10)
    watchdog.arm()
    watchdog.clear()

    let aborted = false
    watchdog.signal.addEventListener('abort', () => {
      aborted = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))

    expect(aborted).toBe(false)
  })
})
