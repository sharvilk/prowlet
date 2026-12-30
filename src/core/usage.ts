// What one `claude -p` run says it used, read from the run's own `result` line. Every field is kept only when it is
// there and of the right type; a missing or odd one is simply absent, never a failure of the review. Nothing here
// reads an assistant or a user line.
//
//   result line ──readUsage──► RunUsage { tokens, costUsd, turns, durations, models[] }
//   RunUsage[] of one attempt ──sumUsage──► the attempt's totals (what `usage`, `status` and `log` print)
//
// The token counts are the sums of the per-model counts in the line's `modelUsage` (keyed by model name, each entry
// holding `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens` and `costUSD`), because that
// object covers every model the run used and is the scope `total_cost_usd` is for. The line's top-level `usage` object
// (`input_tokens`, `output_tokens`, `cache_creation_input_tokens`, `cache_read_input_tokens`) covers the main thread
// only, so it is used, all four counts together, only when `modelUsage` is absent or not well formed; the two sources
// are never mixed per column. The cost is `total_cost_usd`: what `claude` reports for the same usage at API prices, a
// measure of usage on a subscription and not a bill.

import type { PassName } from './budget.js'
import { isRecord, wholeNumber } from './jsonShape.js'
import type { DeepTraceBudget } from './panelResult.js'

/** One model's share of a run. */
export type ModelUsage = {
  model: string
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null
}

/** What one run used; a field `claude` did not report (or reported in a shape nobody trusts) is null. */
export type RunUsage = {
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null
  turns: number | null
  durationMs: number | null
  apiDurationMs: number | null
  models: ModelUsage[]
}

/** One pass of a review attempt and what it used. */
export type PassUsage = {
  pass: PassName
  usage: RunUsage
  /** Calls to PRowlet's lookup tools; absent when the pass made none. Not stored with the usage figures. */
  lookups?: number
  /** The pass ran a second time, this being that run, because its first answer could not be read. Not stored. */
  askedAgain?: true
}

/** The most models kept for one run: a real run names one or two. */
const MAX_MODELS = 8
/** The longest model name kept; a longer one is not a model name. */
export const MODEL_NAME_MAX = 100
/** What a model name may hold: letters, digits and `. _ : - [ ]` (`opus[1m]`, an id with a `:`). */
const MODEL_NAME = /^[A-Za-z0-9._:[\]-]+$/

/** A dollar amount or a duration: a finite number, zero or more. */
function amount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function modelsOf(value: unknown): ModelUsage[] {
  if (!isRecord(value)) return []
  const models: ModelUsage[] = []
  for (const [model, entry] of Object.entries(value)) {
    if (models.length >= MAX_MODELS) break
    if (model.length > MODEL_NAME_MAX || !MODEL_NAME.test(model) || !isRecord(entry)) continue
    models.push({
      model,
      inputTokens: wholeNumber(entry['inputTokens']),
      outputTokens: wholeNumber(entry['outputTokens']),
      cacheReadTokens: wholeNumber(entry['cacheReadInputTokens']),
      cacheWriteTokens: wholeNumber(entry['cacheCreationInputTokens']),
      costUsd: amount(entry['costUSD']),
    })
  }
  return models
}

function sumOf(values: readonly (number | null)[]): number | null {
  const known = values.filter((v): v is number => v !== null)
  return known.length === 0 ? null : known.reduce((a, b) => a + b, 0)
}

/** The usage a parsed `result` line reports. Never throws; a line that says nothing gives all nulls. */
export function readUsage(line: unknown): RunUsage {
  const record = isRecord(line) ? line : {}
  const usage = isRecord(record['usage']) ? record['usage'] : {}
  const models = modelsOf(record['modelUsage'])
  // Well formed: at least one model, every entry kept (none dropped for its name or for the cap) with all four counts.
  const entries = isRecord(record['modelUsage']) ? Object.keys(record['modelUsage']).length : 0
  const wellFormed =
    models.length > 0 &&
    models.length === entries &&
    models.every(
      (m) =>
        m.inputTokens !== null &&
        m.outputTokens !== null &&
        m.cacheReadTokens !== null &&
        m.cacheWriteTokens !== null,
    )
  const tokens = (key: string, pick: (m: ModelUsage) => number | null): number | null =>
    wellFormed ? sumOf(models.map(pick)) : wholeNumber(usage[key])
  return {
    inputTokens: tokens('input_tokens', (m) => m.inputTokens),
    outputTokens: tokens('output_tokens', (m) => m.outputTokens),
    cacheReadTokens: tokens('cache_read_input_tokens', (m) => m.cacheReadTokens),
    cacheWriteTokens: tokens('cache_creation_input_tokens', (m) => m.cacheWriteTokens),
    costUsd: amount(record['total_cost_usd']),
    turns: wholeNumber(record['num_turns']),
    durationMs: amount(record['duration_ms']),
    apiDurationMs: amount(record['duration_api_ms']),
    models,
  }
}

/** A run that reported nothing: a pass cut off before `claude` printed its result line, or one whose line said nothing. */
export const NO_USAGE: RunUsage = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
  turns: null,
  durationMs: null,
  apiDurationMs: null,
  models: [],
}

/** True when the run reported nothing worth keeping. */
export function isEmptyUsage(usage: RunUsage): boolean {
  return (
    usage.models.length === 0 &&
    [
      usage.inputTokens,
      usage.outputTokens,
      usage.cacheReadTokens,
      usage.cacheWriteTokens,
      usage.costUsd,
      usage.turns,
      usage.durationMs,
      usage.apiDurationMs,
    ].every((v) => v === null)
  )
}

/**
 * True when a run reported something but its dollars may not match its tokens: it has no `total_cost_usd`, or its
 * tokens came from the top-level `usage` (main thread only) because `modelUsage` was missing or not well formed,
 * which shows as no model, or a model with a missing count. Read from the stored fields, so a model dropped for its
 * name from an otherwise complete `modelUsage` is the one case it cannot see.
 */
export function isPartialUsage(
  usage: Pick<
    RunUsage,
    'models' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'costUsd'
  > &
    Partial<RunUsage>,
): boolean {
  if (isEmptyUsage({ ...NO_USAGE, ...usage })) return false
  return (
    usage.costUsd === null ||
    usage.models.length === 0 ||
    usage.models.some(
      (m) =>
        m.inputTokens === null ||
        m.outputTokens === null ||
        m.cacheReadTokens === null ||
        m.cacheWriteTokens === null,
    )
  )
}

/**
 * Sums of runs. A figure is the sum of the runs that reported it, and null (unknown, shown as `-`) when none did, so
 * a run that reported no cost never shows as `$0.00`. `unreportedPasses` counts the runs that reported nothing at all;
 * `partialPasses` counts the runs that reported something partial (see `isPartialUsage`), whose figures understate or
 * mismatch.
 */
export type UsageTotals = {
  passes: number
  unreportedPasses: number
  partialPasses: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  costUsd: number | null
  durationMs: number | null
  /** Distinct model names, in the order first seen. */
  models: string[]
}

export const NO_TOTALS: UsageTotals = {
  passes: 0,
  unreportedPasses: 0,
  partialPasses: 0,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  costUsd: null,
  durationMs: null,
  models: [],
}

/** Adds two figures; unknown only when both are. */
export function addKnown(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : a + b
}

/**
 * The runs of one pass in one attempt as one row. When one of them reported nothing, or not everything, the row keeps a
 * model entry with no counts: that is what marks its sums as incomplete (see `isPartialUsage`).
 */
function combineRuns(runs: readonly RunUsage[]): RunUsage {
  const reported = runs.flatMap((run) => run.models)
  const names = [...new Set(reported.map((m) => m.model))]
  const total = (figure: (run: RunUsage) => number | null): number | null => sumOf(runs.map(figure))
  const row: RunUsage = {
    inputTokens: total((run) => run.inputTokens),
    outputTokens: total((run) => run.outputTokens),
    cacheReadTokens: total((run) => run.cacheReadTokens),
    cacheWriteTokens: total((run) => run.cacheWriteTokens),
    costUsd: total((run) => run.costUsd),
    turns: total((run) => run.turns),
    durationMs: total((run) => run.durationMs),
    apiDurationMs: total((run) => run.apiDurationMs),
    models: names.map((model) => {
      const own = reported.filter((m) => m.model === model)
      return {
        model,
        inputTokens: sumOf(own.map((m) => m.inputTokens)),
        outputTokens: sumOf(own.map((m) => m.outputTokens)),
        cacheReadTokens: sumOf(own.map((m) => m.cacheReadTokens)),
        cacheWriteTokens: sumOf(own.map((m) => m.cacheWriteTokens)),
        costUsd: sumOf(own.map((m) => m.costUsd)),
      }
    }),
  }
  const incomplete = runs.some((run) => isEmptyUsage(run) || isPartialUsage(run))
  const [first] = names
  if (!incomplete || first === undefined || isPartialUsage(row)) return row
  const unknown: ModelUsage = {
    model: first,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    costUsd: null,
  }
  return { ...row, models: [...row.models, unknown] }
}

/** One entry for each pass name, in the order first run: the runs of a pass that ran more than once are added up. */
export function byPassName(passes: readonly PassUsage[]): PassUsage[] {
  const named = new Map<PassName, RunUsage[]>()
  for (const { pass, usage } of passes) named.set(pass, [...(named.get(pass) ?? []), usage])
  return [...named].map(([pass, runs]) => {
    const [only] = runs
    return { pass, usage: runs.length === 1 && only !== undefined ? only : combineRuns(runs) }
  })
}

/** Adds runs up; a figure no run reported stays null. */
export function sumUsage(runs: readonly RunUsage[]): UsageTotals {
  const models: string[] = []
  for (const run of runs) {
    for (const m of run.models) if (!models.includes(m.model)) models.push(m.model)
  }
  return {
    passes: runs.length,
    unreportedPasses: runs.filter(isEmptyUsage).length,
    partialPasses: runs.filter(isPartialUsage).length,
    inputTokens: sumOf(runs.map((u) => u.inputTokens)),
    outputTokens: sumOf(runs.map((u) => u.outputTokens)),
    cacheReadTokens: sumOf(runs.map((u) => u.cacheReadTokens)),
    cacheWriteTokens: sumOf(runs.map((u) => u.cacheWriteTokens)),
    costUsd: sumOf(runs.map((u) => u.costUsd)),
    durationMs: sumOf(runs.map((u) => u.durationMs)),
    models,
  }
}

/** The effort levels a pass may be asked for (`claude --effort`). */
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export type Effort = (typeof EFFORT_LEVELS)[number]
export const isEffort = (value: unknown): value is Effort =>
  (EFFORT_LEVELS as readonly unknown[]).includes(value)

/** Whether `first` asks for less than `second`. */
export const isLighterEffort = (first: Effort, second: Effort): boolean =>
  EFFORT_LEVELS.indexOf(first) < EFFORT_LEVELS.indexOf(second)

/**
 * A review model setting: an alias (`opus`, `opus[1m]`) or a full name, 1 to 100 characters of the same set a reported
 * model name may hold (letters, digits, `.`, `_`, `:`, `-`, `[`, `]`), not starting with `-` so it can never be read
 * as a flag. It is passed as its own argument, never through a shell.
 */
export const REVIEW_MODEL = /^[A-Za-z0-9._:[\]][A-Za-z0-9._:[\]-]{0,99}$/

/** True when some figure behind the totals was not reported or is partial: the dollar sum gets a `*`. */
export function isMarked(totals: Pick<UsageTotals, 'unreportedPasses' | 'partialPasses'>): boolean {
  return totals.unreportedPasses > 0 || totals.partialPasses > 0
}

/** A figure that may be unknown: `-` when it is. */
export function orDash(value: number | null, format: (n: number) => string): string {
  return value === null ? '-' : format(value)
}

/** `34821` as `34,821`. */
export function formatCount(n: number): string {
  return Math.round(n).toLocaleString('en-US')
}

/** `2.97` as `$2.97`; amounts under a cent keep a third digit so a small pass is not shown as free. */
export function formatUsd(usd: number): string {
  if (usd > 0 && usd < 0.01) return `$${usd.toFixed(3)}`
  return `$${usd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** What the owner is told when the second trace stopped at the review's budget. Never posted: it names a setting. */
export const secondTraceBudgetClause = (stop: DeepTraceBudget): string =>
  `it stopped at the budget: this review had ${formatUsd(stop.leftUsd)} left for it of \`${stop.setting}\` = ${formatUsd(stop.totalUsd)}`

/**
 * What `status` and `doctor` say about a budget where an approval needs a second trace. The figure is the dearest second
 * trace on record, one that was cut off counting only what it had spent; with none on record there is no figure.
 */
export function secondTraceRoom(
  budgetUsd: number,
  recorded: readonly { pass: string; costUsd: number | null }[],
): string {
  const costs = recorded.flatMap((row) =>
    row.pass === 'deep-trace' && row.costUsd !== null ? [row.costUsd] : [],
  )
  const room = `An approval needs room in \`review_budget_usd\` (${formatUsd(budgetUsd)}) for a second trace after the other passes`
  if (costs.length === 0) return `${room}.`
  const dearest = formatUsd(costs.reduce((most, cost) => Math.max(most, cost), 0))
  return costs.length === 1
    ? `${room}; the one second trace on record cost ${dearest}.`
    : `${room}; the dearest of the ${costs.length} second traces on record cost ${dearest}.`
}

/** `95 s`, `6 min`, `1 h 5 min`. */
export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 90) return `${s} s`
  const min = Math.round(s / 60)
  if (min < 90) return `${min} min`
  const h = Math.floor(min / 60)
  const rest = min % 60
  return rest === 0 ? `${h} h` : `${h} h ${rest} min`
}

/**
 * The history line for one finished try: `used Claude on try 2: $2.70 at API prices; 3 readings; 30,358 output
 * tokens`. The first try is not numbered. A figure nothing reported is said to be so, and readings cut off before
 * `claude` reported are counted. Lookups and readings asked again because their answer could not be read follow.
 */
export function attemptSentence(
  attempt: number,
  totals: UsageTotals,
  askedAgain: readonly PassName[] = [],
  lookups = 0,
): string {
  const count = (n: number, one: string): string => `${formatCount(n)} ${one}${n === 1 ? '' : 's'}`
  const cost =
    totals.costUsd === null ? 'cost not reported' : `${formatUsd(totals.costUsd)} at API prices`
  return [
    `used Claude${attempt > 1 ? ` on try ${attempt}` : ''}: ${cost}`,
    count(totals.passes, 'reading'),
    totals.outputTokens === null
      ? 'output tokens not reported'
      : `${formatCount(totals.outputTokens)} output tokens`,
    ...(lookups === 0 ? [] : [count(lookups, 'lookup')]),
    ...(totals.unreportedPasses === 0
      ? []
      : [`${count(totals.unreportedPasses, 'reading')} reported no figures`]),
    ...askedAgain.map((pass) => `the ${pass} reading was asked again`),
  ].join('; ')
}
