// The `[review]` table: how deep a review looks, as opposed to what it may spend (`[limits]`, `[schedule]`).
//
//   [review]   trace         true or false      run the trace pass first on every review          true
//              trace_model   a model alias/name, or "review_model"
//                                               the model the trace pass runs on                  "opus"
//              tiebreak_model  a model alias/name, or "review_model"
//                                               the model the tie-break pass runs on              "opus"
//              effort        "low" "medium" "high" "xhigh" "max"
//                                               every pass but the two below, chat answers and
//                                               the usage-limit check                             "medium"
//              trace_effort  the same levels    the trace pass                                    "medium"
//              approval_trace_effort  the same levels
//                                               the second trace, run only before an approval       "xhigh"
//              tiebreak_effort  the same levels  the tie-break pass                               "xhigh"
//              big_min_lines  a whole number, 0 for off  from this many changed lines a pull request
//                                               is reviewed in parts                              3000
//              big_min_files  the same          from this many changed files                      100
//              big_review_budget_usd  dollars, 0 for none  all of one big pull request            30
//              lookups       true or false      the passes that look for problems may look up the      false
//                                               history of a file, the checks and the comments
//   [needs_you] lenses_disagree  "tiebreak" or "hold"
//                                               what happens to findings the lenses rated on both sides of the
//                                               nit line: a tie-break pass settles them, or none runs and
//                                               each counts at its higher severity                "tiebreak"
//
// The trace is a pass that follows each changed flow and reads the callers before any lens runs. It is the most
// expensive pass of a review, so it runs on a stronger model than the lenses by default; `trace_model` follows the
// same rules as `[schedule] review_model`. The reserved value "review_model" runs the trace on whatever the lenses
// run on: `[schedule] review_model`, or Claude's default model when that is not set. `tiebreak_model` works the same
// way for the tie-break pass. `lenses_disagree` lives in its own `[needs_you]` table, since it decides what comes to
// the owner, and is carried here with the other settings of how a review decides. Every pass is started with one of the
// three effort levels (`--effort`), so the level in the owner's own Claude settings does not change a review.
//
// The trace reads at `trace_effort`. A review that would be approved is not approved on that reading: the trace runs
// once more at `approval_trace_effort` and what it finds counts. With `trace_effort` at or above it, the first reading
// is already that deep and there is no second one.
//
// A pull request reviewed in parts (the two `big_min_*` bars) follows the same rule part by part, its tests and documents
// included. The pass across the parts always runs at the deeper of the two.

import type { TomlTable } from './toml.js'
import { readCount, rejectUnknownKeys } from './limits.js'
import type { Say } from './limits.js'
import { EFFORT_LEVELS, REVIEW_MODEL, isEffort } from './usage.js'
import type { Effort } from './usage.js'

export type ReviewSettings = {
  /** Run the trace pass first on every review. */
  trace: boolean
  /** The model the trace pass runs on (`--model`); null follows the lenses' model. */
  traceModel: string | null
  /** The model the tie-break pass runs on (`--model`); null follows the lenses' model. */
  tiebreakModel: string | null
  /** The effort (`--effort`) of every pass but the trace and the tie-break, of chat answers and of the usage-limit check. */
  effort: Effort
  /** The effort of the trace pass. */
  traceEffort: Effort
  /** The effort of the trace that runs again before an approval. */
  approvalTraceEffort: Effort
  /** The effort of the tie-break pass. */
  tiebreakEffort: Effort
  /** What happens to findings the lenses rated on both sides of the nit line: a tie-break pass, or the review stops. */
  lensesDisagree: LensesDisagree
  /** From this many changed lines a pull request is reviewed in parts; null for no such bar. */
  bigMinLines: number | null
  /** From this many changed files; null for no such bar. */
  bigMinFiles: number | null
  /** The dollars all of one big review may spend; null for no limit. */
  bigReviewBudgetUsd: number | null
  /** Passes get PRowlet's read-only lookup tools (lookups.ts). */
  lookups: boolean
}

export type LensesDisagree = 'tiebreak' | 'hold'

/** A pull request with this many changed files or more is reviewed in parts, unless the owner says otherwise. */
export const DEFAULT_BIG_MIN_FILES = 100

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = {
  trace: true,
  traceModel: 'opus',
  tiebreakModel: 'opus',
  effort: 'medium',
  traceEffort: 'medium',
  approvalTraceEffort: 'xhigh',
  tiebreakEffort: 'xhigh',
  lensesDisagree: 'tiebreak',
  bigMinLines: 3000,
  bigMinFiles: DEFAULT_BIG_MIN_FILES,
  bigReviewBudgetUsd: 30,
  lookups: false,
}

/** The `trace_model` and `tiebreak_model` value that makes the pass run on the lenses' model. */
const FOLLOW_REVIEW_MODEL = 'review_model'

export const REVIEW_KEYS = [
  'trace',
  'trace_model',
  'tiebreak_model',
  'effort',
  'trace_effort',
  'approval_trace_effort',
  'tiebreak_effort',
  'big_min_lines',
  'big_min_files',
  'big_review_budget_usd',
  'lookups',
] as const

/** Each bar of `[review]` with the setting it fills. */
const BAR_KEYS = [
  ['big_min_lines', 'bigMinLines'],
  ['big_min_files', 'bigMinFiles'],
] as const

/** Each effort key of `[review]` with the setting it fills. */
const EFFORT_KEYS = [
  ['effort', 'effort'],
  ['trace_effort', 'traceEffort'],
  ['approval_trace_effort', 'approvalTraceEffort'],
  ['tiebreak_effort', 'tiebreakEffort'],
] as const
export const NEEDS_YOU_KEYS = ['lenses_disagree'] as const

/** The `[review]` table, each key checked; a wrong one is an issue and leaves the default. */
export function resolveReview(table: TomlTable | undefined, say: Say): ReviewSettings {
  const review: ReviewSettings = { ...DEFAULT_REVIEW_SETTINGS }
  if (table === undefined) return review
  rejectUnknownKeys(table, REVIEW_KEYS, 'review', say)
  const trace = table['trace']
  if (trace !== undefined) {
    if (typeof trace === 'boolean') review.trace = trace
    else say('review.trace', 'must be true or false (without quotes)')
  }
  const lookups = table['lookups']
  if (lookups !== undefined) {
    if (typeof lookups === 'boolean') review.lookups = lookups
    else say('review.lookups', 'must be true or false (without quotes)')
  }
  const model = table['trace_model']
  if (model !== undefined) {
    if (model === FOLLOW_REVIEW_MODEL) review.traceModel = null
    else if (typeof model === 'string' && REVIEW_MODEL.test(model)) review.traceModel = model
    else
      say(
        'review.trace_model',
        'must be "review_model" (the lenses\' model) or a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "opus" or "opus[1m]"',
      )
  }
  const tiebreak = table['tiebreak_model']
  if (tiebreak !== undefined) {
    if (tiebreak === FOLLOW_REVIEW_MODEL) review.tiebreakModel = null
    else if (typeof tiebreak === 'string' && REVIEW_MODEL.test(tiebreak))
      review.tiebreakModel = tiebreak
    else
      say(
        'review.tiebreak_model',
        'must be "review_model" (the lenses\' model) or a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "opus" or "opus[1m]"',
      )
  }
  for (const [key, setting] of BAR_KEYS) {
    const read = readCount(table, key, say, 'review')
    if (read !== undefined) review[setting] = read
  }
  const budget = table['big_review_budget_usd']
  if (budget !== undefined) {
    if (typeof budget === 'number' && Number.isFinite(budget) && budget >= 0)
      review.bigReviewBudgetUsd = budget === 0 ? null : budget
    else say('review.big_review_budget_usd', 'must be a number of dollars, or 0 for no limit')
  }
  for (const [key, setting] of EFFORT_KEYS) {
    const value = table[key]
    if (value === undefined) continue
    if (isEffort(value)) review[setting] = value
    else say(`review.${key}`, `must be one of ${EFFORT_LEVELS.map((l) => `"${l}"`).join(', ')}`)
  }
  return review
}

/** The `[needs_you]` table: what to do with findings the lenses rated on both sides of the nit line. */
export function resolveNeedsYou(table: TomlTable | undefined, say: Say): LensesDisagree {
  if (table === undefined) return DEFAULT_REVIEW_SETTINGS.lensesDisagree
  rejectUnknownKeys(table, NEEDS_YOU_KEYS, 'needs_you', say)
  const value = table['lenses_disagree']
  if (value === undefined) return DEFAULT_REVIEW_SETTINGS.lensesDisagree
  if (value === 'tiebreak' || value === 'hold') return value
  say(
    'needs_you.lenses_disagree',
    'must be "tiebreak" (a judge pass settles them) or "hold" (no judge pass)',
  )
  return DEFAULT_REVIEW_SETTINGS.lensesDisagree
}

/** The settings that differ from the built-in ones, as `key = value` text. */
export function describeReview(review: ReviewSettings): string[] {
  const set: string[] = []
  if (review.trace !== DEFAULT_REVIEW_SETTINGS.trace) set.push(`review.trace = ${review.trace}`)
  if (review.lookups !== DEFAULT_REVIEW_SETTINGS.lookups) {
    set.push(`review.lookups = ${review.lookups}`)
  }
  if (review.traceModel !== DEFAULT_REVIEW_SETTINGS.traceModel) {
    set.push(`review.trace_model = "${review.traceModel ?? FOLLOW_REVIEW_MODEL}"`)
  }
  if (review.tiebreakModel !== DEFAULT_REVIEW_SETTINGS.tiebreakModel) {
    set.push(`review.tiebreak_model = "${review.tiebreakModel ?? FOLLOW_REVIEW_MODEL}"`)
  }
  for (const [key, setting] of BAR_KEYS) {
    if (review[setting] !== DEFAULT_REVIEW_SETTINGS[setting]) {
      set.push(`review.${key} = ${review[setting] ?? 0}`)
    }
  }
  if (review.bigReviewBudgetUsd !== DEFAULT_REVIEW_SETTINGS.bigReviewBudgetUsd) {
    set.push(`review.big_review_budget_usd = ${review.bigReviewBudgetUsd ?? 0}`)
  }
  for (const [key, setting] of EFFORT_KEYS) {
    if (review[setting] !== DEFAULT_REVIEW_SETTINGS[setting]) {
      set.push(`review.${key} = "${review[setting]}"`)
    }
  }
  if (review.lensesDisagree !== DEFAULT_REVIEW_SETTINGS.lensesDisagree) {
    set.push(`needs_you.lenses_disagree = "${review.lensesDisagree}"`)
  }
  return set
}
