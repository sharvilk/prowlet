// The finder passes of a big pull request, in place of the ordinary ones. The panel calls `runBigFinders` and
// then carries on as for any review: follow-up, cross-examination, verifier, tie-break, one result.
//
//   diagnosis (no tools) ─► plan (bigPlan.ts) ─► parts, one after another:
//     each group of code: trace, correctness, intent, security, scrutiny, then a top-up
//     tests and documents: the lighter pass (with trace and intent when there is no code at all)
//     recorded data and the like: one glance with no tools
//   ─► one pass across the groups
//
// Between two parts and before the pass across, the run loop is let in (`standAside`), so that an ordinary pull
// request that arrived meanwhile waits for the part that was running and not for the rest.
//
// Money: the whole review has `big_review_budget_usd` and a quarter of it is kept for the pass across and the
// checks. Each part has its own cap: what is left for the parts divided by the parts still to run, at least $6
// (or `review_budget_usd` when that is lower) and at most `review_budget_usd`; what a part leaves rolls to the
// next. So a few parts are read properly rather than many badly. A pass that hits its share ends that pass only.
// A part ends when its money is gone, and no part after the first starts with less than its least share left. The
// glance needs only $0.30, taken from what is kept aside when the parts used up theirs.
// A part is traced at `trace_effort` and the pass across runs at the deeper of that and `approval_trace_effort`. What an
// approval needs read deeply is handed back (`deepReads`): the panel reads those parts again only before an approval.
// Failures: only what ends any review ends this one (a stop, a moved head, a limit, the tripwire), and a run in
// which no finder of any part finished. When any pass of such a run ran out of money the failure is `budget`, which
// is not retried and names the setting to raise. Three failed passes in a row that are not about money also end it while
// nothing has been read; after that, no more parts start, and what was read is posted and never approved. A failed pass
// of a part's top-up is not counted among them.

import { bigFacts, isBig, installedAt } from './bigFacts.js'
import type { BigBar, BigFile } from './bigFacts.js'
import { keptPlanOf, lookedAt, parseDiagnosis, planBig, planFrom } from './bigPlan.js'
import type { BigPlan } from './bigPlan.js'
import {
  acrossPrompt,
  diagnosisPrompt,
  diffOf,
  lighterPrompt,
  mapBlock,
  skimmedPrompt,
} from './bigPrompts.js'
import { passBudgetUsd } from './budget.js'
import type { PassName } from './budget.js'
import type { Coverage } from './coverage.js'
import { comparablePath } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import { fail } from './engineTypes.js'
import type { BigBudget, EngineFailure, FailureKind, Result } from './engineTypes.js'
import { riskFiles } from './fileKinds.js'
import type { Finding, LeftOut, TextSignals, ValidatedFindings } from './findings.js'
import type { TakenPass } from './keptPasses.js'
import type { BigHold } from './approvalGates.js'
import { alsoLost } from './panelResult.js'
import type { BigRead, FolderCount, LensName, LensRecord, PassRecord } from './panelResult.js'
import { parseFindings, parseFindingsKeeping } from './passOutput.js'
import type { Unusable } from './passOutput.js'
import {
  intentPrompt,
  reviewerPrompt,
  scrutinyPrompt,
  securityPrompt,
  topUpPrompt,
  type TopUpTarget,
  tracePrompt,
} from './prompts.js'
import type { IntentInput, PromptNote } from './prompts.js'
import { inBatches, listAhead, starvesTheChecks, topUpTargets, unrepeated } from './topUp.js'
import type { ForApproval } from './topUp.js'
import type { RepoMemoryText } from './repoMemory.js'
import type { StreamRun, ToolCall } from './streamRun.js'
import type { Effort } from './usage.js'
import type { ReviewMd } from './watch-types.js'

export type BigOptions = BigBar & {
  /** The dollars the whole review may spend; null for no limit. */
  budgetUsd: number | null
}

/** The share of the money kept for the pass across the groups and the checks of the findings. */
export const BIG_RESERVE_SHARE = 0.25
/** A part's least share, and the least money left for one more part to start: about what one real review costs. */
export const PART_LEAST_USD = 6
/** The least a part is said to need when every part ran out of money. */
const PART_WANTS_USD = 10
/** The least the glance over the skimmed files is started with, from what is kept aside if need be. */
export const GLANCE_LEAST_USD = 0.3
/** This many failed passes in a row, none about money: the machine or the sign-in is at fault. */
const FAILURES_IN_A_ROW = 3
/** A part whose money is within this of spent has none left for another pass. */
const SPENT_USD = 0.005
const DIAGNOSIS_SHARE = 0.05
const DIAGNOSIS_MOST_USD = 2
/** The most diff characters a pass that judges findings is given. */
export const JUDGE_CHARS = 300_000

export type Scope = { totalUsd: number; startSpent: number }

export type BigRun = {
  files: BigFile[]
  groupUsd: number | null
  totalUsd: number | null
  /** The files a review is expected to read, and the diff of those alone: coverage is worked out from these. */
  paths: string[]
  diff: ParsedDiff
  /** The diff of every file, which `diff` is filtered from. */
  whole: ParsedDiff
  /** The budget of the part being reviewed now; null while the whole review's applies. */
  scope: Scope | null
}

/** The big review a request calls for, or null for an ordinary one. */
export function bigRunOf(
  options: BigOptions | undefined,
  groupUsd: number | null,
  diffText: string,
  changedFiles: readonly string[],
  diff: ParsedDiff,
): BigRun | null {
  if (options === undefined || !isBig(diffText, changedFiles.length, options)) return null
  const files = bigFacts(diffText, changedFiles)
  const run: BigRun = {
    files,
    groupUsd,
    totalUsd: options.budgetUsd,
    paths: [],
    diff,
    whole: diff,
    scope: null,
  }
  readOnly(run, new Set(files.filter((f) => f.level === 'skimmed').map((f) => f.path)))
  return run
}

/** Leaves the skimmed files out of what coverage expects to be read. */
function readOnly(run: BigRun, skimmed: ReadonlySet<string>): void {
  const out = new Set([...skimmed].map(comparablePath))
  run.paths = run.files.map((f) => f.path).filter((path) => !skimmed.has(path))
  run.diff = {
    ...run.whole,
    files: run.whole.files.filter((f) => !out.has(comparablePath(f.path))),
  }
}

/** The diff of the files the findings (or the units) name, for a pass that judges them: never the whole of it. */
export function judgeDiff(run: BigRun, named: readonly string[]): string {
  const wanted = new Set(named.map(comparablePath))
  const own = run.files.filter((f) => wanted.has(comparablePath(f.path)))
  const all = diffOf(own)
  return all.length <= JUDGE_CHARS
    ? all
    : `${all.slice(0, JUDGE_CHARS)}\n[PRowlet cut the diff here: read the files.]`
}

/**
 * A finder pass of a big review and the store of finished ones: a fresh pass is kept once its answer is read; a
 * taken one gets back what the cleaner removed the first time.
 */
export type KeptHandle =
  | {
      taken: true
      restore: (answer: ValidatedFindings) => ValidatedFindings
      /** It ran on an earlier commit. */
      earlier: boolean
      createdAt: number
    }
  | {
      taken: false
      save: (content: ValidatedFindings | { diagnosis: string }, since?: number) => void
    }

/** What tells a finished pass from an earlier review apart (keptPasses.ts). */
export type Again = {
  /** The prompt without what every commit changes; the prompt itself when absent. */
  same?: string
  usable?: (plan: string) => boolean
  /** What `find` answered: it is not looked up again, and null means the pass is paid for. */
  taken?: TakenPass | null
}

export type PassOutcome =
  | { ok: true; value: StreamRun; chargedUsd: number; kept?: KeptHandle }
  | {
      ok: false
      failure: EngineFailure
      chargedUsd: number
      forbiddenRefused: number
      record: PassRecord
    }

export type BigContext = {
  big: BigRun
  run(
    pass: PassName,
    prompt: string,
    timeoutMs: number,
    ahead: PassName[],
    model?: string | null,
    effort?: Effort,
    noTools?: boolean,
    again?: Again,
  ): Promise<PassOutcome>
  /** The finished pass an earlier review kept for exactly this, or null. Asking costs nothing and counts nothing. */
  find(
    pass: PassName,
    prompt: string,
    model: string | null,
    effort: Effort,
    noTools: boolean | undefined,
    again: Again,
  ): Promise<TakenPass | null>
  /** Adds what a failed pass cost and records it. */
  charge(failed: Extract<PassOutcome, { ok: false }>): void
  spentUsd(): number
  hard: ReadonlySet<FailureKind>
  author: IntentInput
  reviewMd: ReviewMd | null
  notes: readonly PromptNote[]
  memory: readonly RepoMemoryText[]
  /** The whole diff, not a part's: a finding about a file of another part is inside it. */
  diff: ParsedDiff
  /** The commit's paths in comparable form, for a finding about a file the diff does not change. */
  inCommit: ReadonlySet<string>
  models: { lens: string | null; trace: string | null }
  /** `trace` is a part's, `across` the pass across the parts': nothing reads that one again. */
  efforts: { lens: Effort; trace: Effort; across: Effort }
  /** Whether `trace` is already as deep as an approval needs. */
  traceIsDeep: boolean
  timeouts: { traceMs: number; lensMs: number; topupMs: number }
  trace: boolean
  topUp: boolean
  /** Asked before every pass of a part's top-up: true when what it opened could change nothing. */
  readingGainsNothing(): Promise<boolean>
  forApproval: ForApproval | undefined
  keep(findings: readonly Finding[]): Finding[]
  addSignals(signals: TextSignals): void
  reads(calls: readonly ToolCall[]): void
  coverage(): Coverage
  /** Lets the ordinary reviews that are waiting run before the next pass (see `PanelOptions.standAside`). */
  standAside(): Promise<void>
  /** The passes that still come after the finders, which the money for the pass across is shared with. */
  after: PassName[]
  found: { lens: LensName; findings: Finding[] }[]
  records: LensRecord[]
}

export type BigDone = {
  plan: BigPlan
  /** Paths no finder was shown any of. */
  notReached: string[]
  /** Paths some of whose changed lines reached no pass that finished. */
  linesNotShown: string[]
  /** Money ran out before something was read. */
  outOfMoney: boolean
  /** The groups of code in which a pass finished. */
  groupsRan: number
  /** Some pass of a part did not finish. */
  unfinished: boolean
  /** Claude stopped answering after something was read, so no more parts were started. */
  stopped: boolean
  skimmedSeen: boolean
  /** Paths in a part whose correctness (or lighter) pass did not finish. */
  inPart: string[]
  acrossDone: boolean
  traceOff: boolean
  /**
   * The prompts of the deep reading an approval needs, one for each part that was read and had no trace as deep as that:
   * the tests and documents, which were read lightly, are among them.
   */
  deepReads: string[]
}

export type BigStop = { stop: { failure: EngineFailure; stage: PassName } }

type Tally = {
  findings: number
  costUsd: number
  readCalls: number
  ran: number
  /** Lists of the top-up that did not finish. */
  unfinished: number
  /** Findings of this pass's answers that could not be read. */
  leftOut?: LeftOut
  /** Why an answer of this pass could not be used at all. */
  unusable?: Unusable
}

/** How one pass is to be run, apart from its prompt. */
type How = {
  model?: string | null
  effort?: Effort
  timeoutMs?: number
  noTools?: boolean
  same?: string
  taken?: TakenPass | null
}

type Ask = { pass: PassName; prompt: string; how: How }

type Part = {
  kind: 'group' | 'lighter' | 'skimmed'
  files: BigFile[]
  passes: PassName[]
  at: number
}

/** The parts in the order they run: the groups of code, then tests and documents, then the glance. */
function partsOf(plan: BigPlan, trace: boolean): Part[] {
  const traced: PassName[] = trace ? ['trace'] : []
  const groups = plan.groups.map((group, at): Part => {
    const risk = riskFiles(group.files.map((f) => f.path))
    return {
      kind: 'group',
      files: group.files,
      at,
      passes: [
        ...traced,
        'correctness',
        'intent',
        'security',
        ...(risk.length > 0 ? (['scrutiny'] as const) : []),
      ],
    }
  })
  // With no code at all, the tests and documents are also traced and checked for intent.
  const alone = plan.groups.every((group) => group.data === true)
  const lighter = plan.lighter.map((files, at): Part => {
    const risk = riskFiles(files.map((f) => f.path))
    return {
      kind: 'lighter',
      files,
      at,
      passes: alone
        ? [...traced, 'intent', ...(risk.length > 0 ? (['security'] as const) : []), 'lighter']
        : ['lighter'],
    }
  })
  // Recorded data that is read after all goes after the code, the tests and the documents.
  const data = (part: Part): boolean => part.kind === 'group' && plan.groups[part.at]?.data === true
  return [
    ...groups.filter((part) => !data(part)),
    ...lighter,
    ...groups.filter(data),
    ...(plan.skimmed.length === 0
      ? []
      : [{ kind: 'skimmed' as const, files: plan.skimmed, at: 0, passes: ['skimmed' as const] }]),
  ]
}

const cents = (usd: number): number => Math.round(usd * 100) / 100

/** What to raise, and to about what, when `parts` parts could spend `cap` each and none finished a pass. */
function wanted(big: BigRun, cap: number, parts: number): BigBudget {
  const want = Math.max(PART_WANTS_USD, Math.ceil(cap * 2))
  if (big.totalUsd === null || (big.groupUsd !== null && big.groupUsd <= cap)) {
    return {
      setting: 'review_budget_usd',
      budgetUsd: big.groupUsd ?? cap,
      partUsd: cents(cap),
      needUsd: want,
    }
  }
  const each = Math.min(want, big.groupUsd ?? want)
  return {
    setting: 'big_review_budget_usd',
    budgetUsd: big.totalUsd,
    partUsd: cents(cap),
    needUsd: Math.ceil((each * parts) / (1 - BIG_RESERVE_SHARE) + DIAGNOSIS_MOST_USD),
  }
}

/** What a finding of a pass is filed under: the passes of a large review find what correctness finds. */
const lensOf = (pass: PassName): LensName =>
  pass === 'lighter' || pass === 'skimmed' || pass === 'across' ? 'correctness' : (pass as LensName)

export async function runBigFinders(ctx: BigContext): Promise<BigDone | BigStop> {
  const { big, author } = ctx
  const tallies = new Map<LensName, Tally>()
  let unfinished = false
  let finished = 0
  let inARow = 0
  let stopped = false
  let last = null as { failure: EngineFailure; stage: PassName } | null
  /** Some pass ran out of money. */
  let broke = false
  /** The same of the part that is running. */
  let partBroke = false
  /** A list left unread what an approval needs, or lost a finding: no later list could change anything. */
  let approvalLost = false

  const tally = (lens: LensName): Tally => {
    const none = { findings: 0, costUsd: 0, readCalls: 0, ran: 0, unfinished: 0 }
    const known = tallies.get(lens) ?? none
    tallies.set(lens, known)
    return known
  }

  const modelOf = (how: How): string | null =>
    how.model === undefined ? ctx.models.lens : how.model
  const againOf = (how: How): Again => ({
    ...(how.same === undefined ? {} : { same: how.same }),
    ...(how.taken === undefined ? {} : { taken: how.taken }),
  })

  /**
   * A pass's answer. A trace and a list of the top-up whose answer is not exact keep the findings that can be read,
   * with the rest counted in `leftOut`; every other pass rejects the whole answer.
   */
  function answerOf(
    pass: PassName,
    text: string,
    entry: Tally,
  ): { answer: Result<ValidatedFindings>; leftOut?: LeftOut } {
    const source = { pass: 'reviewer', lens: lensOf(pass) } as const
    if (pass !== 'trace' && pass !== 'top-up') {
      return { answer: parseFindings(text, ctx.diff, source, ctx.inCommit) }
    }
    const read = parseFindingsKeeping(text, ctx.diff, source, ctx.inCommit)
    if (read.ok) {
      const { value, leftOut } = read
      return { answer: { ok: true, value }, ...(leftOut === undefined ? {} : { leftOut }) }
    }
    entry.unusable = read.unusable
    return { answer: fail('bad-findings', read.unusable) }
  }

  /** One finder pass. `stop` ends the review; `false` says it did not finish. */
  async function finder(
    pass: PassName,
    prompt: string,
    ahead: PassName[],
    how: How = {},
  ): Promise<boolean | BigStop> {
    const ran = await ctx.run(
      pass,
      prompt,
      how.timeoutMs ?? ctx.timeouts.lensMs,
      ahead,
      modelOf(how),
      how.effort ?? ctx.efforts.lens,
      how.noTools,
      againOf(how),
    )
    const lens = lensOf(pass)
    // The pass across and the glance are told apart from a part: each has its own reason. A list of the top-up that did
    // not run is no pass the review rests on: what it left unread is for the coverage proof to say.
    const missed = (): void => {
      if (pass !== 'across' && pass !== 'skimmed' && pass !== 'top-up') unfinished = true
    }
    // What ran is named by the pass itself, so a lighter or skimming pass is not called a correctness one.
    const entry = tally(pass as LensName)
    if (!ran.ok) {
      if (ctx.hard.has(ran.failure.kind)) return { stop: { failure: ran.failure, stage: pass } }
      ctx.charge(ran)
      if (pass === 'top-up') {
        entry.costUsd += ran.chargedUsd
        entry.unfinished++
      }
      last = { failure: ran.failure, stage: pass }
      broke ||= ran.failure.kind === 'budget'
      partBroke ||= ran.failure.kind === 'budget'
      missed()
      // the lists of a top-up stop by their own count, and end no later part
      if (pass !== 'top-up') inARow = ran.failure.kind === 'budget' ? 0 : inARow + 1
      if (inARow >= FAILURES_IN_A_ROW && pass !== 'across') {
        if (finished === 0) return nothingRead()
        stopped = true
      }
      return false
    }
    // a taken pass says nothing of whether Claude answers now
    if (ran.kept?.taken !== true) inARow = 0
    entry.costUsd += ran.chargedUsd
    const { answer, leftOut } = answerOf(pass, ran.value.text, entry)
    /** An answer that was not read whole proves no file read and counts as a pass that did not finish. */
    const notWhole = (failure: EngineFailure): false => {
      last = { failure, stage: pass }
      // a list's files may be opened later, so only this holds an approval that would rest on what it lost
      if (pass === 'top-up') {
        unfinished = true
        approvalLost ||= ctx.forApproval !== undefined
      }
      missed()
      return false
    }
    if (!answer.ok) {
      if (pass === 'top-up') entry.unfinished++
      return notWhole(answer.failure)
    }
    const whole = leftOut === undefined
    let read = answer.value
    if (whole) {
      if (ran.kept?.taken === true) read = ran.kept.restore(read)
      else if (ran.kept?.taken === false) ran.kept.save(read)
      ctx.reads(ran.value.toolCalls)
    }
    ctx.addSignals(read.signals)
    const kept = ctx.keep(read.findings)
    const findings =
      pass === 'top-up'
        ? unrepeated(
            kept,
            ctx.found.flatMap((one) => (one.lens === 'top-up' ? one.findings : [])),
          )
        : kept
    ctx.found.push({ lens, findings })
    entry.ran++
    entry.findings += findings.length
    entry.readCalls += ran.value.toolCalls.filter((call) => call.tool === 'Read').length
    if (!whole) {
      const lost = alsoLost(entry.leftOut, leftOut)
      if (lost !== undefined) entry.leftOut = lost
      return notWhole(fail('bad-findings', leftOut.reason).failure)
    }
    finished++
    return true
  }

  /**
   * Why nothing of the change was read. Money that ran out in any pass makes it `budget`, whatever the other
   * passes did, with what was really spent: it is never tried again by itself.
   */
  function nothingRead(): BigStop {
    if (!broke && last !== null) return { stop: last }
    const { failure } = fail(
      'budget',
      'the large pull request ran out of money before a part finished',
    )
    const spent = ctx.spentUsd()
    const code = parts.filter((part) => part.kind !== 'skimmed').length
    return {
      stop: {
        failure: {
          ...failure,
          ...(partCap > 0 ? { big: wanted(big, partCap, code) } : {}),
          ...(spent > 0 ? { spentUsd: spent } : {}),
        },
        stage: last?.stage ?? 'correctness',
      },
    }
  }

  /** Whether the part that is running has spent its money. */
  const partSpent = (): boolean =>
    big.scope !== null && ctx.spentUsd() - big.scope.startSpent >= big.scope.totalUsd - SPENT_USD

  /** How many lists of the top-up were run, of every part. */
  let listsAsked = 0

  /** A part whose passes ran: what its lists are about, and what those passes cost. */
  type ReadPart = { files: readonly BigFile[]; diff: string; spentUsd: number }

  const unreadOf = (files: readonly BigFile[]): TopUpTarget[] => {
    const own = new Set(files.map((f) => comparablePath(f.path)))
    return topUpTargets(ctx.coverage()).filter((t) => own.has(comparablePath(t.path)))
  }

  /** Opens what every pass left unread of a part's files, as the ordinary review's top-up does (topUp.ts). */
  async function topUp({ files, diff }: ReadPart): Promise<BigStop | null> {
    let ended: BigStop | null = null
    /**
     * The passes a list shares the part's money with: one more than are still to run, so that the last of a round is
     * not given all that is left, and one that times out, which is charged all it was given, leaves a second ask.
     */
    const ahead = (left: number): PassName[] =>
      listAhead(
        left + 1,
        [],
        big.scope === null
          ? null
          : { totalUsd: big.scope.totalUsd, spentUsd: ctx.spentUsd() - big.scope.startSpent },
      )
    /** Whether a list after the review's first is not to be paid for: the checks after it come first. */
    const noMoneyFor = (left: number): boolean => {
      if (listsAsked === 0 || big.totalUsd === null || big.scope === null) return false
      const spent = ctx.spentUsd()
      const listUsd = passBudgetUsd({
        totalUsd: big.scope.totalUsd,
        spentUsd: spent - big.scope.startSpent,
        ahead: ahead(left),
      })
      return starvesTheChecks(listUsd, big.totalUsd - spent)
    }
    const lost = await inBatches({
      approval: ctx.forApproval,
      unread: () => unreadOf(files),
      gainless: async (left) =>
        stopped ||
        approvalLost ||
        partSpent() ||
        noMoneyFor(left) ||
        (await ctx.readingGainsNothing()),
      ask: async (batch, left) => {
        listsAsked++
        const before = partBroke
        partBroke = false
        const ran = await finder(
          'top-up',
          topUpPrompt({ title: author.title, diff }, batch),
          ahead(left),
          { timeoutMs: ctx.timeouts.topupMs },
        )
        const overCap = partBroke
        partBroke ||= before
        if (typeof ran === 'object') {
          ended = ran
          return 'stop'
        }
        if (ran) return 'read'
        return overCap ? 'stop' : 'failed'
      },
    })
    approvalLost ||= lost
    return ended
  }

  /**
   * The lists of every part, once all the parts have had their passes: a list takes no money from a part, and asks
   * for nothing any pass opened. They share what the parts left of their money (`spentByParts`), each part no more
   * than its own limit leaves; the share kept for what follows the parts stays. None runs for an approval that the
   * reading so far has already ruled out (`ruledOut`), and none once a file stays unread that no later part holds.
   */
  async function openTheRest(
    read: readonly ReadPart[],
    spentByParts: number,
    ruledOut: boolean,
  ): Promise<BigStop | null> {
    const forApproval = ctx.forApproval !== undefined
    if (!ctx.topUp || (forApproval && ruledOut)) return null
    const start = ctx.spentUsd()
    for (const [index, part] of read.entries()) {
      if (stopped || approvalLost || (await ctx.readingGainsNothing())) return null
      if (unreadOf(part.files).length === 0) continue
      const waiting = read.slice(index).filter((one) => unreadOf(one.files).length > 0).length
      const spent = ctx.spentUsd()
      const caps = [
        big.groupUsd === null ? null : Math.max(0, big.groupUsd - part.spentUsd),
        big.totalUsd === null
          ? null
          : Math.max(0, big.totalUsd * (1 - BIG_RESERVE_SHARE) - spentByParts - (spent - start)) /
            waiting,
      ].filter((cap): cap is number => cap !== null)
      big.scope = caps.length === 0 ? null : { totalUsd: Math.min(...caps), startSpent: spent }
      await ctx.standAside()
      const stop = await topUp(part)
      if (stop !== null) return stop
      // a file too large for one part has a piece in several: a later part's lists may still open it
      const later = new Set(read.slice(index + 1).flatMap((one) => one.files.map((f) => f.path)))
      approvalLost ||= forApproval && unreadOf(part.files).some(({ path }) => !later.has(path))
    }
    return null
  }

  /** The glance: what is left for the parts, or its least from what is kept aside. It costs little. */
  function startGlance(first: boolean): boolean {
    const spent = ctx.spentUsd()
    let share: number | null = null
    if (big.totalUsd !== null) {
      const forParts = big.totalUsd * (1 - BIG_RESERVE_SHARE) - spent
      if (forParts >= GLANCE_LEAST_USD) share = forParts
      else if (first || big.totalUsd - spent >= GLANCE_LEAST_USD) share = GLANCE_LEAST_USD
      else return false
    }
    const caps = [big.groupUsd, share].filter((cap): cap is number => cap !== null)
    big.scope = caps.length === 0 ? null : { totalUsd: Math.min(...caps), startSpent: spent }
    return true
  }

  /** Sets the money of the next part, of `left` still to run, and says whether there is enough to start it. */
  function startPart(left: number, first: boolean): boolean {
    const spent = ctx.spentUsd()
    const forParts = big.totalUsd === null ? null : big.totalUsd * (1 - BIG_RESERVE_SHARE) - spent
    const least = Math.min(PART_LEAST_USD, big.groupUsd ?? PART_LEAST_USD)
    if (!first && forParts !== null && forParts < least) return false
    const share =
      forParts === null
        ? null
        : Math.min(Math.max(least, forParts / left), Math.max(forParts, 0.01))
    const caps = [big.groupUsd, share].filter((cap): cap is number => cap !== null)
    big.scope = caps.length === 0 ? null : { totalUsd: Math.min(...caps), startSpent: spent }
    return true
  }

  // The diagnosis: it can only group files and ask for a closer read. Anything wrong with it means folders.
  const cap =
    big.totalUsd === null
      ? big.groupUsd
      : Math.min(DIAGNOSIS_MOST_USD, big.totalUsd * DIAGNOSIS_SHARE)
  const diagnose = (again: Again) => {
    big.scope = cap === null ? null : { totalUsd: Math.max(0.01, cap), startSpent: ctx.spentUsd() }
    return ctx.run(
      'diagnosis',
      diagnosisPrompt(big.files, author.title, author.body),
      ctx.timeouts.lensMs,
      ['diagnosis'],
      ctx.models.lens,
      ctx.efforts.lens,
      true,
      again,
    )
  }
  /** The diagnosis's answer, or what ends the review; a failure that does not is charged and gives no answer. */
  const answered = (ran: PassOutcome): BigStop | Extract<PassOutcome, { ok: true }> | null => {
    if (ran.ok) return ran
    if (ctx.hard.has(ran.failure.kind)) {
      return { stop: { failure: ran.failure, stage: 'diagnosis' } }
    }
    ctx.charge(ran)
    broke ||= ran.failure.kind === 'budget'
    return null
  }
  // on a new commit the kept plan is taken while it still serves the files
  const asked = answered(
    await diagnose({ same: '', usable: (kept) => planFrom(kept, big.files) !== null }),
  )
  if (asked !== null && 'stop' in asked) return asked
  const taken = asked?.kept?.taken === true ? asked.kept : null
  let diagnosis =
    asked === null
      ? null
      : taken === null
        ? parseDiagnosis(asked.value.text)
        : planFrom(asked.value.text, big.files)
  // Files it may ask to have read closer and was never shown: it is asked about them, and only that is used.
  const unlooked = diagnosis?.settled?.unlooked ?? []
  if (asked !== null && taken !== null && diagnosis !== null && unlooked.length > 0) {
    const second = answered(await diagnose({ same: '', taken: null }))
    if (second !== null && 'stop' in second) return second
    const answer = second === null ? null : parseDiagnosis(second.value.text)
    if (second !== null && answer !== null) {
      const asks = new Set(unlooked)
      const had = new Set(diagnosis.closer)
      const said = new Set(answer.closer)
      // in this answer's order: when not every one has room, it says which matters most now
      const closer = [
        ...answer.closer.filter((path) => asks.has(path) || had.has(path)),
        ...diagnosis.closer.filter((path) => !said.has(path)),
      ]
      diagnosis = { ...diagnosis, closer }
      if (second.kept?.taken === false) {
        second.kept.save(
          {
            diagnosis: lookedAt(
              asked.value.text,
              closer,
              big.files.filter((file) => asks.has(file.path)),
            ),
          },
          taken.createdAt,
        )
      }
    }
  }
  const plan = planBig(big.files, diagnosis)
  if (asked?.kept?.taken === false && diagnosis !== null) {
    asked.kept.save({
      diagnosis: JSON.stringify(keptPlanOf(plan, diagnosis.closer, big.files)),
    })
  }
  readOnly(big, new Set(plan.skimmed.map((f) => f.path)))

  const parts = partsOf(plan, ctx.trace)
  const told = { reviewMd: ctx.reviewMd, notes: ctx.notes, memory: ctx.memory }
  /** Paths with lines in a part no pass finished for, and paths a finished pass was shown some of. */
  const unshown = new Set<string>()
  const shown = new Set<string>()
  let outOfMoney = false
  let paid = 0
  let groupsRan = 0
  let partsRan = 0
  let skimmedSeen = false
  /** The most one part could spend, for the message when none finished a pass within it. */
  let partCap = 0
  const inPart = new Set<string>()
  const deepReads: string[] = []
  /** The parts that were read, in order, for the lists that come after them all. */
  const readParts: ReadPart[] = []

  /** The passes of a part, with the prompt each is given. */
  function asksOf(part: Part): Ask[] {
    const diff = diffOf(part.files)
    const paths = [...new Set(part.files.filter((f) => f.status !== 'deleted').map((f) => f.path))]
    const input = { title: author.title, diff }
    const about = { ...author, diff, paths }
    const map = `\n\n${mapBlock(plan, part.kind === 'group' ? part.at : null)}`
    const asks = { ...about, notes: ctx.notes, repoMemory: ctx.memory }
    return part.passes.map((pass): Ask => {
      const alone =
        pass === 'trace'
          ? tracePrompt(asks)
          : pass === 'correctness'
            ? reviewerPrompt({
                ...input,
                paths,
                reviewMd: ctx.reviewMd,
                notes: ctx.notes,
                repoMemory: ctx.memory,
              })
            : pass === 'intent'
              ? intentPrompt(asks)
              : pass === 'security'
                ? securityPrompt({ ...input, paths, notes: ctx.notes })
                : pass === 'scrutiny'
                  ? scrutinyPrompt(input, riskFiles(paths), ctx.notes)
                  : pass === 'lighter'
                    ? lighterPrompt(part.files, author.title, told)
                    : skimmedPrompt(part.files, author.title, told)
      // The map of the other parts changes with any commit, and so do the commit messages, which are context to
      // the trace; comparing them with the code is the intent pass's job, so a new message runs that one again.
      const same =
        pass === 'trace' ? tracePrompt({ ...asks, commitMessages: [], commitsCut: false }) : alone
      return {
        pass,
        prompt: pass === 'skimmed' ? alone : alone + map,
        how: {
          same,
          ...(pass === 'trace'
            ? {
                model: ctx.models.trace,
                effort: ctx.efforts.trace,
                timeoutMs: ctx.timeouts.traceMs,
              }
            : pass === 'skimmed'
              ? { noTools: true }
              : {}),
        },
      }
    })
  }

  // What an earlier review finished is looked for before any money is counted: it costs nothing.
  const found: (TakenPass | null)[][] = []
  for (const part of parts) {
    const own: (TakenPass | null)[] = []
    for (const { pass, prompt, how } of asksOf(part)) {
      own.push(
        await ctx.find(
          pass,
          prompt,
          modelOf(how),
          how.effort ?? ctx.efforts.lens,
          how.noTools,
          againOf(how),
        ),
      )
    }
    found.push(own)
  }
  const pays = found.map((own) => own.includes(null))
  /** How many parts from `index` on still have something to pay. */
  const toPay = (index: number): number => pays.slice(index).filter(Boolean).length
  /** Leaves the part that is running no money: what is not kept of it is not run. */
  const noMoney = (): void => {
    big.scope = { totalUsd: 0, startSpent: ctx.spentUsd() }
  }

  for (const [index, part] of parts.entries()) {
    const hide = (): void => {
      if (part.kind !== 'skimmed') for (const file of part.files) unshown.add(file.path)
    }
    if (stopped) {
      hide()
      continue
    }
    const kept = found[index] ?? []
    const owes = pays[index] === true
    const ready =
      !owes ||
      (part.kind === 'skimmed' ? startGlance(paid === 0) : startPart(toPay(index), paid === 0))
    if (!ready) {
      outOfMoney = true
      noMoney()
      if (kept.every((one) => one === null)) {
        hide()
        continue
      }
    }
    if (!owes) big.scope = null
    else if (ready) {
      // only before a part that is going to run: parts there is no money for give no gap
      if (paid > 0) await ctx.standAside()
      paid++
      if (part.kind !== 'skimmed') partCap = Math.max(partCap, big.scope?.totalUsd ?? 0)
    }
    partBroke = false
    const spentBefore = ctx.spentUsd()
    const diff = diffOf(part.files)
    const paths = [...new Set(part.files.filter((f) => f.status !== 'deleted').map((f) => f.path))]
    let read = 0
    const main: PassName = part.kind === 'group' ? 'correctness' : 'lighter'
    let mainRan = false
    /** The part's trace is a reading of an earlier commit: it is not the second reading of this one. */
    let oldTrace = false
    const asks = asksOf(part)
    for (const [at, { pass, prompt, how }] of asks.entries()) {
      const taken = kept[at] ?? null
      if (taken === null && (stopped || !ready || (at > 0 && partSpent()))) {
        unfinished = true
        continue
      }
      // this pass and those still to be paid for: a taken one shares in no money
      const ahead = part.passes
        .slice(at)
        .filter((_, i) => i === 0 || (kept[at + i] ?? null) === null)
      const ran = await finder(pass, prompt, ahead, { ...how, taken })
      if (typeof ran === 'object') return ran
      if (ran) read++
      if (ran && pass === main) mainRan = true
      if (ran && pass === 'trace') oldTrace = taken?.earlier === true
    }
    if (part.kind !== 'skimmed' && !mainRan) for (const file of part.files) inPart.add(file.path)
    if (part.kind === 'skimmed') skimmedSeen = read > 0
    else if (read === 0) {
      // Money, not a failure, is why this part's files were not read.
      outOfMoney ||= partBroke
      hide()
    } else {
      partsRan++
      if (part.kind === 'group') groupsRan++
      for (const file of part.files) shown.add(file.path)
      const readDeeply = ctx.traceIsDeep && part.passes.includes('trace') && !oldTrace
      if (!readDeeply) {
        const map = `\n\n${mapBlock(plan, part.kind === 'group' ? part.at : null)}`
        const about = { ...author, diff, paths, notes: ctx.notes, repoMemory: ctx.memory }
        deepReads.push(tracePrompt(about) + map)
      }
      readParts.push({ files: part.files, diff, spentUsd: ctx.spentUsd() - spentBefore })
    }
  }

  // Nothing of the change was read: a failed review, not a review to post.
  if (partsRan === 0 && parts.some((part) => part.kind !== 'skimmed')) return nothingRead()

  big.scope = null
  const spentByParts = ctx.spentUsd()
  let acrossDone = false
  // Over skimmed files alone there is nothing to read together.
  if (finished > 0 && parts.some((part) => part.kind !== 'skimmed')) {
    await ctx.standAside()
    const sofar = ctx.found.flatMap((one) => one.findings)
    const ran = await finder(
      'across',
      acrossPrompt(plan, sofar, author.title, told),
      ['across', ...ctx.after],
      { model: ctx.models.trace, effort: ctx.efforts.across, timeoutMs: ctx.timeouts.traceMs },
    )
    if (typeof ran === 'object') return ran
    acrossDone = ran
  }

  const cut = new Set(
    [...plan.groups.flatMap((g) => g.files), ...plan.lighter.flat()]
      .filter((f) => f.cut === true)
      .map((f) => f.path),
  )
  // each of these holds the approval, however much more is opened
  const ruledOut =
    unfinished ||
    !acrossDone ||
    !ctx.trace ||
    unshown.size > 0 ||
    cut.size > 0 ||
    (plan.skimmed.length > 0 && !skimmedSeen)
  const ended = await openTheRest(readParts, spentByParts, ruledOut)
  if (ended !== null) return ended
  big.scope = null

  const order: LensName[] = [
    'trace',
    'correctness',
    'intent',
    'security',
    'scrutiny',
    'top-up',
    'lighter',
    'skimmed',
    'across',
  ]
  for (const lens of order) {
    const entry = tallies.get(lens)
    if (entry === undefined) continue
    const { ran, unfinished: lists, unusable, ...figures } = entry
    ctx.records.push(
      ran > 0
        ? { lens, ran: true, ...figures, ...(lists === 0 ? {} : { unfinished: lists }) }
        : {
            lens,
            ran: false,
            why: 'did not finish',
            ...(unusable === undefined ? {} : { unusable }),
          },
    )
  }
  return {
    plan,
    notReached: [...unshown].filter((path) => !shown.has(path)),
    linesNotShown: [...new Set([...[...unshown].filter((path) => shown.has(path)), ...cut])],
    outOfMoney,
    groupsRan,
    unfinished,
    stopped,
    skimmedSeen,
    inPart: [...inPart],
    acrossDone,
    traceOff: !ctx.trace,
    deepReads,
  }
}

const folderOfFile = (path: string): string => `${path.slice(0, path.lastIndexOf('/') + 1) || './'}`

/** `paths` counted by folder against all the files of that folder in `all`, in the order the folders first appear. */
function byFolderOf(paths: readonly string[], all: ReadonlyMap<string, number>): FolderCount[] {
  const counts = new Map<string, number>()
  for (const path of paths) {
    const folder = folderOfFile(path)
    counts.set(folder, (counts.get(folder) ?? 0) + 1)
  }
  return [...counts].map(([folder, count]) => ({ folder, count, of: all.get(folder) ?? count }))
}

const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`

/**
 * What the review says about how it was read, and why it may not be approved. Counted from what was opened;
 * counts and fixed words only, no text of anyone's.
 */
export function bigRead(done: BigDone, coverage: Coverage, unchecked: boolean): BigRead {
  const { plan } = done
  const notReached = new Set(done.notReached.map(comparablePath))
  const opened = new Set(coverage.filesCovered.map(comparablePath))
  const binary = new Set(
    [
      ...coverage.notOpened.filter((f) => f.reason === 'binary').map((f) => f.path),
      ...coverage.required.filter((f) => f.unreadable !== undefined).map((f) => f.path),
    ].map(comparablePath),
  )
  const counts = { full: 0, lighter: 0, deleted: 0, binary: 0 }
  const half = new Set([...done.inPart, ...done.linesNotShown].map(comparablePath))
  const inPart: string[] = []
  const files = new Map(
    [...plan.groups.flatMap((g) => g.files), ...plan.lighter.flat()].map((f) => [f.path, f]),
  )
  let unopened = 0
  for (const file of files.values()) {
    const key = comparablePath(file.path)
    if (notReached.has(key)) continue
    if (file.status === 'deleted') counts.deleted++
    else if (binary.has(key)) counts.binary++
    else if (opened.has(key) && !half.has(key)) counts[file.level === 'full' ? 'full' : 'lighter']++
    else inPart.push(file.path)
  }
  for (const file of coverage.required) {
    if (!file.covered && !notReached.has(comparablePath(file.path))) unopened++
  }
  const skimmed = plan.skimmed.length
  const said = [
    counts.full > 0
      ? `${many(counts.full, 'file', 'files')} read in full in ${many(done.groupsRan, 'group', 'groups')}`
      : '',
    counts.lighter > 0
      ? `${many(counts.lighter, 'test or document', 'tests and documents')} read lightly`
      : '',
    inPart.length > 0 ? `${many(inPart.length, 'file', 'files')} read in part` : '',
    counts.deleted > 0 ? `${many(counts.deleted, 'deleted file', 'deleted files')}` : '',
    counts.binary > 0
      ? `${many(counts.binary, 'image or other binary', 'images and other binaries')} not opened`
      : '',
    skimmed > 0
      ? `${many(skimmed, 'file', 'files')} of recorded data, lock files or installed packages ${done.skimmedSeen ? 'only skimmed' : 'not looked at'}`
      : '',
    done.notReached.length > 0 ? `${done.notReached.length} not reached` : '',
  ].filter((part) => part !== '')
  const lines = [
    `A large pull request, reviewed in parts: ${said.join(', ')}.`,
    ...(done.stopped
      ? ['Claude stopped answering part way through, so no more of it was reviewed.']
      : []),
    ...(done.linesNotShown.length > 0
      ? ['Some changed lines of it were not shown to any pass.']
      : []),
    ...(done.unfinished || (files.size > 0 && !done.acrossDone)
      ? [
          'Some passes did not finish or could not be read whole, so parts of it are less reviewed than others.',
        ]
      : []),
    ...(unchecked ? ['The checks of its findings did not finish or could not be read whole.'] : []),
  ]
  const nothingClose = files.size === 0
  const nothingLooked = nothingClose && !done.skimmedSeen
  const unseen = skimmed > 0 && !done.skimmedSeen
  const installed = [...files.keys(), ...plan.skimmed.map((f) => f.path)].some(
    (path) => installedAt(path.split('/')) >= 0,
  )
  const unfinished = done.unfinished || (!nothingClose && !done.acrossDone) || unchecked
  const holds: [boolean, BigHold][] = [
    [nothingClose, 'big_data_only'],
    [done.stopped, 'big_stopped'],
    [done.notReached.length > 0 || done.linesNotShown.length > 0 || unseen, 'big_not_reached'],
    [unopened > 0, 'big_unopened'],
    [installed, 'big_installed'],
    [unfinished, 'big_pass_failed'],
    [done.traceOff, 'big_trace_off'],
  ]
  const readCount = counts.full + counts.lighter + counts.deleted
  const partial = done.notReached.length > 0 || done.linesNotShown.length > 0 || unseen
  const totals = new Map<string, number>()
  for (const path of files.keys()) {
    totals.set(folderOfFile(path), (totals.get(folderOfFile(path)) ?? 0) + 1)
  }
  return {
    shape: plan.shape,
    byFolder: plan.byFolder,
    unread: byFolderOf(done.notReached, totals),
    lines,
    hold: holds.find(([applies]) => applies)?.[1] ?? null,
    partial: partial ? readCount : null,
    read: { full: counts.full, lightly: counts.lighter, inPart: inPart.length },
    nothingLooked,
    inPart,
    outOfMoney: done.outOfMoney,
    groups: done.groupsRan,
    notReached: done.notReached,
    skimmed: plan.skimmed.map((f) => f.path),
  }
}
