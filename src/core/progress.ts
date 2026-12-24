// How a command that waits says where it is. A command reports its steps here and prints its lines through here, and
// never looks at the terminal itself.
//
//                      ┌─ plain: a pipe, `--plain`, `--json`, NO_COLOR, TERM=dumb ─► every line is printed as it is
//   command ─► Progress┤                                                            said; steps are not drawn
//                      └─ live: a terminal ─► the list of steps, rewritten in place (progressView.ts); lines said
//                                             while it runs are held and follow it; lines that only say what is
//                                             being waited for are dropped, since the list says it
//
// The terminal is given back on every way out: `end`, `dispose`, the process exiting (a thrown error too) and,
// while the command does not listen for them itself, Ctrl-C, `kill` and a closed terminal, after which the process
// ends by that same signal. A stop from the keyboard (Ctrl-Z) takes the drawing off, and coming back to the
// foreground draws it anew; a command continued in the background (`bg`) draws nothing until then.
// The timer behind the moving eyes never keeps the process running.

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
  /**
   * A line for standard error; on a terminal a failed command shows it beside what to type, in the words of `shown`
   * when given (null: not shown there). A `text` of null is said at a terminal only.
   */
  error(text: string | null, shown?: string | null): void
  begin(title: string, steps: readonly StepSpec[]): void
  start(id: string, more?: { why?: string; maxMs?: number }): void
  done(id: string, result: string): void
  failed(id: string, reason: string): void
  /** Takes the list off the screen so that a question can be asked; the next step draws it again. */
  pause(): void
  /** One waiting line with the eyes, before there is a list or instead of one; `seconds` adds how long it has been. */
  waiting(text: string, more?: { seconds?: boolean }): void
  clear(): void
  /** Ends the list; a code other than 0 marks the running step as failed and says what to do. */
  end(code: number, ending?: Ending): void
  /** Gives the terminal back; harmless after `end`. */
  dispose(): void
}

/** How often the drawing is looked at again; it is written only when it changed. */
export const REDRAW_MS = 150
/** A narrower terminal gets one line for each finished step instead of the list. */
export const MIN_COLUMNS = 60
/** How often a command in the background looks whether it is in the foreground again. */
const FOREGROUND_LOOK_MS = 1_000
const RESULT_MAX = 200
const SENTENCE_MAX = 2000

/** Stands for the home folder while a text is cleaned: the cleaning would take out a `~` path as well. */
const HOME_STAND_IN = '\u2302'

/** The home folder, written out or as `~`, taken out of a text before it is cleaned, so its paths are shown with `~`. */
function withoutHome(text: string, home: string): string {
  const tildes = text.replace(/(^|[\s`'"(=])~(?=\/)/g, `$1${HOME_STAND_IN}`)
  if (home === '' || home === '/') return tildes
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return tildes.replace(new RegExp(`${escaped}(?![\\w-]|\\.\\w)`, 'g'), HOME_STAND_IN)
}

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

/** A terminal shows the list only where it can move and colour, and no build system says it is one. */
export function wantsLive(
  terminal: LiveTerminal | undefined,
  env: SetupPorts['env'],
  plain: boolean,
): terminal is LiveTerminal {
  const ci = (env['CI'] ?? '').toLowerCase()
  return (
    !plain &&
    terminal?.tty === true &&
    env['TERM'] !== 'dumb' &&
    (env['NO_COLOR'] ?? '') === '' &&
    (ci === '' || ci === 'false')
  )
}

/** `--plain` taken off the arguments. */
export function takePlain(args: readonly string[]): { plain: boolean; args: string[] } {
  return { plain: args.includes('--plain'), args: args.filter((a) => a !== '--plain') }
}

/** The commands a sentence names between backticks, the ones a person can type. */
export function commandsIn(sentences: readonly string[]): string[] {
  const found = sentences.flatMap((s) =>
    [...s.matchAll(/`((?:prowlet|gh|claude) [^`]*)`/g)].map((m) => m[1] as string),
  )
  return [...new Set(found)]
}

/** The first part of a failure sentence, for the failed step's own line. */
export const shortReason = (sentence: string): string =>
  (sentence.replace(/^(prowlet: )?((GitHub|Claude|git): )?/, '').split(/; |\. /)[0] ?? '').replace(
    /\.$/,
    '',
  )

type Options = {
  io: Io
  clock: Clock
  env: SetupPorts['env']
  terminal: LiveTerminal | undefined
  plain: boolean
  /** The home folder, shown as `~`. */
  home?: string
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
    error: (text) => {
      if (text !== null) io.err(`${text}\n`)
    },
    begin: nothing,
    start: nothing,
    done: nothing,
    failed: nothing,
    pause: nothing,
    waiting: nothing,
    clear: nothing,
    end: nothing,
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
  let waiting: { text: string; since: number; seconds: boolean } | null = null
  let began = 0
  const held: { to: 'out' | 'err'; text: string | null; shown?: string | null }[] = []
  /** The lines on the screen that the next drawing replaces. */
  let drawn: string[] = []
  let release: (() => void) | null = null
  /** Why nothing is drawn: a stop from the keyboard is under way, or the process went on in the background. */
  let quiet: 'no' | 'stopped' | 'background' = 'no'
  let lookedAt = 0

  const clean = (text: string, max = RESULT_MAX): string =>
    cleanText(withoutHome(text, options.home ?? ''), max)
      .split(HOME_STAND_IN)
      .join('~')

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

  /** Takes off what is drawn, if the screen still holds it. */
  const wipe = (): void => {
    const to = back()
    if (to !== null && drawn.length > 0) terminal.write(`${to}${CLEAR_BELOW}`)
    drawn = []
  }

  const draw = (): void => {
    if (quiet === 'stopped') return
    const now = clock.now()
    if (quiet === 'background') {
      if (now - lookedAt < FOREGROUND_LOOK_MS) return
      lookedAt = now
      if (!terminal.foreground()) return
      quiet = 'no'
      terminal.write(HIDE_CURSOR)
    }
    const { columns } = terminal.size()
    let lines: string[]
    if (waiting !== null) {
      const elapsed = now - waiting.since
      const spent = waiting.seconds && elapsed >= 2000 ? ` · ${Math.floor(elapsed / 1000)} s` : ''
      lines = [waitingLine(`${waiting.text}${spent}`, elapsed, columns, p)]
    } else if (!open) return
    else {
      if (!small && !fits()) goSmall()
      if (small) return printFinished()
      lines = listLines(title, steps, now, columns, p)
    }
    if (lines.join('\n') !== drawn.join('\n')) replace(lines)
  }

  const flush = (): void => {
    for (const { to, text, shown } of held.splice(0)) {
      // a terminal gets the words meant for a person; a file gets the script's
      const said = to === 'err' && terminal.errorTty && typeof shown === 'string' ? shown : text
      if (said !== null) io[to](`${said}\n`)
    }
  }

  const letGo = (): void => {
    release?.()
    release = null
  }

  const hold = (): void => {
    if (release !== null) return
    if (quiet === 'no') terminal.write(HIDE_CURSOR)
    const stopTimer = terminal.every(REDRAW_MS, draw)
    const unguard = terminal.guard(
      () => {
        settle()
        flush()
      },
      { suspend, resume },
    )
    release = () => {
      stopTimer()
      unguard()
      // nothing is left that would tell of going on, so what comes next is drawn
      if (quiet === 'stopped') quiet = 'no'
      terminal.write(SHOW_CURSOR)
    }
  }

  /** For a stop from the keyboard: what is drawn is taken off and the cursor shown, so the shell gets a clean screen. */
  const suspend = (): void => {
    wipe()
    quiet = 'stopped'
    terminal.write(SHOW_CURSOR)
  }

  /**
   * The process goes on. In the foreground everything is drawn anew, below what the shell has written since; in the
   * background the screen is the shell's, so nothing is taken off or drawn until a later look finds the foreground.
   */
  const resume = (): void => {
    if (!terminal.foreground()) {
      quiet = 'background'
      lookedAt = clock.now()
      drawn = []
      terminal.write(SHOW_CURSOR)
    } else if (quiet !== 'no') {
      quiet = 'no'
      terminal.write(HIDE_CURSOR)
      drawn = []
      draw()
    }
  }

  /** The list as it stands, left on the screen; a step that had not ended is shown as not done. */
  const settle = (): void => {
    if (waiting !== null) clear()
    // the last list is what the command leaves behind, so it is written wherever the process is
    quiet = 'no'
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
    wipe()
    letGo()
  }

  const change = (id: string, to: (step: Step) => void): void => {
    const step = steps.find((s) => s.id === id)
    if (step === undefined || !open) return
    to(step)
    hold()
    draw()
  }

  const say = (to: 'out' | 'err', text: string | null, shown?: string | null): void => {
    if (open) held.push({ to, text, ...(shown === undefined ? {} : { shown }) })
    else if (text !== null) io[to](`${text}\n`)
  }

  return {
    live: true,
    line: (text) => say('out', text),
    chatter: () => undefined,
    error: (text, shown) => say('err', text, shown),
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
      if (!small) wipe()
      drawn = []
      letGo()
      flush()
    },
    waiting(text, more = {}) {
      waiting = {
        text: clean(text),
        since: waiting?.since ?? clock.now(),
        seconds: more.seconds === true,
      }
      hold()
      draw()
    },
    clear,
    end(code, ending = {}) {
      if (!open) return
      const failures = code === 0 ? [] : held.filter((h) => h.to === 'err')
      const raw = failures
        .map((h) => (h.shown === undefined ? h.text : h.shown))
        .filter((text): text is string => text !== null)
        .map((text) => text.replace(/^prowlet: /, ''))
      const sentences = raw.map((text) => clean(text, SENTENCE_MAX))
      if (code !== 0) {
        // cleaned once only: cleaning a shown `~` path again would take it out
        const reason = shortReason(raw[0] ?? '')
        for (const step of steps) {
          if (step.state !== 'running') continue
          step.state = 'failed'
          step.result = clean(reason)
        }
        held.splice(0, held.length, ...held.filter((h) => h.to === 'out'))
      }
      settle()
      if (held.length > 0) io.out('\n')
      flush()
      const { columns } = terminal.size()
      if (code !== 0) {
        const commands = commandsIn(sentences)
        if (ending.again !== undefined && !commands.includes(ending.again)) {
          commands.push(ending.again)
        }
        // nothing is drawn on a standard error that is not a terminal: it gets the plain lines a script gets
        if (!terminal.errorTty) {
          for (const h of failures) if (h.text !== null) io.err(`${h.text}\n`)
        }
        const help = helpLines(
          sentences,
          commands,
          clean(ending.rest ?? '', SENTENCE_MAX),
          columns,
          p,
        )
        io[terminal.errorTty ? 'err' : 'out'](`${help.join('\n')}\n`)
      } else if (ending.title !== undefined) {
        const seconds = Math.round((clock.now() - began) / 1000)
        io.out(`${doneLines(ending.title, seconds, ending.next ?? [], p).join('\n')}\n`)
      }
    },
    dispose() {
      settle()
      flush()
    },
  }
}
