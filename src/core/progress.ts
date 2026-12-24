// How a command that waits says where it is. A command reports its steps here and prints its lines through here, and
// never looks at the terminal itself.
//
//                      ┌─ plain: a pipe, `--plain`, `--json`, NO_COLOR, TERM=dumb ─► every line is printed as it is
//   command ─► Progress┤                                                            said; steps are not drawn
//                      └─ live: a terminal ─► the list of steps, rewritten in place (progressView.ts); lines said
//                                             while it runs are held and follow it; lines that only say what is
//                                             being waited for are dropped, since the list says it
//
// The terminal is given back on every way out: `finish`, `dispose`, the process exiting (a thrown error too) and,
// unless the command handles stop requests itself, Ctrl-C, `kill` and a closed terminal, after which the process ends
// by that same signal. The timer behind the moving eyes never keeps the process running.

import type { Io } from './commands.js'
import type { Clock, LiveTerminal, SetupPorts } from './ports.js'
import {
  doneLines,
  finishedLine,
  helpLines,
  listLines,
  paint,
  titleLines,
  waitingLine,
} from './progressView.js'
import type { Next, Step } from './progressView.js'
import { widthOf } from './tui-render.js'
import { cleanText } from './views.js'

export type StepSpec = { id: string; name: string; why?: string; maxMs?: number }

/** How a command ends: what is said when it went well, and what is said beside the commands to type when not. */
export type Ending = {
  title?: string
  next?: readonly Next[]
  /** What happened to the rest. */
  rest?: string
  /** The command to run again once the listed ones are done. */
  again?: string
}

export type Progress = {
  readonly live: boolean
  /** A line a script reads; on a terminal it follows the list. */
  line(text: string): void
  /** A line that only tells what is being done or was found: the list shows it on a terminal. */
  chatter(text: string): void
  /** A line for standard error; on a terminal a failed command shows it beside what to type. */
  error(text: string): void
  begin(title: string, steps: readonly StepSpec[]): void
  start(id: string, more?: { why?: string; maxMs?: number }): void
  done(id: string, result: string): void
  failed(id: string, reason: string): void
  /** Takes the list off the screen so that a question can be asked; the next step draws it again. */
  pause(): void
  /** One waiting line with the eyes, before there is a list or instead of one. */
  waiting(text: string): void
  clear(): void
  /** Ends the list; a code other than 0 marks the running step as failed and says what to do. */
  finish(code: number, ending?: Ending): void
  /** Gives the terminal back; harmless after `finish`. */
  dispose(): void
}

/** How often the drawing is looked at again; it is written only when it changed. */
export const REDRAW_MS = 150
/** A narrower terminal gets one line for each finished step instead of the list. */
export const MIN_COLUMNS = 60
const RESULT_MAX = 200

/** The cells a drawn line takes: its colour sequences (an escape, then up to an `m`) take none. */
const shownWidth = (line: string): number =>
  widthOf(
    line
      .split('\x1b')
      .map((part, i) => (i === 0 ? part : part.slice(part.indexOf('m') + 1)))
      .join(''),
  )

const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'
const CLEAR_BELOW = '\x1b[J'
const up = (lines: number): string => (lines > 0 ? `\x1b[${lines}A` : '')

/** A terminal shows the list only where it can move and colour. */
export function wantsLive(
  terminal: LiveTerminal | undefined,
  env: SetupPorts['env'],
  plain: boolean,
): terminal is LiveTerminal {
  return (
    !plain && terminal?.tty === true && env['TERM'] !== 'dumb' && (env['NO_COLOR'] ?? '') === ''
  )
}

/** `--plain` taken off the arguments. */
export function takePlain(args: readonly string[]): { plain: boolean; args: string[] } {
  return { plain: args.includes('--plain'), args: args.filter((a) => a !== '--plain') }
}

/** The commands a sentence names between backticks, the ones a person can type. */
export function commandsIn(sentences: readonly string[]): string[] {
  const found = sentences.flatMap((s) =>
    [...s.matchAll(/`((?:prowlet|gh|claude|launchctl|loginctl|systemctl|kill|mv) [^`]*)`/g)].map(
      (m) => m[1] as string,
    ),
  )
  return [...new Set(found)]
}

/** The first part of a failure sentence, for the failed step's own line. */
export const shortReason = (sentence: string): string =>
  sentence.replace(/^(prowlet: )?((GitHub|Claude|git): )?/, '').split(/; |\. /)[0] ?? ''

type Options = {
  io: Io
  clock: Clock
  env: SetupPorts['env']
  terminal: LiveTerminal | undefined
  plain: boolean
  /** The command catches Ctrl-C and `kill` itself, so the drawing must not end the process on them. */
  ownsSignals?: boolean
}

export function progress(options: Options): Progress {
  const { io, terminal } = options
  if (!wantsLive(terminal, options.env, options.plain)) return plainProgress(io)
  return liveProgress(options, terminal)
}

function plainProgress(io: Io): Progress {
  const out = (text: string): void => io.out(`${text}\n`)
  const nothing = (): void => undefined
  return {
    live: false,
    line: out,
    chatter: out,
    error: (text) => io.err(`${text}\n`),
    begin: nothing,
    start: nothing,
    done: nothing,
    failed: nothing,
    pause: nothing,
    waiting: nothing,
    clear: nothing,
    finish: nothing,
    dispose: nothing,
  }
}

function liveProgress(options: Options, terminal: LiveTerminal): Progress {
  const { io, clock } = options
  const p = paint(true)
  let title = ''
  let steps: Step[] = []
  let open = false
  /** The list does not fit: each step is printed once, when it ends. */
  let small = false
  let printed = new Set<string>()
  let waiting: { text: string; since: number } | null = null
  let began = 0
  const held: { to: 'out' | 'err'; text: string }[] = []
  /** The lines on the screen that the next drawing replaces. */
  let drawn: string[] = []
  let release: (() => void) | null = null

  const clean = (text: string): string => cleanText(text, RESULT_MAX)

  /** Rows the drawn lines take now: a narrower window wraps what was written for a wider one. */
  const rowsTaken = (columns: number): number =>
    drawn.reduce((sum, line) => sum + Math.max(1, Math.ceil(shownWidth(line) / columns)), 0)

  /** Back to the first drawn line, when the screen still holds it. */
  const back = (): string | null => {
    const { columns, rows } = terminal.size()
    const taken = rowsTaken(columns)
    return taken < rows ? `\r${up(taken)}` : null
  }

  const replace = (lines: readonly string[]): void => {
    const to = back() ?? ''
    terminal.write(`${to}${CLEAR_BELOW}${lines.map((l) => `${l}\n`).join('')}`)
    drawn = [...lines]
  }

  const fits = (): boolean => {
    const { columns, rows } = terminal.size()
    return columns >= MIN_COLUMNS && rows >= steps.length + 4
  }

  const printFinished = (): void => {
    const { columns } = terminal.size()
    for (const step of steps) {
      if ((step.state !== 'done' && step.state !== 'failed') || printed.has(step.id)) continue
      printed.add(step.id)
      terminal.write(`${finishedLine(step, columns, p)}\n`)
    }
  }

  const goSmall = (): void => {
    small = true
    const to = drawn.length === 0 ? null : back()
    if (to !== null) terminal.write(`${to}${CLEAR_BELOW}`)
    // lines that have scrolled out of reach stay as they are, and are not printed again
    else if (drawn.length > 0) {
      for (const s of steps) if (s.state === 'done' || s.state === 'failed') printed.add(s.id)
    }
    if (to !== null || drawn.length === 0) {
      terminal.write(`${titleLines(title, steps.length, terminal.size().columns, p).join('\n')}\n`)
    }
    drawn = []
  }

  const draw = (): void => {
    const now = clock.now()
    const { columns } = terminal.size()
    let lines: string[]
    if (waiting !== null) {
      lines = [waitingLine(waiting.text, now - waiting.since, columns, p)]
    } else if (!open) return
    else {
      if (!small && !fits()) goSmall()
      if (small) return printFinished()
      lines = listLines(title, steps, now, columns, p)
    }
    if (lines.join('\n') !== drawn.join('\n')) replace(lines)
  }

  const flush = (): void => {
    for (const { to, text } of held.splice(0)) io[to](`${text}\n`)
  }

  const letGo = (): void => {
    release?.()
    release = null
  }

  const hold = (): void => {
    if (release !== null) return
    terminal.write(HIDE_CURSOR)
    const stopTimer = terminal.every(REDRAW_MS, draw)
    const unguard = terminal.guard(
      () => {
        end()
        flush()
      },
      { signals: options.ownsSignals !== true },
    )
    release = () => {
      stopTimer()
      unguard()
      terminal.write(SHOW_CURSOR)
    }
  }

  /** The list as it stands, left on the screen; a step that had not ended is shown as not done. */
  const end = (): void => {
    if (waiting !== null) clear()
    if (open) {
      for (const step of steps) if (step.state === 'running') step.state = 'waiting'
      draw()
      open = false
    }
    drawn = []
    letGo()
  }

  const clear = (): void => {
    if (waiting === null) return
    waiting = null
    const to = back()
    if (to !== null) terminal.write(`${to}${CLEAR_BELOW}`)
    drawn = []
    letGo()
  }

  const change = (id: string, to: (step: Step) => void): void => {
    const step = steps.find((s) => s.id === id)
    if (step === undefined || !open) return
    to(step)
    hold()
    draw()
  }

  const say = (to: 'out' | 'err', text: string): void => {
    if (open) held.push({ to, text })
    else io[to](`${text}\n`)
  }

  return {
    live: true,
    line: (text) => say('out', text),
    chatter: () => undefined,
    error: (text) => say('err', text),
    begin(name, specs) {
      clear()
      title = name
      steps = specs.map((s) => ({
        id: s.id,
        name: s.name,
        why: s.why ?? '',
        maxMs: s.maxMs ?? null,
        state: 'waiting',
        result: '',
        startedAt: 0,
      }))
      open = true
      small = false
      printed = new Set()
      began = clock.now()
      hold()
      draw()
    },
    start: (id, more = {}) =>
      change(id, (step) => {
        if (step.state !== 'running') step.startedAt = clock.now()
        step.state = 'running'
        step.why = more.why ?? step.why
        step.maxMs = more.maxMs ?? step.maxMs
      }),
    done: (id, result) =>
      change(id, (step) => {
        step.state = 'done'
        step.result = clean(result)
      }),
    failed: (id, reason) =>
      change(id, (step) => {
        step.state = 'failed'
        step.result = clean(reason)
      }),
    pause() {
      if (!open) return
      const to = back()
      if (!small && to !== null) terminal.write(`${to}${CLEAR_BELOW}`)
      drawn = []
      letGo()
      flush()
    },
    waiting(text) {
      waiting = { text, since: waiting?.since ?? clock.now() }
      hold()
      draw()
    },
    clear,
    finish(code, ending = {}) {
      if (!open) return
      const errors = code === 0 ? [] : held.filter((h) => h.to === 'err').map((h) => h.text)
      if (code !== 0) {
        const reason = shortReason(errors[0] ?? '')
        for (const step of steps) {
          if (step.state !== 'running') continue
          step.state = 'failed'
          step.result = clean(reason)
        }
        held.splice(0, held.length, ...held.filter((h) => h.to === 'out'))
      }
      end()
      if (held.length > 0) io.out('\n')
      flush()
      const { columns } = terminal.size()
      if (code !== 0) {
        const sentences = errors.map((e) => e.replace(/^prowlet: /, ''))
        const commands = commandsIn(sentences)
        if (ending.again !== undefined && !commands.includes(ending.again)) {
          commands.push(ending.again)
        }
        io.err(`${helpLines(sentences, commands, ending.rest ?? '', columns, p).join('\n')}\n`)
      } else if (ending.title !== undefined) {
        const seconds = Math.round((clock.now() - began) / 1000)
        io.out(`${doneLines(ending.title, seconds, ending.next ?? [], p).join('\n')}\n`)
      }
    },
    dispose() {
      end()
      flush()
    },
  }
}
