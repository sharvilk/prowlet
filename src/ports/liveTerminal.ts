// Standard output as a terminal that can be drawn on: its size, a timer that never keeps the process running, and a
// guard that gives the terminal back however the process ends.

import type { LiveTerminal } from '../core/ports.js'
import { inForeground } from './process.js'
import { quietWriter } from './terminalOutput.js'

const FALLBACK = { columns: 80, rows: 24 }
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const
/** A process that is still running this long after Ctrl-Z was not stopped: it has no shell to stop it for. */
const NOT_STOPPED_MS = 100

export function nodeLiveTerminal(): LiveTerminal {
  const write = quietWriter(process.stdout)
  return {
    tty: process.stdout.isTTY === true,
    errorTty: process.stderr.isTTY === true,
    size: () => ({
      columns: process.stdout.columns > 0 ? process.stdout.columns : FALLBACK.columns,
      rows: process.stdout.rows > 0 ? process.stdout.rows : FALLBACK.rows,
    }),
    write,
    foreground: () => inForeground(),
    every(ms, tick) {
      const timer = setInterval(tick, ms)
      timer.unref()
      process.stdout.on('resize', tick)
      return () => {
        clearInterval(timer)
        process.stdout.off('resize', tick)
      }
    },
    guard(restore, job) {
      const listeners: (readonly [string, () => void])[] = []
      let waking: ReturnType<typeof setTimeout> | undefined
      let wokeAt = Number.NEGATIVE_INFINITY
      const remove = (): void => {
        clearTimeout(waking)
        for (const [name, listener] of listeners.splice(0)) process.off(name, listener)
      }
      const on = (name: string, listener: () => void): void => {
        listeners.push([name, listener])
        process.on(name, listener)
      }
      on('exit', () => {
        remove()
        restore()
      })
      for (const name of STOPS) {
        on(name, () => {
          // a command that listens for the signal itself decides what it does; the drawing goes on until it ends
          if (process.listenerCount(name) > 1) return
          remove()
          restore()
          // with its listeners gone the signal ends the process as it would have without them
          process.kill(process.pid, name)
        })
      }
      if (job !== undefined) {
        const goOn = (): void => {
          clearTimeout(waking)
          // going on fires both the timer and SIGCONT, a few milliseconds apart
          if (performance.now() - wokeAt < NOT_STOPPED_MS) return
          wokeAt = performance.now()
          if (!process.listeners('SIGTSTP').includes(stop)) process.on('SIGTSTP', stop)
          job.resume()
        }
        const stop = (): void => {
          if (process.listenerCount('SIGTSTP') > 1) return
          job.suspend()
          // without its listener the signal stops the process, as it would have
          process.off('SIGTSTP', stop)
          waking = setTimeout(goOn, NOT_STOPPED_MS)
          waking.unref()
          process.kill(process.pid, 'SIGTSTP')
        }
        on('SIGTSTP', stop)
        on('SIGCONT', goOn)
      }
      return remove
    },
  }
}
