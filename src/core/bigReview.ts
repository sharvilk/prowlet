// The finder passes of a big pull request, in place of the ordinary ones. The panel calls `runBigFinders` and
// then carries on as for any review: follow-up, cross-examination, verifier, tie-break, one result.
//
//   diagnosis (no tools) ─► plan (bigPlan.ts)
//     ─► each group: trace, lenses, top-up on its own part of the diff, with a map of the rest
//     ─► tests and documents, a lighter pass of their own
//     ─► recorded data and the like, one glance with no tools
//     ─► one pass across the groups
//
// Money: the whole review has `big_review_budget_usd`, each group at most `review_budget_usd`, and a quarter of
// the whole is kept for the pass across and the checks. When the rest is spent no new group starts. A group that
// fails, or never starts, leaves its files named as not reached and the pull request not approved. Only what ends
// any review ends this one (a stop, a moved head, a limit, the tripwire), and a run in which no finder finished.

import { bigFacts, isBig } from './bigFacts.js'
import type { BigBar, BigFile } from './bigFacts.js'
import { parseDiagnosis, planBig } from './bigPlan.js'
import type { BigPlan } from './bigPlan.js'
import {
  acrossPrompt,
  diagnosisPrompt,
  diffOf,
  lighterPrompt,
  mapBlock,
  skimmedPrompt,
} from './bigPrompts.js'
import type { PassName } from './budget.js'
import type { Coverage } from './coverage.js'
import { comparablePath } from './diffParse.js'
import type { ParsedDiff } from './diffParse.js'
import type { EngineFailure, FailureKind } from './engineTypes.js'
import { riskFiles } from './fileKinds.js'
import type { Finding, TextSignals } from './findings.js'
import type { BigRead, LensName, LensRecord, PassRecord } from './panelResult.js'
import { parseFindings } from './passOutput.js'
import {
  intentPrompt,
  reviewerPrompt,
  scrutinyPrompt,
  securityPrompt,
  topUpPrompt,
  tracePrompt,
} from './prompts.js'
import type { IntentInput, PromptNote, TopUpTarget } from './prompts.js'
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
/** A group is not started with less than this share of the whole left to the groups. */
const LEAST_GROUP_SHARE = 0.02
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
  const run: BigRun = { files, groupUsd, totalUsd: options.budgetUsd, paths: [], diff, scope: null }
  readOnly(run, new Set(files.filter((f) => f.level === 'skimmed').map((f) => f.path)))
  return run
}

/** Leaves the skimmed files out of what coverage expects to be read. */
function readOnly(run: BigRun, skimmed: ReadonlySet<string>): void {
  const out = new Set([...skimmed].map(comparablePath))
  run.paths = run.files.map((f) => f.path).filter((path) => !skimmed.has(path))
  run.diff = { ...run.diff, files: run.diff.files.filter((f) => !out.has(comparablePath(f.path))) }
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

export type PassOutcome =
  | { ok: true; value: StreamRun; chargedUsd: number }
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
  ): Promise<PassOutcome>
  /** Adds what a failed pass cost and records it. */
  charge(failed: Extract<PassOutcome, { ok: false }>): void
  spentUsd(): number
  hard: ReadonlySet<FailureKind>
  author: IntentInput
  reviewMd: ReviewMd | null
  notes: readonly PromptNote[]
  memory: readonly RepoMemoryText[]
  diff: ParsedDiff
  models: { lens: string | null; trace: string | null }
  efforts: { lens: Effort; trace: Effort }
  timeouts: { traceMs: number; lensMs: number; topupMs: number }
  trace: boolean
  topUp: boolean
  keep(findings: readonly Finding[]): Finding[]
  addSignals(signals: TextSignals): void
  reads(calls: readonly ToolCall[]): void
  coverage(): Coverage
  /** The passes that still come after the finders, which the money for the pass across is shared with. */
  after: PassName[]
  found: { lens: LensName; findings: Finding[] }[]
  records: LensRecord[]
}

export type BigDone = {
  plan: BigPlan
  /** Paths of files no finder was given. */
  notReached: string[]
  unfinished: boolean
  acrossDone: boolean
  traced: boolean
}

export type BigStop = { stop: { failure: EngineFailure; stage: PassName } }

type Tally = { findings: number; costUsd: number; readCalls: number; ran: number }

export async function runBigFinders(ctx: BigContext): Promise<BigDone | BigStop> {
  const { big, author } = ctx
  const tallies = new Map<LensName, Tally>()
  let unfinished = false
  let finished = 0
  let traced = false
  let traceFailed = false
  let last = null as { failure: EngineFailure; stage: PassName } | null

  const tally = (lens: LensName): Tally => {
    const known = tallies.get(lens) ?? { findings: 0, costUsd: 0, readCalls: 0, ran: 0 }
    tallies.set(lens, known)
    return known
  }

  /** One finder pass. `stop` ends the review; `false` says it did not finish. */
  async function finder(
    pass: PassName,
    lens: LensName,
    prompt: string,
    ahead: PassName[],
    how: { model?: string | null; effort?: Effort; timeoutMs?: number; noTools?: boolean } = {},
  ): Promise<boolean | BigStop> {
    const ran = await ctx.run(
      pass,
      prompt,
      how.timeoutMs ?? ctx.timeouts.lensMs,
      ahead,
      how.model === undefined ? ctx.models.lens : how.model,
      how.effort ?? ctx.efforts.lens,
      how.noTools,
    )
    const entry = tally(lens)
    if (!ran.ok) {
      if (ctx.hard.has(ran.failure.kind)) return { stop: { failure: ran.failure, stage: pass } }
      ctx.charge(ran)
      last = { failure: ran.failure, stage: pass }
      unfinished = true
      return false
    }
    entry.costUsd += ran.chargedUsd
    const answer = parseFindings(ran.value.text, ctx.diff, { pass: 'reviewer', lens })
    if (!answer.ok) {
      last = { failure: answer.failure, stage: pass }
      unfinished = true
      return false
    }
    ctx.addSignals(answer.value.signals)
    ctx.reads(ran.value.toolCalls)
    const findings = ctx.keep(answer.value.findings)
    ctx.found.push({ lens, findings })
    entry.ran++
    entry.findings += findings.length
    entry.readCalls += ran.value.toolCalls.filter((call) => call.tool === 'Read').length
    finished++
    return true
  }

  /** Opens what the part's passes left unread of its files, as the ordinary review's top-up does. */
  async function topUp(files: readonly BigFile[], diff: string): Promise<BigStop | null> {
    if (!ctx.topUp) return null
    const own = new Set(files.map((f) => comparablePath(f.path)))
    const targets: TopUpTarget[] = ctx
      .coverage()
      .required.filter(
        (f) => !f.covered && f.unreadable === undefined && own.has(comparablePath(f.path)),
      )
      .map((f) => ({
        path: f.path,
        hunks: f.hunks.filter((h) => !h.covered).map(({ start, end }) => ({ start, end })),
      }))
    if (targets.length === 0) return null
    const ran = await finder(
      'top-up',
      'top-up',
      topUpPrompt({ title: author.title, diff }, targets),
      ['top-up'],
      { timeoutMs: ctx.timeouts.topupMs },
    )
    return typeof ran === 'object' ? ran : null
  }

  /** Sets the budget of the next part and says whether there is money to start it. */
  function startPart(first: boolean): boolean {
    const spent = ctx.spentUsd()
    const forParts = big.totalUsd === null ? null : big.totalUsd * (1 - BIG_RESERVE_SHARE) - spent
    if (!first && forParts !== null && forParts <= (big.totalUsd ?? 0) * LEAST_GROUP_SHARE) {
      return false
    }
    const caps = [big.groupUsd, forParts].filter((cap): cap is number => cap !== null)
    big.scope =
      caps.length === 0 ? null : { totalUsd: Math.max(0.01, Math.min(...caps)), startSpent: spent }
    return true
  }

  // The diagnosis: it can only group files and ask for a closer read. Anything wrong with it means folders.
  const cap =
    big.totalUsd === null
      ? big.groupUsd
      : Math.min(DIAGNOSIS_MOST_USD, big.totalUsd * DIAGNOSIS_SHARE)
  big.scope = cap === null ? null : { totalUsd: Math.max(0.01, cap), startSpent: ctx.spentUsd() }
  const asked = await ctx.run(
    'diagnosis',
    diagnosisPrompt(big.files, author.title, author.body),
    ctx.timeouts.lensMs,
    ['diagnosis'],
    ctx.models.lens,
    ctx.efforts.lens,
    true,
  )
  if (!asked.ok) {
    if (ctx.hard.has(asked.failure.kind)) {
      return { stop: { failure: asked.failure, stage: 'diagnosis' } }
    }
    ctx.charge(asked)
  }
  const plan = planBig(big.files, asked.ok ? parseDiagnosis(asked.value.text) : null)
  readOnly(big, new Set(plan.skimmed.map((f) => f.path)))

  const notReached: BigFile[] = []
  let started = 0
  const openable = (files: readonly BigFile[]): string[] =>
    files.filter((f) => f.status !== 'deleted').map((f) => f.path)

  for (const [index, group] of plan.groups.entries()) {
    if (!startPart(started === 0)) {
      notReached.push(...group.files)
      continue
    }
    started++
    const diff = diffOf(group.files)
    const input = { title: author.title, diff }
    const paths = openable(group.files)
    const told = { ...author, diff, paths }
    const risk = riskFiles(group.files.map((f) => f.path))
    const map = `\n\n${mapBlock(plan, index)}`
    const lenses: LensName[] = [
      ...(ctx.trace ? (['trace'] as const) : []),
      'correctness',
      'intent',
      'security',
      ...(risk.length > 0 ? (['scrutiny'] as const) : []),
    ]
    let read = 0
    for (const [at, lens] of lenses.entries()) {
      const prompt =
        lens === 'trace'
          ? tracePrompt({ ...told, notes: ctx.notes, repoMemory: ctx.memory })
          : lens === 'correctness'
            ? reviewerPrompt({
                ...input,
                paths,
                reviewMd: ctx.reviewMd,
                notes: ctx.notes,
                repoMemory: ctx.memory,
              })
            : lens === 'intent'
              ? intentPrompt({ ...told, notes: ctx.notes, repoMemory: ctx.memory })
              : lens === 'security'
                ? securityPrompt({ ...input, paths, notes: ctx.notes })
                : scrutinyPrompt(input, risk, ctx.notes)
      const ran = await finder(
        lens as PassName,
        lens,
        prompt + map,
        lenses.slice(at) as PassName[],
        lens === 'trace'
          ? { model: ctx.models.trace, effort: ctx.efforts.trace, timeoutMs: ctx.timeouts.traceMs }
          : {},
      )
      if (typeof ran === 'object') return ran
      if (ran) read++
      if (lens === 'trace') {
        if (ran) traced = true
        else traceFailed = true
      }
      // A part that has spent its money is over: the passes left would be given a cent each.
      if (!ran && last?.failure.kind === 'budget') break
    }
    if (read === 0) notReached.push(...group.files)
    else {
      const stop = await topUp(group.files, diff)
      if (stop !== null) return stop
    }
  }

  for (const batch of plan.lighter) {
    if (!startPart(started === 0)) {
      notReached.push(...batch)
      continue
    }
    started++
    const ran = await finder(
      'lighter',
      'correctness',
      `${lighterPrompt(batch, author.title)}\n\n${mapBlock(plan, null)}`,
      ['lighter'],
    )
    if (typeof ran === 'object') return ran
    if (!ran) notReached.push(...batch)
    else {
      const stop = await topUp(batch, diffOf(batch))
      if (stop !== null) return stop
    }
  }

  let glanced = false
  if (plan.skimmed.length > 0 && startPart(started === 0)) {
    const ran = await finder(
      'skimmed',
      'correctness',
      skimmedPrompt(plan.skimmed, author.title),
      ['skimmed'],
      { noTools: true },
    )
    if (typeof ran === 'object') return ran
    glanced = ran
  }
  if (plan.skimmed.length > 0 && !glanced) unfinished = true

  big.scope = null
  let acrossDone = false
  if (finished > 0) {
    const sofar = ctx.found.flatMap((one) => one.findings)
    const ran = await finder(
      'across',
      'correctness',
      acrossPrompt(plan, sofar, author.title),
      ['across', ...ctx.after],
      { model: ctx.models.trace, effort: ctx.efforts.trace, timeoutMs: ctx.timeouts.traceMs },
    )
    if (typeof ran === 'object') return ran
    acrossDone = ran
  }
  // Nothing at all was read: that is a failed review, to be tried again, not a review to post.
  if (finished === 0 && last !== null) return { stop: last }

  const order: LensName[] = ['trace', 'correctness', 'intent', 'security', 'scrutiny', 'top-up']
  for (const lens of order) {
    const entry = tallies.get(lens)
    if (entry === undefined) continue
    const { ran, ...figures } = entry
    ctx.records.push(
      ran > 0 ? { lens, ran: true, ...figures } : { lens, ran: false, why: 'did not finish' },
    )
  }
  return {
    plan,
    notReached: notReached.map((f) => f.path),
    unfinished,
    acrossDone,
    traced: traced && !traceFailed,
  }
}

const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`

/** What the review says about how it was read, and whether it may be approved. Counts only: no text of anyone's. */
export function bigRead(done: BigDone, coverage: Coverage): BigRead {
  const { plan } = done
  // A file counts as read only when a pass opened it: one not reached, or worked from the diff alone, does not.
  const missed = new Set(
    [...done.notReached, ...coverage.required.filter((f) => !f.covered).map((f) => f.path)].map(
      comparablePath,
    ),
  )
  const read = (files: readonly BigFile[]): number =>
    files.filter((f) => !missed.has(comparablePath(f.path))).length
  const full = read(plan.groups.flatMap((group) => group.files))
  const lighter = read(plan.lighter.flat())
  const skimmed = plan.skimmed.length
  const incomplete =
    done.unfinished ||
    !done.acrossDone ||
    !done.traced ||
    missed.size > 0 ||
    plan.groups.length + plan.lighter.length === 0
  const lines = [
    `A large pull request, reviewed in parts: ${many(full, 'file', 'files')} read in full in ${many(plan.groups.length, 'group', 'groups')}, ${many(lighter, 'test or document', 'tests and documents')} read lightly, and ${many(skimmed, 'file', 'files')} of recorded data, generated, vendored or lock files only skimmed.`,
    ...(done.unfinished || !done.acrossDone
      ? ['Some passes did not finish, so parts of it are less reviewed than others.']
      : []),
  ]
  return { lines, incomplete, notReached: done.notReached }
}
