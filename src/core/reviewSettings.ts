// The `[review]` table: how deep a review looks, as opposed to what it may spend (`[limits]`, `[schedule]`).
//
//   [review]   trace         true or false      run the trace pass first on every review          true
//              trace_model   a model alias/name, or "review_model"
//                                               the model the trace pass runs on                  "opus"
//
// The trace is a pass that follows each changed flow and reads the callers before any lens runs. It is the most
// expensive pass of a review, so it runs on a stronger model than the lenses by default; `trace_model` follows the
// same rules as `[schedule] review_model`. The reserved value "review_model" runs the trace on whatever the lenses
// run on: `[schedule] review_model`, or Claude's default model when that is not set.

import type { TomlTable } from './toml.js'
import { rejectUnknownKeys } from './limits.js'
import type { Say } from './limits.js'
import { REVIEW_MODEL } from './usage.js'

export type ReviewSettings = {
  /** Run the trace pass first on every review. */
  trace: boolean
  /** The model the trace pass runs on (`--model`); null follows the lenses' model. */
  traceModel: string | null
}

export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = { trace: true, traceModel: 'opus' }

/** The `trace_model` value that makes the trace run on the lenses' model. */
const FOLLOW_REVIEW_MODEL = 'review_model'

export const REVIEW_KEYS = ['trace', 'trace_model'] as const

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
  return review
}

/** The settings that differ from the built-in ones, as `key = value` text. */
export function describeReview(review: ReviewSettings): string[] {
  const set: string[] = []
  if (review.trace !== DEFAULT_REVIEW_SETTINGS.trace) set.push(`review.trace = ${review.trace}`)
  if (review.traceModel !== DEFAULT_REVIEW_SETTINGS.traceModel) {
    set.push(`review.trace_model = "${review.traceModel ?? FOLLOW_REVIEW_MODEL}"`)
  }
  return set
}
