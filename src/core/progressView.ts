// What a waiting command looks like at a terminal, as lines of text. Pure: the steps, the time and the width go in,
// lines come out, each at most one cell narrower than the terminal so that none wraps.
//
//     Setting up PRowlet · 8 steps
//
//       ✔   GitHub sign-in         signed in as @sam
//     (● ●) First look at GitHub   12 s, can take up to 90 s
//           Reading which pull requests ask for you.
//       ○   Owl in the menu bar

import { clip, widthOf, wrap } from './tui-render.js'

export type StepState = 'waiting' | 'running' | 'done' | 'failed'

export type Step = {
  id: string
  name: string
  state: StepState
  /** What was found, or why it failed. */
  result: string
  /** One quiet line shown while the step runs. */
  why: string
  /** The longest the step may take, when the code has such a limit. */
  maxMs: number | null
  startedAt: number
}

/** What a command that can be done next is called, and what to type for it. */
export type Next = readonly [label: string, command: string]

/** The owl's eyes while something runs: it looks left and right, and blinks. */
export const EYES = ['(● ●)', '(◐ ◐)', '(● ●)', '(◑ ◑)', '(● ●)', '(─ ─)'] as const
const EYES_PER_SECOND = 2.2
const SECONDS_AFTER_MS = 2000
const WHY_AFTER_MS = 2000
const MOST_AFTER_MS = 4000
const MOST_WORTH_SAYING_MS = 30_000

export const eyesAt = (ms: number): string =>
  EYES[Math.floor((ms / 1000) * EYES_PER_SECOND) % EYES.length] as string

export type Paint = Record<'green' | 'red' | 'dim' | 'bold', (text: string) => string>

const sgr =
  (code: number) =>
  (text: string): string =>
    text === '' ? '' : `\x1b[${code}m${text}\x1b[0m`
const same = (text: string): string => text

export const paint = (colour: boolean): Paint =>
  colour
    ? { green: sgr(32), red: sgr(31), dim: sgr(2), bold: sgr(1) }
    : { green: same, red: same, dim: same, bold: same }

const most = (ms: number): string =>
  ms >= 120_000 ? `${ms / 60_000} min` : `${Math.round(ms / 1000)} s`

const padded = (text: string, width: number): string =>
  text + ' '.repeat(Math.max(0, width - widthOf(text)))

/** Cells left of a step's name: the mark and the space around it. */
const NAME_AT = 8

function stepLines(step: Step, nameWidth: number, now: number, width: number, p: Paint): string[] {
  const name = clip(padded(step.name, nameWidth), width - NAME_AT)
  const room = width - NAME_AT - widthOf(name)
  const result = clip(step.result, room)
  if (step.state === 'done') return [`    ${p.green('✔')}   ${name}${result}`]
  if (step.state === 'failed') return [`    ${p.red('✖')}   ${name}${p.red(result)}`]
  if (step.state === 'waiting') return [`    ${p.dim(`○   ${name.trimEnd()}`)}`]
  const elapsed = Math.max(0, now - step.startedAt)
  const seconds = elapsed < SECONDS_AFTER_MS ? '' : `${Math.floor(elapsed / 1000)} s`
  const limit =
    elapsed >= MOST_AFTER_MS && step.maxMs !== null && step.maxMs >= MOST_WORTH_SAYING_MS
      ? `, can take up to ${most(step.maxMs)}`
      : ''
  const lines = [
    `  ${p.green(eyesAt(elapsed))} ${p.bold(name)}${p.dim(clip(seconds + limit, room))}`,
  ]
  if (step.why !== '' && elapsed >= WHY_AFTER_MS) {
    lines.push(`${' '.repeat(NAME_AT)}${p.dim(clip(step.why, width - NAME_AT))}`)
  }
  return lines
}

export const titleLines = (title: string, steps: number, columns: number, p: Paint): string[] => {
  const count = ` · ${steps} ${steps === 1 ? 'step' : 'steps'}`
  const shown = clip(title, columns - 3)
  return [`  ${p.bold(shown)}${p.dim(clip(count, columns - 3 - widthOf(shown)))}`, '']
}

/** The whole list: every step from the start, only the right side changing. */
export function listLines(
  title: string,
  steps: readonly Step[],
  now: number,
  columns: number,
  p: Paint,
): string[] {
  const nameWidth = Math.max(0, ...steps.map((s) => widthOf(s.name))) + 3
  return [
    ...titleLines(title, steps.length, columns, p),
    ...steps.flatMap((step) => stepLines(step, nameWidth, now, columns - 1, p)),
  ]
}

/** One finished step as a line of its own, for a terminal too small for the list. */
export function finishedLine(step: Step, columns: number, p: Paint): string {
  const mark = step.state === 'failed' ? p.red('✖') : p.green('✔')
  const text = step.result === '' ? step.name : `${step.name}: ${step.result}`
  return `  ${mark} ${clip(text, columns - 5)}`
}

/** A single waiting line with the eyes, where there is no list. */
export function waitingLine(text: string, elapsed: number, columns: number, p: Paint): string {
  return `  ${p.green(eyesAt(elapsed))} ${clip(text, columns - 9)}`
}

export function doneLines(
  title: string,
  seconds: number,
  next: readonly Next[],
  p: Paint,
): string[] {
  const lines = ['', `  ${p.green('(^ ^)')} ${p.bold(title)}${p.dim(` · ${seconds} s`)}`]
  const width = Math.max(0, ...next.map(([label]) => widthOf(label))) + 3
  if (next.length > 0) lines.push('')
  for (const [label, command] of next) {
    lines.push(`${' '.repeat(NAME_AT)}${p.dim(padded(label, width))}${command}`)
  }
  return lines
}

/** What went wrong, what to type, and what happened to the rest. Nothing here is cut: it wraps. */
export function helpLines(
  sentences: readonly string[],
  commands: readonly string[],
  rest: string,
  columns: number,
  p: Paint,
): string[] {
  const width = Math.max(20, columns - 10)
  const said = sentences.flatMap((sentence) => wrap(sentence, width))
  const lines = ['']
  said.forEach((line, i) =>
    lines.push(i === 0 ? `  ${p.red('(● ●)?')} ${line}` : `${' '.repeat(9)}${line}`),
  )
  if (said.length === 0) lines.push(`  ${p.red('(● ●)?')}`)
  for (const command of commands) lines.push(`${' '.repeat(10)}${p.bold(command)}`)
  if (rest !== '')
    lines.push('', ...wrap(rest, width).map((l) => `${' '.repeat(NAME_AT)}${p.dim(l)}`))
  return lines
}
