// A terminal in memory: it follows the few control sequences the drawing uses, so a test reads the screen as a person
// would, and the timers and guards it hands out can be counted.

import type { LiveTerminal } from '../src/core/ports.js'

export type FakeLive = LiveTerminal & {
  /** The screen's text, one string for each line, without colours. */
  text(): string
  /** Everything written, control sequences and all. */
  raw: string[]
  cursorShown(): boolean
  timers: Set<() => void>
  guards: Set<() => void>
  /** What Ctrl-Z and coming back call, while a guard asks for them. */
  jobs: Set<{ suspend(): void; resume(): void }>
  /** Runs every timer once. */
  tick(): void
  resize(columns: number, rows: number): void
  /** Whether the process is in the terminal's foreground, and how often that was asked. */
  inFront: boolean
  asks: number
}

export function fakeLive(columns = 80, rows = 40, tty = true, errorTty = true): FakeLive {
  const lines: string[] = ['']
  let row = 0
  let col = 0
  let shown = true
  let size = { columns, rows }
  const raw: string[] = []
  const timers = new Set<() => void>()
  const guards = new Set<() => void>()
  const jobs = new Set<{ suspend(): void; resume(): void }>()

  const write = (text: string): void => {
    raw.push(text)
    const tokens = text.split('\x1b').flatMap((part, i) => {
      const sequence = i === 0 ? '' : (/^\[\??[0-9;]*[A-Za-z]/.exec(part)?.[0] ?? '')
      const rest = part.slice(sequence.length).match(/\r|\n|[^\r\n]+/g) ?? []
      return i === 0 ? rest : [`\x1b${sequence}`, ...rest]
    })
    for (const token of tokens) {
      if (token === '\n') {
        row += 1
        col = 0
        if (row === lines.length) lines.push('')
      } else if (token === '\r') col = 0
      else if (token === '\x1b[?25l') shown = false
      else if (token === '\x1b[?25h') shown = true
      else if (token.endsWith('A') && token.startsWith('\x1b[')) {
        row = Math.max(0, row - Number(token.slice(2, -1)))
      } else if (token === '\x1b[J' || token === '\x1b[K') {
        lines[row] = (lines[row] as string).slice(0, col)
        if (token === '\x1b[J') lines.length = row + 1
      } else if (!token.startsWith('\x1b')) {
        const line = lines[row] as string
        lines[row] = line.slice(0, col).padEnd(col) + token + line.slice(col + token.length)
        col += token.length
      }
    }
  }

  const terminal: FakeLive = {
    inFront: true,
    asks: 0,
    foreground() {
      terminal.asks += 1
      return terminal.inFront
    },
    tty,
    errorTty,
    size: () => size,
    write,
    raw,
    every(_ms, tick) {
      timers.add(tick)
      return () => void timers.delete(tick)
    },
    guard(restore, job) {
      guards.add(restore)
      if (job !== undefined) jobs.add(job)
      return () => {
        guards.delete(restore)
        if (job !== undefined) jobs.delete(job)
      }
    },
    text: () => lines.join('\n'),
    cursorShown: () => shown,
    timers,
    guards,
    jobs,
    tick: () => [...timers].forEach((run) => run()),
    resize(c, r) {
      size = { columns: c, rows: r }
    },
  }
  return terminal
}
