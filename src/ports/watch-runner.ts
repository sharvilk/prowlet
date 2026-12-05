// The loop around `watchOnce`: pass, wait, pass. The wait is GitHub's polling interval after a
// good pass and a growing, jittered back-off after a failed one, so a signed-out token or a
// network outage is retried at a gentle pace and never spins. A problem that is not GitHub's (the
// state database failing, a bug) is not swallowed: it ends the loop and the service manager
// restarts the process.

import { nextDelayMs } from '../core/pacing.js'
import type { Rng } from '../core/ports.js'
import type { PassReport } from '../core/watcher.js'

export type Sleep = (ms: number, signal: AbortSignal) => Promise<void>

/** Waits `ms`, or less when the signal aborts; never rejects. */
export const sleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

export async function runWatcher(options: {
  pass: () => Promise<PassReport>
  rng: Rng
  signal: AbortSignal
  sleep?: Sleep
  onPass?: (report: PassReport, delayMs: number) => void
}): Promise<void> {
  const wait = options.sleep ?? sleep
  let failures = 0
  while (!options.signal.aborted) {
    const report = await options.pass()
    failures = report.failure === undefined ? 0 : failures + 1
    const delay = nextDelayMs({
      pollSeconds: report.pollSeconds,
      ...(report.failure === undefined ? {} : { failure: report.failure }),
      consecutiveFailures: failures,
      rng: options.rng,
    })
    options.onPass?.(report, delay)
    await wait(delay, options.signal)
  }
}
