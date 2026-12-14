// `prowlet ask <owner/repo#N | link> "<question>"`: asks the background service a question about a pull request PRowlet
// has reviewed, waits for the answer and prints it. `--history` prints the pull request's questions and answers,
// oldest first; `--json` prints the record of the one question (or, with `--history`, a list of records).
//
//   prowlet ask ─ writes one `asked` row ─► the service's worker claims it ─► answers it ─► finishes the row
//        │                                                                                    │
//        └───────────────────── reads the row every second until it is finished ◄────────────┘
//
// Only the service answers. This command never starts `claude` and never reads GitHub: it checks the argument, the
// allow-list, that PRowlet has a review of the pull request and that a service of this version is running, then it
// writes the question and watches its row. While it waits, a terminal shows the stage and the seconds that have gone
// ("reading the diff ... 12 s") on one line that is rewritten; output that is not a terminal, and `--json`, show only
// the final result. The answer is printed once, whole, after the service has checked its sources and cleaned it.
//
// Exit codes (this command's own; `prowlet init` uses 3 for something else):
//   0    answered
//   1    failed or refused: any failure reason, not reviewed, an ask already pending, the service not running, the
//        service on another version, a question cancelled somewhere else
//   2    a usage mistake: a bad reference, a missing question, a repository not on the allow-list
//   3    still working: the wait (`ask_minutes` plus one minute) ran out; the question keeps running in the service
//   130  cancelled with Ctrl-C (129 and 143 for a closed terminal and `kill`): one conditional update of the row, which
//        the service sees within about two seconds and ends its `claude` run for
//
// `--json` record of one question:
//   { "id": 12, "state": "answered", "answer": "...", "sources": [ ... ], "cost_usd": 0.1, "model": "claude-opus-5-5",
//     "seconds": 12.3, "failure": null, "asked_at": "2026-12-02T17:00:00.000Z" }
// `failure` is the reason code (null unless the question failed), `cost_usd` is null when no run reported a cost (never
// 0), `sources` is null when there are none, and `answer` is plain text: show it as text, never as Markdown or HTML.

import { askFailureSentence, ASK_FAILURE_REASONS } from './askFailures.js'
import type { AskFailureReason } from './askFailures.js'
import { cleanQuestion } from './askRun.js'
import type { ChatTurn, TurnStage } from './chatTurns.js'
import type { CommandContext } from './commands.js'
import type { StopSignal } from './ports.js'
import { isRecord } from './jsonShape.js'
import { formatUsd } from './usage.js'
import { compareVersions } from './versionOrder.js'
import type { WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import { formatLocal } from './zonedTime.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  readPullRef,
  usage,
  withState,
} from './command-common.js'
import type { State } from './command-common.js'
import { stopCode } from './command-turn.js'

const SYNOPSIS =
  'ask <owner/repo#N | link> "<question>" [--json] | ask <owner/repo#N | link> --history [--json]'

/** The wait ran out; the question is still being answered. */
export const EXIT_STILL_WORKING = 3
/** How often the command looks at the row, and so how often the progress line moves. */
export const ASK_WATCH_MS = 1000
/** How long past `ask_minutes` the command waits, so the service's own timeout is the one that ends a question. */
export const ASK_WAIT_EXTRA_MS = 60_000

export const NOT_REVIEWED =
  'PRowlet has not reviewed this pull request yet, so there is nothing to answer from'
export const NOT_RUNNING = 'PRowlet is not running; start it with prowlet start'
export const SERVICE_OLDER = 'the background service is an older version; run prowlet restart'
export const SERVICE_DIFFERENT =
  'the background service is a different version; run prowlet restart'
export const busySentence = (label: string): string =>
  `an ask is already running for this pull request; wait for it or see prowlet ask ${label} --history`

const STAGE_LABEL: Record<TurnStage, string> = {
  gathering: 'gathering the pull request',
  reading: 'reading the diff',
  writing: 'writing the answer',
}

const DOOR_LABEL = {
  window: 'the window',
  terminal: 'the terminal',
  command: 'prowlet ask',
} as const

type Parsed = { ref: string; question: string | null; history: boolean; json: boolean }

function parse(args: readonly string[]): Parsed | null {
  let json = false
  let history = false
  const words: string[] = []
  for (const arg of args) {
    if (arg === '--json' && !json) json = true
    else if (arg === '--history' && !history) history = true
    else if (arg.startsWith('--')) return null
    else words.push(arg)
  }
  const [ref, ...rest] = words
  if (ref === undefined) return null
  if (history) return rest.length === 0 ? { ref, question: null, history, json } : null
  return rest.length === 0 ? null : { ref, question: rest.join(' '), history, json }
}

type StoredSource = Record<string, unknown> & { kind: string }

/** The sources a finished question stored, as the service wrote them; anything that does not read is left out. */
function readSources(text: string | null): StoredSource[] {
  if (text === null) return []
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((s): s is StoredSource => isRecord(s) && typeof s['kind'] === 'string')
  } catch {
    return []
  }
}

/** One question as `--json` prints it. */
export function turnRecord(turn: ChatTurn): Record<string, unknown> {
  const sources = readSources(turn.sources)
  return {
    id: turn.id,
    state: turn.state,
    answer: turn.answer,
    sources: sources.length === 0 ? null : sources,
    cost_usd: turn.costUsd,
    model: turn.model,
    seconds: turn.durationMs === null ? null : Number((turn.durationMs / 1000).toFixed(1)),
    failure: turn.failure,
    asked_at: new Date(turn.askedAt).toISOString(),
  }
}

function describeSource(source: StoredSource): string {
  const url = typeof source['url'] === 'string' ? `  ${source['url']}` : ''
  switch (source.kind) {
    case 'file':
      return `${String(source['path'])}:${String(source['line'])}${url}`
    case 'finding':
      return `finding ${String(source['id'])}`
    case 'comment':
      return `comment ${String(source['id'])}${url}`
    case 'review':
      return `PRowlet's review${url}`
    case 'check':
      return `the checks${url}`
    default:
      return source.kind
  }
}

/** What the figures of a finished question say, on one line. */
function describeFigures(turn: ChatTurn): string {
  const parts = [
    turn.costUsd === null ? 'cost not reported' : `${formatUsd(turn.costUsd)} API-equivalent`,
  ]
  if (turn.model !== null) parts.push(turn.model)
  if (turn.durationMs !== null) parts.push(`${Number((turn.durationMs / 1000).toFixed(1))} s`)
  return parts.join(' · ')
}

const isReason = (code: string | null): code is AskFailureReason =>
  code !== null && (ASK_FAILURE_REASONS as readonly string[]).includes(code)

/** The sentence for a failed question; a code this version does not know gets a plain one. */
function failureSentence(turn: ChatTurn, askMs: number): string {
  return isReason(turn.failure)
    ? askFailureSentence(turn.failure, { askMs })
    : 'PRowlet could not answer; ask again.'
}

const indent = (text: string, by: string): string[] =>
  text.split('\n').map((line) => (line === '' ? '' : `${by}${line}`))

function sourceLines(turn: ChatTurn, by: string): string[] {
  const sources = readSources(turn.sources)
  if (sources.length === 0) return []
  return ['', `${by}sources:`, ...sources.map((s, i) => `${by}  ${i + 1}. ${describeSource(s)}`)]
}

/** The answer of one finished question, for a person at a terminal. */
function answerText(turn: ChatTurn): string {
  const lines = [turn.answer ?? '', ...sourceLines(turn, ''), '', describeFigures(turn)]
  return `${lines.join('\n')}\n`
}

function historyEntry(turn: ChatTurn, zone: string, askMs: number): string[] {
  const state =
    turn.state === 'answered'
      ? 'answered'
      : turn.state === 'failed'
        ? 'failed'
        : turn.state === 'cancelled'
          ? 'cancelled'
          : turn.state === 'running'
            ? `still working (${STAGE_LABEL[turn.stage ?? 'gathering']})`
            : 'waiting for the service'
  const head = `#${turn.id}  ${formatLocal(turn.askedAt, zone)}  asked from ${DOOR_LABEL[turn.askedFrom]}  ·  ${state}`
  const lines = [head, ...indent(`Q: ${turn.question}`, '  ')]
  if (turn.state === 'answered') {
    lines.push(...indent(`A: ${turn.answer ?? ''}`, '  '), ...sourceLines(turn, '  '))
    lines.push('', `  ${describeFigures(turn)}`)
  } else if (turn.state === 'failed') {
    lines.push(`  ${failureSentence(turn, askMs)}`)
  }
  return lines
}

/** Every question of the pull request, oldest first. */
function allTurns(store: WatchStore, repo: string, number: number): ChatTurn[] {
  const found: ChatTurn[] = []
  let before: number | null = null
  for (let page = 0; page < 200; page += 1) {
    const got = store.listTurns(repo, number, before, 12)
    found.push(...got.turns)
    if (!got.truncated || got.before === null) break
    before = got.before
  }
  return found.reverse()
}

/** Where the service stands, as the sentence that refuses the question; null when one of this version is running. */
async function serviceRefusal({ store, context }: State): Promise<string | null> {
  const held = await context.ports.app.lock.inspect()
  if (!held.held) return NOT_RUNNING
  const theirs = store.getState().startedWith?.version ?? null
  const own = context.ports.setup.version
  if (theirs === own) return null
  // A service that recorded nothing is one from before it recorded its version.
  if (theirs === null) return SERVICE_OLDER
  const order = compareVersions(theirs, own)
  return order !== null && order < 0 ? SERVICE_OLDER : SERVICE_DIFFERENT
}

export async function askCommand(context: CommandContext): Promise<number> {
  const parsed = parse(context.args)
  if (parsed === null) return usage(context, SYNOPSIS)
  const ref = readPullRef(context, parsed.ref, SYNOPSIS)
  if (ref === null) return EXIT_USAGE
  return withState(context, (state) => ask(state, parsed, ref))
}

async function ask(
  state: State,
  parsed: Parsed,
  ref: { repo: string; number: number },
): Promise<number> {
  const { config, store, context } = state
  const { clock, sleeper, signals, setup } = context.ports
  const label = `${ref.repo}#${ref.number}`
  const say = (text: string): void => context.io.out(text)
  const refuse = (sentence: string): number => {
    context.io.err(`prowlet: ${sentence}\n`)
    return EXIT_FAILED
  }
  if (!resolveRepo(config.watch, ref.repo).allowed) {
    context.io.err(
      `prowlet: ${ref.repo} is not on the allow-list; add it under [repos] in config.toml first\n`,
    )
    return EXIT_USAGE
  }

  if (parsed.history) {
    const turns = allTurns(store, ref.repo, ref.number)
    if (parsed.json) {
      say(`${JSON.stringify(turns.map(turnRecord))}\n`)
      return EXIT_OK
    }
    if (turns.length === 0) {
      say(`no questions have been asked about ${label} yet\n`)
      return EXIT_OK
    }
    const zone = config.schedule.timeZone
    const out = [`${label}  ${turns.length} ${turns.length === 1 ? 'question' : 'questions'}`]
    for (const turn of turns) out.push('', ...historyEntry(turn, zone, config.timeouts.askMs))
    say(`${out.join('\n')}\n`)
    return EXIT_OK
  }

  const record = store.getLatestReviewRecord(ref.repo, ref.number)
  if (record === null) return refuse(NOT_REVIEWED)
  const refusal = await serviceRefusal(state)
  if (refusal !== null) return refuse(refusal)
  const question = cleanQuestion(parsed.question ?? '').trim()
  if (question === '') return usage(context, SYNOPSIS)

  const startedAt = clock.now()
  const id = store.enqueueTurn({
    repo: ref.repo,
    number: ref.number,
    headSha: record.headSha,
    question,
    askedFrom: 'command',
    askedAt: startedAt,
  })
  if (id === null) return refuse(busySentence(label))

  // Ctrl-C (and `kill`, and a closed terminal) cancels the question and ends the wait.
  const stop = new AbortController()
  let received: StopSignal | null = null
  const unsubscribe = signals.subscribe((signal) => {
    received ??= signal
    stop.abort()
  })
  const live = setup.terminal.interactive && !parsed.json
  let lineShown = false
  const progress = (text: string): void => {
    if (!live) return
    say(`\r\x1b[K${text}`)
    lineShown = true
  }
  const clearLine = (): void => {
    if (lineShown) say('\r\x1b[K')
    lineShown = false
  }
  const deadline = startedAt + config.timeouts.askMs + ASK_WAIT_EXTRA_MS
  const askMs = config.timeouts.askMs

  const present = (turn: ChatTurn): number => {
    if (turn.state === 'answered') {
      say(parsed.json ? `${JSON.stringify(turnRecord(turn))}\n` : answerText(turn))
      return EXIT_OK
    }
    if (parsed.json) say(`${JSON.stringify(turnRecord(turn))}\n`)
    return refuse(turn.state === 'cancelled' ? 'cancelled' : failureSentence(turn, askMs))
  }

  try {
    for (;;) {
      const turn: ChatTurn | undefined = store.listTurns(ref.repo, ref.number, id + 1, 1).turns[0]
      if (turn === undefined || turn.id !== id) {
        clearLine()
        return refuse('the question is no longer in the state database')
      }
      if (turn.state === 'answered' || turn.state === 'failed' || turn.state === 'cancelled') {
        clearLine()
        return present(turn)
      }
      if (clock.now() >= deadline) {
        clearLine()
        say(
          `still working; the question keeps running in the background service: see it with prowlet ask ${label} --history\n`,
        )
        return EXIT_STILL_WORKING
      }
      const seconds = Math.max(0, Math.floor((clock.now() - startedAt) / 1000))
      const stage =
        turn.state === 'asked' ? 'waiting for the service' : STAGE_LABEL[turn.stage ?? 'gathering']
      progress(`${stage} ... ${seconds} s`)
      await sleeper.sleep(ASK_WATCH_MS, stop.signal)
      if (stop.signal.aborted) {
        store.requestTurnCancel(ref.repo, ref.number, clock.now())
        clearLine()
        say('cancelled\n')
        return stopCode(received ?? 'SIGINT')
      }
    }
  } finally {
    unsubscribe()
  }
}
