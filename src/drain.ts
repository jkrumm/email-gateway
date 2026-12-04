/**
 * The listener's drain step, the VPS server's own copy. basalt-server/lifecycle ships it as `drainListener`, which
 * the mail core uses; this one goes when the VPS server moves to it.
 */

/** How long the listener stays open for the requests in flight, so a probe still reads the 503. */
const OPEN_GRACE_MS = 5_000
const POLL_MS = 20

/** What of `Bun.serve`'s server the step uses. */
export interface Listener {
  readonly pendingRequests: number
  stop(closeActiveConnections?: boolean): unknown
}

/**
 * Waits for the requests in flight while still accepting, at most `graceMs` so that steady traffic cannot hold
 * the drain, then stops accepting and waits for the rest. The caller then closes the idle kept-alive sockets, which
 * would hold the server open. Bun's graceful `stop()` is not awaited: it never resolves past a request that does not
 * end, and the drain deadline is what ends that.
 */
export async function drainListener(server: Listener, graceMs = OPEN_GRACE_MS): Promise<void> {
  const until = performance.now() + graceMs
  while (server.pendingRequests > 0 && performance.now() < until) await Bun.sleep(POLL_MS)
  void server.stop(false)
  while (server.pendingRequests > 0) await Bun.sleep(POLL_MS)
}
