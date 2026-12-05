// Waiting that a stop request can end early: the long-running command sleeps through this.

import type { Sleeper } from '../core/ports.js'

export const systemSleeper: Sleeper = {
  sleep(ms, signal) {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve()
      const done = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  },
}
