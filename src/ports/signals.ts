// Stop requests from the terminal or the service manager: SIGINT (Ctrl-C), SIGTERM (`kill`) and SIGHUP
// (the terminal was closed).
// A handler is added to the process only while someone is subscribed, so a command that does not
// listen keeps the default behaviour (the signal ends the process at once).

import type { SignalSource, StopSignal } from '../core/ports.js'

const SIGNALS: readonly StopSignal[] = ['SIGINT', 'SIGTERM', 'SIGHUP']

export const processSignals: SignalSource = {
  subscribe(handler) {
    const listeners = SIGNALS.map((name) => {
      const listener = (): void => handler(name)
      process.on(name, listener)
      return [name, listener] as const
    })
    return () => {
      for (const [name, listener] of listeners) process.off(name, listener)
    }
  },
}
