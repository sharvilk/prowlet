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
//   1    failed or refused: any failure reason, not reviewed, an ask already pending, the service not running (or a
//        one-off command such as `run --once` holds the lock instead), the service on another version, a question
//        cancelled somewhere else, a question that is no longer in the state database
//   2    a usage mistake: a bad reference, a missing question, a repository not on the allow-list
//   3    still working: the wait (`ask_minutes` plus one minute) ran out; the question keeps running in the service
//   130  cancelled with Ctrl-C (129 and 143 for a closed terminal and `kill`): one conditional update of this question's
//        row (by its id), which the service sees within about two seconds and ends its `claude` run for. A question that
//        finished before the signal landed prints its own result and exit code instead.
//
// With `--json`, standard output carries only records: exit 3 and a cancel print the row as it stands (its state says
// `asked`, `running` or `cancelled`), and the sentence goes to standard error.
//
// `--json` record of one question (ten fields):
//   { "id": 12, "state": "answered", "answer": "...", "sources": [ ... ], "cost_usd": 0.1, "model": "claude-opus-5-5",
//     "seconds": 12.3, "failure": null, "notes": [ { "kind": "no_source" } ], "asked_at": "2026-12-02T17:00:00.000Z" }
// `failure` is the reason code (null unless the question failed), `cost_usd` is null when no run reported a cost (never
// 0), `sources` is null when there are none, `notes` is a list (empty when none) of { kind } objects from a closed
// list (`sources_dropped` with `count`, `no_source`, `answer_cut`, `left_out`, `limit_lifts` with `lifts_at`), and
// `answer` is plain text: show it as text, never as Markdown or HTML.

import { askFailureSentence, ASK_FAILURE_REASONS } from './askFailures.js'
import type { AskFailureReason } from './askFailures.js'
import { withoutCarriageReturns } from './askAnswer.js'
import {
  absoluteLocal,
  limitLiftsAt,
  limitWaited,
  noteRecord,
  noteSentence,
  readNotes,
} from './askNotes.js'
import { cleanQuestion } from './askRun.js'
import { ASK_TURNS_SHOWN } from './chatTurns.js'
import type { ChatTurn, TurnStage, TurnState } from './chatTurns.js'
import type { CommandContext } from './commands.js'
import { isRecord } from './jsonShape.js'
import { lockHolderKind } from './service.js'
import { formatUsd } from './usage.js'
import { cleanText, plainTitle } from './views.js'
import { compareVersions, isVersion } from './versionOrder.js'
import type { WatchStore } from './watch-ports.js'
import { resolveRepo } from './watch-scope.js'
import { formatLocal } from './zonedTime.js'
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_USAGE,
  readPullRef,
  stopCode,
  usage,
  withState,
} from './command-common.js'
import type { State } from './command-common.js'
import type { StopSignal } from './ports.js'

const SYNOPSIS =
  'ask <owner/repo#N | link> "<question>" [--json] | ask <owner/repo#N | link> --history [--json]'

/** The wait ran out; the question is still being answered. */
export const EXIT_STILL_WORKING = 3
/** How often the command looks at the row, and so how often the progress line moves. */
export const ASK_WATCH_MS = 1000
/** How long past `ask_minutes` the command waits, so the service's own timeout is the one that ends a question. */
export const ASK_WAIT_EXTRA_MS = 60_000
/** `--history` reads this many pages of `ASK_TURNS_SHOWN` questions, newest first, and says so when it stops there. */
export const HISTORY_PAGES = 200

export const NOT_REVIEWED =
  'PRowlet has not reviewed this pull request yet, so there is nothing to answer from'
export const NOT_RUNNING = 'PRowlet is not running; start it with prowlet start'
export const ONE_OFF_RUNNING =
  'PRowlet is running a one-off command, not the background service; try again when it finishes'
export const SERVICE_STARTING = 'the background service is starting; try again in a moment'
export const serviceOlder = (theirs: string, own: string): string =>
  `the background service is an older version (${theirs}; this command is ${own}); run prowlet restart`
export const serviceDifferent = (theirs: string, own: string): string =>
  `the background service is version ${theirs} and this command is version ${own}; run prowlet restart`
export const SERVICE_UNREADABLE =
  'the background service recorded a version PRowlet cannot read; run prowlet restart'
export const busySentence = (label: string): string =>
  `an ask is already running for this pull request; wait for it or see prowlet ask ${label} --history`
export const GONE = 'the question is no longer in the state database'
export const historyCut = (shown: number): string =>
  `older questions are not shown: this list stops at the newest ${shown}`

const STAGE_LABEL: Record<TurnStage, string> = {
  gathering: 'gathering the pull request',
  reading: 'reading the diff',
  writing: 'writing the answer',
}

const STATE_LABEL: Record<TurnState, string> = {
  asked: 'waiting for the service',
  running: 'still working',
  answered: 'answered',
  failed: 'failed',
  cancelled: 'cancelled',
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

/**
 * A finding source says which numbering its id is in. One saved by this version names the finding (`title`, `file`)
 * and says whether `prowlet findings` numbered it (`numbered`). One saved before that carries only the review record's
 * own id, which is not the number `prowlet findings` shows; it is marked `numbering: "review_record"`.
 */
function withNumbering(source: StoredSource): StoredSource {
  return source.kind === 'finding' && typeof source['numbered'] !== 'boolean'
    ? { ...source, numbering: 'review_record' }
    : source
}

/** One question as `--json` prints it. */
export function turnRecord(turn: ChatTurn): Record<string, unknown> {
  const sources = readSources(turn.sources)
  return {
    id: turn.id,
    state: turn.state,
    answer: turn.answer,
    sources: sources.length === 0 ? null : sources.map(withNumbering),
    cost_usd: turn.costUsd,
    model: turn.model,
    seconds: turn.durationMs === null ? null : Number((turn.durationMs / 1000).toFixed(1)),
    failure: turn.failure,
    notes: readNotes(turn.notes).map(noteRecord),
    asked_at: new Date(turn.askedAt).toISOString(),
  }
}

/** Text from the row as a terminal may show it: a carriage return would let what follows it overwrite the line. */
const plain = withoutCarriageReturns

function describeFinding(source: StoredSource): string {
  const id = plain(String(source['id']))
  if (typeof source['numbered'] !== 'boolean') {
    return `finding ${id} (an older answer: this is the review record's own number, which may not be the number prowlet findings shows, and the title was not kept)`
  }
  const title = typeof source['title'] === 'string' ? plainTitle(source['title']) : ''
  const file = typeof source['file'] === 'string' ? cleanText(source['file'], SHOWN_FILE_MAX) : ''
  const where = file === '' ? '' : ` in ${file}`
  return `finding ${id}: ${title === '' ? 'untitled' : `"${title}"`}${where}${source['numbered'] === true ? '' : ' (not listed by prowlet findings)'}`
}

const SHOWN_FILE_MAX = 300

const FINDING_NUMBERS_NOTE =
  'A finding number is the one prowlet findings showed when this was answered; a newer review or a dismissal can change it, so check the title and file before you dismiss one.'

/** A finding's number in the answer's own words: the note is due even when no source lists the finding. */
const NAMES_A_NUMBER = /\bF\d{1,4}\b/

function describeSource(source: StoredSource): string {
  const url = typeof source['url'] === 'string' ? `  ${source['url']}` : ''
  switch (source.kind) {
    case 'file':
      return `${String(source['path'])}:${String(source['line'])}${url}`
    case 'finding':
      return describeFinding(source)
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
  if (turn.model !== null) parts.push(plain(turn.model))
  if (turn.durationMs !== null) parts.push(`${Number((turn.durationMs / 1000).toFixed(1))} s`)
  return parts.join(' · ')
}

const isReason = (code: string | null): code is AskFailureReason =>
  code !== null && (ASK_FAILURE_REASONS as readonly string[]).includes(code)

/** Where the owner's settings and the clock stand when a row is shown: the zone, the time now, the longest an answer may take. */
type Shown = { zone: string; now: number; askMs: number }

/**
 * The sentence for a failed question; a code this version does not know gets a plain one. A usage limit says when it
 * lifts from what the row kept at the failure, never from the service's state as it is now.
 */
function failureSentence(turn: ChatTurn, shown: Shown): string {
  if (!isReason(turn.failure)) return 'PRowlet could not answer; ask again.'
  const notes = readNotes(turn.notes)
  const lifts = limitLiftsAt(notes)
  return askFailureSentence(turn.failure, {
    askMs: shown.askMs,
    ...(limitWaited(notes) ? { waiting: true } : {}),
    ...(lifts === null ? {} : { resetAt: absoluteLocal(lifts, shown.now, shown.zone) }),
  })
}

const indent = (text: string, by: string): string[] =>
  plain(text)
    .split('\n')
    .map((line) => (line === '' ? '' : `${by}${line}`))

function sourceLines(turn: ChatTurn, by: string): string[] {
  const sources = readSources(turn.sources)
  const findings = sources.filter((s) => s.kind === 'finding')
  // An older answer says on each source that its number is the record's own, so this note is not for it.
  const numbered =
    findings.some((s) => typeof s['numbered'] === 'boolean') ||
    (findings.length === 0 && NAMES_A_NUMBER.test(turn.answer ?? ''))
  const listed =
    sources.length === 0
      ? []
      : [`${by}sources:`, ...sources.map((s, i) => `${by}  ${i + 1}. ${plain(describeSource(s))}`)]
  const note = numbered ? [`${by}${listed.length === 0 ? '' : '  '}${FINDING_NUMBERS_NOTE}`] : []
  return listed.length + note.length === 0 ? [] : ['', ...listed, ...note]
}

/** The notes under an answer, one fixed sentence each. */
function noteLines(turn: ChatTurn, by: string): string[] {
  const sentences = readNotes(turn.notes).flatMap((note) => {
    const sentence = noteSentence(note)
    return sentence === null ? [] : [sentence]
  })
  return sentences.length === 0 ? [] : ['', ...sentences.map((sentence) => `${by}${sentence}`)]
}

/** The answer of one finished question, for a person at a terminal. */
function answerText(turn: ChatTurn): string {
  const lines = [
    plain(turn.answer ?? ''),
    ...sourceLines(turn, ''),
    ...noteLines(turn, ''),
    '',
    describeFigures(turn),
  ]
  return `${lines.join('\n')}\n`
}

function historyEntry(turn: ChatTurn, shown: Shown): string[] {
  const state =
    turn.state === 'running'
      ? `${STATE_LABEL.running} (${STAGE_LABEL[turn.stage ?? 'gathering']})`
      : STATE_LABEL[turn.state]
  const head = `#${turn.id}  ${formatLocal(turn.askedAt, shown.zone)}  asked from ${DOOR_LABEL[turn.askedFrom]}  ·  ${state}`
  const lines = [head, ...indent(`Q: ${turn.question}`, '  ')]
  if (turn.state === 'answered') {
    lines.push(
      ...indent(`A: ${turn.answer ?? ''}`, '  '),
      ...sourceLines(turn, '  '),
      ...noteLines(turn, '  '),
    )
    lines.push('', `  ${describeFigures(turn)}`)
  } else if (turn.state === 'failed') {
    lines.push(`  ${failureSentence(turn, shown)}`)
  }
  return lines
}

/** Every question of the pull request, oldest first, and whether older ones than the pages read remain. */
function allTurns(
  store: WatchStore,
  repo: string,
  number: number,
): { turns: ChatTurn[]; cut: boolean } {
  const found: ChatTurn[] = []
  let before: number | null = null
  let cut = false
  for (let page = 0; ; page += 1) {
    if (page === HISTORY_PAGES) {
      cut = true
      break
    }
    const got = store.listTurns(repo, number, before, ASK_TURNS_SHOWN)
    found.push(...got.turns)
    if (!got.truncated || got.before === null) break
    before = got.before
  }
  return { turns: found.reverse(), cut }
}

/** The sentence for a recorded version that is not this command's. */
function versionSentence(theirs: string, own: string): string {
  if (!isVersion(theirs)) return SERVICE_UNREADABLE
  const order = compareVersions(theirs, own)
  return order !== null && order < 0 ? serviceOlder(theirs, own) : serviceDifferent(theirs, own)
}

/**
 * Where the service stands, as the sentence that refuses the question; null when the process that holds the lock is the
 * background service (or a `prowlet start`) of this version. A held lock alone proves nothing: `run --once` and `reset`
 * take it too and answer no question. The service records its own process id at its start; only a holder with that id
 * runs the worker.
 */
async function serviceRefusal({ store, context }: State): Promise<string | null> {
  const held = await context.ports.app.lock.inspect()
  if (!held.held) return NOT_RUNNING
  const started = store.getState().startedWith
  const own = context.ports.setup.version
  // A record from a PRowlet that did not note its process id: no worker was running then, so only its version is told.
  if (started !== null && started.pid === undefined && started.version !== own) {
    return versionSentence(started.version, own)
  }
  if (started === null || started.pid !== held.pid) {
    // The service manager's own process is a service that has not recorded itself yet; any other holder is a command.
    return (await lockHolderKind(context.ports, held.pid)) === 'service'
      ? SERVICE_STARTING
      : ONE_OFF_RUNNING
  }
  return started.version === own ? null : versionSentence(started.version, own)
}

/** The progress line a terminal shows while the command waits: one line, rewritten, and cleared at the end. */
function progressLine(io: CommandContext['io'], live: boolean) {
  let shown = false
  return {
    show(text: string): void {
      if (!live) return
      io.out(`\r\x1b[K${text}`)
      shown = true
    },
    clear(): void {
      if (shown) io.out('\r\x1b[K')
      shown = false
    },
  }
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
  const askMs = config.timeouts.askMs
  const zone = config.schedule.timeZone
  const shown = (): Shown => ({ zone, now: clock.now(), askMs })
  if (!resolveRepo(config.watch, ref.repo).allowed) {
    context.io.err(
      `prowlet: ${ref.repo} is not on the allow-list; add it under [repos] in config.toml first\n`,
    )
    return EXIT_USAGE
  }

  if (parsed.history) return history(state, parsed, ref, shown())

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
  const line = progressLine(context.io, setup.terminal.interactive && !parsed.json)
  const deadline = startedAt + askMs + ASK_WAIT_EXTRA_MS

  const rowOf = (): ChatTurn | undefined => {
    const turn: ChatTurn | undefined = store.listTurns(ref.repo, ref.number, id + 1, 1).turns[0]
    return turn?.id === id ? turn : undefined
  }
  /** A row that ended: its answer or its failure, with the exit code that goes with it. */
  const present = (turn: ChatTurn): number => {
    if (turn.state === 'answered') {
      say(parsed.json ? `${JSON.stringify(turnRecord(turn))}\n` : answerText(turn))
      return EXIT_OK
    }
    if (parsed.json) say(`${JSON.stringify(turnRecord(turn))}\n`)
    return refuse(turn.state === 'cancelled' ? 'cancelled' : failureSentence(turn, shown()))
  }
  const ended = (turn: ChatTurn): boolean =>
    turn.state === 'answered' || turn.state === 'failed' || turn.state === 'cancelled'
  /** A result that is not an answer, for a question that is still going: the row as it stands with `--json`, else the sentence. */
  const notDone = (turn: ChatTurn, sentence: string): void => {
    if (parsed.json) {
      say(`${JSON.stringify(turnRecord(turn))}\n`)
      context.io.err(`${sentence}\n`)
    } else say(`${sentence}\n`)
  }

  try {
    for (;;) {
      const turn = rowOf()
      if (turn === undefined) {
        line.clear()
        return refuse(GONE)
      }
      if (ended(turn)) {
        line.clear()
        return present(turn)
      }
      if (clock.now() >= deadline) {
        line.clear()
        notDone(
          turn,
          `still working; the question keeps running in the background service: see it with prowlet ask ${label} --history`,
        )
        return EXIT_STILL_WORKING
      }
      const seconds = Math.max(0, Math.floor((clock.now() - startedAt) / 1000))
      const stage =
        turn.state === 'asked' ? STATE_LABEL.asked : STAGE_LABEL[turn.stage ?? 'gathering']
      line.show(`${stage} ... ${seconds} s`)
      await sleeper.sleep(ASK_WATCH_MS, stop.signal)
      if (stop.signal.aborted) {
        // Only this question: a newer one on the same pull request is never touched.
        store.requestTurnCancel(ref.repo, ref.number, clock.now(), id)
        line.clear()
        const latest = rowOf()
        if (latest === undefined) return refuse(GONE)
        // It may have finished before the signal landed: then its own result stands.
        if (ended(latest) && latest.state !== 'cancelled') return present(latest)
        notDone(latest, 'cancelled')
        return stopCode(received ?? 'SIGINT')
      }
    }
  } finally {
    unsubscribe()
  }
}

/** `--history`: every question of the pull request, oldest first. */
function history(
  { store, context }: State,
  parsed: Parsed,
  ref: { repo: string; number: number },
  shown: Shown,
): number {
  const label = `${ref.repo}#${ref.number}`
  const { turns, cut } = allTurns(store, ref.repo, ref.number)
  if (parsed.json) {
    context.io.out(`${JSON.stringify(turns.map(turnRecord))}\n`)
    if (cut) context.io.err(`prowlet: ${historyCut(turns.length)}\n`)
    return EXIT_OK
  }
  if (turns.length === 0) {
    context.io.out(`no questions have been asked about ${label} yet\n`)
    return EXIT_OK
  }
  const out = [`${label}  ${turns.length} ${turns.length === 1 ? 'question' : 'questions'}`]
  for (const turn of turns) out.push('', ...historyEntry(turn, shown))
  if (cut) out.push('', historyCut(turns.length))
  context.io.out(`${out.join('\n')}\n`)
  return EXIT_OK
}
