// Answers one stored chat question: gathers the context, runs `claude -p` read-only in a checkout of the changed
// files, checks and cleans what came back, and returns the turn's outcome. Nothing here writes to GitHub, to a review
// or to the queue: the store it is given can only be read, and the one thing a caller does with the result is to
// store it on the question's own row.
//
//   question ─► usage limit in force? ──yes──► failed (usage_limit), no process started
//        │ no
//        ▼
//   buildAskContext ──no record──► failed (no_review_record)
//        ▼
//   withCheckout(changed files only)  (no clone: an empty folder)
//        ▼
//   runPass (read-only tools, no credentials) ─► tripwire ─► readAnswerShape ─► cleanAnswerText ─► checkSources
//        │ malformed: one more run with a short reminder, in what is left of the time and budget
//        ▼
//   answered | failed(reason) | aborted             each with the cost the runs reported, never a made-up zero

import { placeWords } from './outsideDiff.js'
import { buildAskPrompt } from './askPrompt.js'
import { CUT_NOTE, NO_SOURCE_NOTE, writeNotes } from './askNotes.js'
import type { AnswerNote } from './askNotes.js'
import { buildAskContext } from './askContext.js'
import type { AskContext, AskContextDeps } from './askContext.js'
import { askFailureSentence } from './askFailures.js'
import type { AskFailureReason, FailureDetail } from './askFailures.js'
import {
  checkSources,
  cleanAnswerText,
  cutAnswer,
  droppedNote,
  readAnswerShape,
  redactionCount,
  withoutCarriageReturns,
} from './askAnswer.js'
import type { CheckedSource, FileLines, SourceFacts } from './askAnswer.js'
import type { ChatTurn, TurnOutcome, TurnStage } from './chatTurns.js'
import type { EngineFailure, Result } from './engineTypes.js'
import type { TextSignals } from './findings.js'
import { stripHidden } from './markup.js'
import { cleanLine } from './notifyEvent.js'
import type { Clock, Ran } from './ports.js'
import { redactSecrets } from './redact.js'
import { locateClaude, runPass, withCheckout } from './runner.js'
import type { ReviewDeps } from './runner.js'
import type { StreamRun } from './streamRun.js'
import { outsideTouches } from './tripwire.js'
import { NO_USAGE, readUsage, sumUsage } from './usage.js'
import type { Effort, RunUsage } from './usage.js'
import { readUsagePause, resolveReset } from './usageLimit.js'
import type { ResetClause } from './usageLimit.js'
import { localParts } from './zonedTime.js'
import type { WatchStore } from './watch-ports.js'

/** A fresh empty folder to answer in when there are no files to read, and the way to remove it. */
export type EmptyFolder = { dir: string; remove(): Promise<void> }

export type AskDeps = Omit<AskContextDeps, 'store'> &
  ReviewDeps & {
    /** Reads only: the context's reads and the stored usage-limit pause. A write is not on this type. */
    store: AskContextDeps['store'] & Pick<WatchStore, 'getState'>
    lines: FileLines
    /** Makes the folder a question with no checkout runs in; null when it cannot be made. */
    emptyFolder(): Promise<EmptyFolder | null>
    clock: Clock
    /** The model to run on (the ask model, else the review model); null leaves the owner's default. */
    model: string | null
    /** `[review] effort`: how hard the model works on an answer. */
    effort: Effort
    /** What one answer may spend in dollars; null for no budget. */
    budgetUsd: number | null
    /** The longest one answer may take, over both tries. */
    timeoutMs: number
    /** The owner's IANA time zone, for the time a usage limit lifts. */
    timeZone: string
    graceMs?: number
    /** Told how far the question has got: `reading` as `claude` starts, `writing` once it has answered. The first stage, `gathering`, is the row's own at the claim. */
    stage?: (stage: TurnStage) => void
  }

/** The parts of `AskDeps` that are effects on this machine (`AppPorts.askIo`); the rest is settings, the store and GitHub. */
export type AskIo = Pick<
  AskDeps,
  | 'processes'
  | 'workspace'
  | 'env'
  | 'programs'
  | 'stateFolder'
  | 'stateFolderReal'
  | 'passes'
  | 'repos'
  | 'lines'
  | 'emptyFolder'
>

/** The part of a stored turn the engine reads. */
export type AskTurn = Pick<ChatTurn, 'repo' | 'number' | 'question'>

/** What the question's row ends with, and whether the cost is only part of what was spent (a run reported none). */
export type AskOutcome = TurnOutcome & { costPartial: boolean }

export type AskAnswered = {
  kind: 'answered'
  outcome: AskOutcome
  /** One sentence for everything cut, left out, unreadable or unchecked, to show with the answer. */
  notes: string[]
  sources: CheckedSource[]
  /** Sources that could not be checked and were dropped. */
  dropped: number
  /** Calls to a forbidden tool that the sandbox refused, over every run. */
  forbiddenRefused: number
  /** Reads outside the checkout that were refused, over every run. */
  outsideRefused: number
  /** The pre-trust scan flagged some text the question read. */
  scanHit: boolean
}

export type AskFailed = {
  kind: 'failed'
  reason: AskFailureReason
  /** The sentence the owner reads for the reason. */
  sentence: string
  outcome: AskOutcome
}

/** A stop request ended the work. `outcome` is the `cancelled` outcome with whatever cost the runs reported. */
export type AskAborted = { kind: 'aborted'; outcome: AskOutcome }

export type AskResult = AskAnswered | AskFailed | AskAborted

/** Shown ahead of an answer the model said the context does not hold. */
export const CANNOT_TELL_LEAD = 'I cannot tell from the review, the diff or GitHub.'
export const NO_FILES_NOTE = 'The files at the reviewed commit are not available.'
export { CUT_NOTE, NO_SOURCE_NOTE }

const MIN_RETRY_MS = 1_000
const MIN_BUDGET_USD = 0.01

/**
 * The question as it may be used: hidden characters and carriage returns out (no return is left to rewrite a line on a
 * terminal), then secrets, so that neither can split one past the redaction.
 */
export function cleanQuestion(question: string): string {
  return redactSecrets(withoutCarriageReturns(stripHidden(question).text)).text
}

/** A reset wording as a time to read after "after": the wording's own lead word is left off. */
const whenOf = (text: string): string => text.replace(/^resets?\s+/i, '')

function formatTime(ms: number, timeZone: string): string {
  const p = localParts(ms, timeZone)
  const two = (n: number): string => String(n).padStart(2, '0')
  return `${p.year}-${two(p.month)}-${two(p.day)} ${two(p.hour)}:${two(p.minute)} (${timeZone})`
}

/** How a conversation ended; `cleanupWarning` is the checkout's own, set by `withCheckout` and not used here. */
type Converse = { cleanupWarning?: string } & (
  | { kind: 'answer'; answer: Answer }
  | { kind: 'fail'; reason: AskFailureReason; detail?: FailureDetail }
  | { kind: 'aborted' }
)

type Answer = {
  text: string
  cannotTell: boolean
  signals: TextSignals
  sources: CheckedSource[]
  dropped: number
  givenAny: boolean
}

/** What one conversation with `claude` is allowed to depend on besides the deps. */
type Setting = {
  context: AskContext
  question: string
  spent: RunUsage[]
  /** Per run, what it counts against `ask_budget_usd`: its reported cost, or its whole budget when it reported none. */
  charged: number[]
  /** Refused calls over every run, for the answer's counts. */
  refused: { forbidden: number; outside: number }
  signal: AbortSignal | undefined
  /** When the answer's own time began: after the context was gathered, so `ask_minutes` bounds the model and not the reads. */
  runStartedAt: number
}

/** What a run's last result line says it used, when its output has one; for failures that are decided before the line is read. */
function usageFromStdout(ran: Ran | undefined): RunUsage | null {
  if (ran === undefined) return null
  const lines = ran.stdout.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const row = (lines[i] ?? '').trim()
    if (!row.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(row)
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        (parsed as { type?: unknown }).type === 'result'
      ) {
        return readUsage(parsed)
      }
    } catch {
      // not a JSON line; keep looking
    }
  }
  return null
}

function usageOf(ran: Result<StreamRun>): RunUsage {
  if (ran.ok) return ran.value.usage
  const base = ran.failure.usage ?? NO_USAGE
  const cost = ran.failure.spentUsd ?? base.costUsd
  return cost === base.costUsd ? base : { ...base, costUsd: cost }
}

/** The reason a run that did not finish ends the question for. */
function reasonOf(
  failure: EngineFailure,
  askMs: number,
  limitLifts: (reset: ResetClause) => number | null,
): Converse {
  switch (failure.kind) {
    case 'aborted':
      return { kind: 'aborted' }
    case 'timeout':
      return { kind: 'fail', reason: 'timed_out', detail: { askMs } }
    case 'forbidden-tool':
      return { kind: 'fail', reason: 'forbidden_tool' }
    case 'outside-read':
      return { kind: 'fail', reason: 'outside_read' }
    case 'budget':
      return { kind: 'fail', reason: 'budget' }
    case 'prompt-too-large':
      return { kind: 'fail', reason: 'too_large' }
    case 'usage-limit':
      return {
        kind: 'fail',
        reason: 'usage_limit',
        detail: {
          resetAt:
            failure.limit?.reset === null || failure.limit?.reset === undefined
              ? null
              : whenOf(failure.limit.reset.text),
          liftsAt:
            failure.limit?.reset === null || failure.limit?.reset === undefined
              ? null
              : limitLifts(failure.limit.reset),
        },
      }
    case 'truncated':
    case 'not-json':
    case 'bad-envelope':
      return { kind: 'fail', reason: 'bad_answer' }
    default:
      return { kind: 'fail', reason: 'claude_unavailable' }
  }
}

/** The run's own words for what the model gave back, or why it cannot be used. */
async function useText(
  text: string,
  facts: SourceFacts,
  lineCount: (path: string) => Promise<number | null>,
): Promise<Answer | null> {
  const shape = readAnswerShape(text)
  if (!shape.ok) return null
  const cleaned = cleanAnswerText(shape.value.answer)
  if (cleaned === null) return null
  const checked = await checkSources(shape.value.sources, facts, lineCount)
  return {
    text: cleaned.text,
    cannotTell: shape.value.cannotTell,
    signals: cleaned.signals,
    sources: checked.kept,
    dropped: checked.dropped,
    givenAny: shape.value.sources.length > 0,
  }
}

/**
 * The conversation itself, inside whatever folder the question runs in: up to two runs. The second only follows an
 * answer that was not the required shape, and gets what is left of the time and the budget.
 */
async function converse(
  deps: AskDeps,
  setting: Setting,
  facts: SourceFacts,
  root: string,
  realRoot: string | undefined,
  noFiles: boolean,
): Promise<Converse> {
  // Whatever goes wrong after a paid run ends this question; it is never read as a failed checkout, which would run again.
  try {
    return await converseInner(deps, setting, facts, root, realRoot, noFiles)
  } catch {
    return { kind: 'fail', reason: 'claude_unavailable' }
  }
}

async function converseInner(
  deps: AskDeps,
  setting: Setting,
  facts: SourceFacts,
  root: string,
  realRoot: string | undefined,
  noFiles: boolean,
): Promise<Converse> {
  const claude = await locateClaude(deps, root)
  if (!claude.ok) return { kind: 'fail', reason: 'claude_unavailable' }
  const spellings = realRoot === undefined ? [root] : [root, realRoot]
  const lineCount = (path: string): Promise<number | null> => deps.lines.lineCount(root, path)
  const seen: { last: Ran | undefined } = { last: undefined }
  const recording: AskDeps = {
    ...deps,
    processes: {
      ...deps.processes,
      run: async (file, args, options) => {
        const ran = await deps.processes.run(file, args, options)
        seen.last = ran
        return ran
      },
    },
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (setting.signal?.aborted === true) return { kind: 'aborted' }
    const left = deps.timeoutMs - (deps.clock.now() - setting.runStartedAt)
    if (attempt > 0 && left < MIN_RETRY_MS) {
      return { kind: 'fail', reason: 'timed_out', detail: { askMs: deps.timeoutMs } }
    }
    let budgetUsd = deps.budgetUsd
    if (budgetUsd !== null && attempt > 0) {
      const used = setting.charged.reduce((sum, n) => sum + n, 0)
      // Rounded down: a retry is never given more than is left.
      budgetUsd = Math.floor((budgetUsd - used) * 100 + 1e-9) / 100
      if (budgetUsd < MIN_BUDGET_USD) return { kind: 'fail', reason: 'budget' }
    }
    seen.last = undefined
    deps.stage?.('reading')
    const ran = await runPass(
      recording,
      claude.value,
      root,
      {
        prompt: buildAskPrompt(setting.context, setting.question, attempt > 0, noFiles),
        budgetUsd,
        timeoutMs: left,
        model: deps.model,
        effort: deps.effort,
      },
      {
        ...(realRoot === undefined ? {} : { realRoot }),
        ...(deps.graceMs === undefined ? {} : { graceMs: deps.graceMs }),
      },
      setting.signal,
    )
    let usage = usageOf(ran)
    if (
      !ran.ok &&
      ran.failure.usage === undefined &&
      (ran.failure.kind === 'forbidden-tool' || ran.failure.kind === 'prompt-too-large')
    ) {
      usage = usageFromStdout(seen.last) ?? usage
    }
    setting.spent.push(usage)
    const reported = usage.costUsd
    setting.charged.push(
      reported !== null && Number.isFinite(reported) && reported >= 0 ? reported : (budgetUsd ?? 0),
    )
    const calls = ran.ok ? ran.value.toolCalls : (ran.failure.toolCalls ?? [])
    if (!ran.ok && ran.failure.kind === 'aborted') return { kind: 'aborted' }
    const outside = outsideTouches(calls, spellings)
    setting.refused.outside += outside.refused
    setting.refused.forbidden += calls.filter((c) => c.forbidden === true && c.ok === false).length
    if (outside.succeeded > 0) {
      return { kind: 'fail', reason: 'outside_read' }
    }
    if (!ran.ok && calls.some((c) => c.forbidden === true && c.ok !== false)) {
      return { kind: 'fail', reason: 'forbidden_tool' }
    }
    if (!ran.ok) {
      return reasonOf(ran.failure, deps.timeoutMs, (reset) =>
        resolveReset(reset, deps.clock.now(), deps.timeZone),
      )
    }
    deps.stage?.('writing')
    const answer = await useText(ran.value.text, facts, lineCount)
    if (answer !== null) return { kind: 'answer', answer }
  }
  return { kind: 'fail', reason: 'bad_answer' }
}

/** The longest finding title a source keeps. */
const TITLE_MAX = 200

function factsOf(context: AskContext, changed: readonly string[] | null): SourceFacts {
  const { record } = context
  const posted =
    (record.postedKind === 'comment' ||
      record.postedKind === 'approval' ||
      record.postedKind === 'changes_requested') &&
    record.reviewId !== null
  return {
    repo: context.repo,
    number: context.number,
    headSha: context.headSha,
    changedPaths: changed === null ? null : new Set(changed),
    findings: new Map(
      record.findings.flatMap((f) => {
        const named = context.labels.get(f.id)
        if (named === undefined) return []
        const [title = ''] = f.text.split('\n')
        return [
          [
            named.label,
            {
              title: cleanLine(title, TITLE_MAX),
              file: placeWords(f.file, f.outside),
              numbered: named.numbered,
            },
          ],
        ]
      }),
    ),
    entries: new Map((context.conversation ?? []).map((e) => [e.id, e.url])),
    reviewUrl: posted
      ? `https://github.com/${context.repo}/pull/${context.number}#pullrequestreview-${record.reviewId}`
      : null,
    hasChecks: context.liveChecks !== null,
  }
}

/** A path with `.` and `..` segments and repeated slashes resolved, in lower case (a file system may ignore case). */
function folded(path: string): string {
  const out: string[] = []
  for (const part of path.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part.toLowerCase())
  }
  return `/${out.join('/')}`
}

/**
 * An empty folder to answer in must be an absolute path that is neither the owner's home folder nor inside it. Both
 * paths are resolved and compared in lower case, so `..` segments and a different case do not get past it. A link is
 * not followed here: whoever makes the folder gives its real path.
 */
export function isSafeFolder(dir: string, home: string | undefined): boolean {
  if (!dir.startsWith('/')) return false
  if (home === undefined || !home.startsWith('/')) return true
  const root = folded(home)
  const target = folded(dir)
  return root !== '/' && target !== root && !target.startsWith(`${root}/`)
}

/** Runs the conversation in the changed-files checkout, or in an empty folder when there is none to make. */
async function inFolder(deps: AskDeps, setting: Setting, notes: string[]): Promise<Converse> {
  const { context } = setting
  if (context.checkout.kind === 'changed_files' && context.repoDir !== null) {
    const changed = context.checkout.only
    const facts = factsOf(context, changed)
    const worked = await withCheckout<Converse>(
      deps,
      {
        repoDir: context.repoDir,
        commit: context.headSha,
        only: changed,
        ...(setting.signal === undefined ? {} : { signal: setting.signal }),
      },
      (root, realRoot) => converse(deps, setting, facts, root, realRoot, false),
    )
    if (!('stage' in worked)) return worked
    if (worked.failure.kind === 'aborted') return { kind: 'aborted' }
    if (!notes.includes(NO_FILES_NOTE)) notes.push(NO_FILES_NOTE)
  }
  const folder = await deps.emptyFolder().catch(() => null)
  if (folder === null) return { kind: 'fail', reason: 'clone_unavailable' }
  if (!isSafeFolder(folder.dir, deps.env['HOME'])) {
    await folder.remove().catch(() => undefined)
    return { kind: 'fail', reason: 'clone_unavailable' }
  }
  try {
    return await converse(deps, setting, factsOf(context, null), folder.dir, undefined, true)
  } finally {
    await folder.remove().catch(() => undefined)
  }
}

/** What an outcome holds before anything is known: no answer, no figures. */
const NO_FIGURES: AskOutcome = {
  state: 'failed',
  answer: null,
  sources: null,
  cannotTell: null,
  failure: null,
  model: null,
  costUsd: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  durationMs: null,
  redactions: null,
  notes: null,
  costPartial: false,
}

/** A question that failed with nothing to report but its reason and how long it ran; for a failure outside the engine. */
export function failedResult(reason: AskFailureReason, durationMs: number): AskFailed {
  return {
    kind: 'failed',
    reason,
    sentence: askFailureSentence(reason),
    outcome: { ...NO_FIGURES, failure: reason, durationMs: Math.max(0, durationMs) },
  }
}

/**
 * Answers one stored question. `signal` is the stop request: it ends the clone's git calls, every GitHub read that has
 * not been sent and the `claude` run. Never rejects: every failure of the question, and an unexpected error such as a
 * store read that throws, is a `failed` result.
 */
export async function answerTurn(
  deps: AskDeps,
  turn: AskTurn,
  signal?: AbortSignal,
): Promise<AskResult> {
  const startedAt = deps.clock.now()
  const spent: RunUsage[] = []
  const outcomeOf = (state: TurnOutcome['state'], rest: Partial<TurnOutcome> = {}): AskOutcome => {
    const total = sumUsage(spent)
    return {
      ...NO_FIGURES,
      state,
      // The model asked for, or when the owner's default ran, the one the run reported.
      model: deps.model ?? total.models[0] ?? null,
      costUsd: total.costUsd,
      inputTokens: total.inputTokens,
      outputTokens: total.outputTokens,
      cacheReadTokens: total.cacheReadTokens,
      cacheWriteTokens: total.cacheWriteTokens,
      durationMs: deps.clock.now() - startedAt,
      costPartial: spent.some((u) => u.costUsd === null),
      ...rest,
    }
  }
  const failed = (reason: AskFailureReason, detail: FailureDetail = {}): AskFailed => ({
    kind: 'failed',
    reason,
    sentence: askFailureSentence(reason, detail),
    outcome: outcomeOf('failed', {
      failure: reason,
      // A usage limit is kept with the question as the instant it lifts, so it can be told later without asking the service.
      notes: writeNotes(
        reason === 'usage_limit' && detail.liftsAt != null
          ? [
              {
                kind: 'limit_lifts',
                at: detail.liftsAt,
                ...(detail.waiting === true ? { waiting: true } : {}),
              },
            ]
          : [],
      ),
    }),
  })
  const aborted = (): AskAborted => ({ kind: 'aborted', outcome: outcomeOf('cancelled') })
  // The clone the context was read from stays in use until the answer's checkout is done with it.
  let releaseClone: () => Promise<void> = async () => undefined

  try {
    // A limit already in force starts nothing; the question does not write the limit, the breaker or the schedule.
    const { pause } = readUsagePause(deps.store.getState().usageLimit, startedAt)
    if (pause !== null && pause.until > startedAt) {
      // The limit's own wording only when the pause came from a stated reset; a back-off has no such time.
      return failed('usage_limit', {
        liftsAt: pause.until,
        // no check runs while reviews are paused
        waiting: !deps.store.getState().paused,
        resetAt:
          pause.source === 'reset' && pause.resetText !== null
            ? whenOf(pause.resetText)
            : formatTime(pause.until, deps.timeZone),
      })
    }

    const built = await buildAskContext(deps, turn.repo, turn.number, signal)
    if (!built.ok) return built.kind === 'aborted' ? aborted() : failed('no_review_record')
    const { context } = built
    releaseClone = built.release
    if (context.live === null && context.conversation === null && context.repoDir === null) {
      return failed('github_unreadable')
    }
    if (signal?.aborted === true) return aborted()

    const notes = [...context.notes]
    const setting: Setting = {
      context,
      question: cleanQuestion(turn.question),
      spent,
      charged: [],
      refused: { forbidden: 0, outside: 0 },
      signal,
      runStartedAt: deps.clock.now(),
    }
    const done = await inFolder(deps, setting, notes)
    if (done.kind === 'aborted') return aborted()
    if (done.kind === 'fail') {
      return failed(done.reason, { askMs: deps.timeoutMs, ...done.detail })
    }

    const { answer } = done
    const lead = answer.cannotTell ? `${CANNOT_TELL_LEAD}\n\n${answer.text}` : answer.text
    const cut = cutAnswer(lead)
    const dropped = droppedNote(answer.dropped)
    if (dropped !== null) notes.push(dropped)
    if (cut.cut) notes.push(CUT_NOTE)
    if (!answer.cannotTell && !answer.givenAny) notes.push(NO_SOURCE_NOTE)
    const kept: AnswerNote[] = []
    if (context.incomplete || notes.includes(NO_FILES_NOTE)) kept.push({ kind: 'left_out' })
    if (answer.dropped > 0) kept.push({ kind: 'sources_dropped', count: answer.dropped })
    if (cut.cut) kept.push({ kind: 'answer_cut' })
    if (!answer.cannotTell && !answer.givenAny) kept.push({ kind: 'no_source' })
    return {
      kind: 'answered',
      notes,
      sources: answer.sources,
      dropped: answer.dropped,
      forbiddenRefused: setting.refused.forbidden,
      outsideRefused: setting.refused.outside,
      scanHit: context.scan.hit,
      outcome: outcomeOf('answered', {
        answer: cut.text,
        sources: answer.sources.length === 0 ? null : JSON.stringify(answer.sources),
        cannotTell: answer.cannotTell,
        redactions: redactionCount(answer.signals),
        notes: writeNotes(kept),
      }),
    }
  } catch {
    return failed('internal_error')
  } finally {
    await releaseClone().catch(() => undefined)
  }
}
