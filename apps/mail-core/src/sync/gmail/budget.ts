/**
 * Google's per-user query budget for one Gmail account: a drain may spend only `unitsPerMinute` of the quota, so a
 * backlog of tens of thousands of messages cannot trip Google's 6,000 units a minute and lose the pass.
 *
 * A token bucket that needs no clock: a take that does not fit waits exactly as long as its refill would, and the
 * wait is the only time the pass spends outside a request. A waiter that is stopping ends the pass instead.
 */
export type UnitBudget = {
  /** Spend `units`, waiting for the bucket to refill; false when the pass is stopping, so the caller can end. */
  take(units: number, stopping: () => boolean): Promise<boolean>
}

/** Gmail's cost per call (developers.google.com/gmail/api/reference/quota): get is 20 for minimal, 60 for raw. */
export const GMAIL_UNITS = {
  profile: 1,
  labels: 1,
  list: 5,
  history: 2,
  minimal: 20,
  raw: 60,
} as const

export function createUnitBudget(input: {
  readonly unitsPerMinute: number
  readonly sleep: (ms: number) => Promise<void>
}): UnitBudget {
  const capacity = input.unitsPerMinute
  let tokens = capacity
  return {
    async take(units, stopping) {
      if (units > tokens) {
        const waitMs = Math.ceil(((units - tokens) * 60_000) / capacity)
        await input.sleep(waitMs)
        if (stopping()) return false
        tokens = Math.min(capacity, tokens + (waitMs * capacity) / 60_000)
      }
      tokens = Math.max(0, tokens - units)
      return true
    },
  }
}
