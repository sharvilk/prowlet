// Standard output as a terminal that can be drawn on: its size, a timer that never keeps the process running, and a
// guard that gives the terminal back however the process ends.

import type { LiveTerminal } from '../core/ports.js'
import { quietWriter } from './terminalOutput.js'

const FALLBACK = { columns: 80, rows: 24 }
const STOPS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const

export function nodeLiveTerminal(): LiveTerminal {
  const write = quietWriter(process.stdout)
  return {
    tty: process.stdout.isTTY === true,
    size: () => ({
      columns: process.stdout.columns > 0 ? process.stdout.columns : FALLBACK.columns,
      rows: process.stdout.rows > 0 ? process.stdout.rows : FALLBACK.rows,
    }),
    write,
    every(ms, tick) {
      const timer = setInterval(tick, ms)
      timer.unref()
      process.stdout.on('resize', tick)
      return () => {
        clearInterval(timer)
        process.stdout.off('resize', tick)
      }
    },
    guard(restore) {
      const listeners: (readonly [string, () => void])[] = []
      const remove = (): void => {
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
      return remove
    },
  }
}
