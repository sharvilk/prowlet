// The small types the engine's callers build on. The finding itself, and the checks that make a
// model's answer into findings, are in findings.ts.

import type { Finding, Severity, MustFix } from './findings.js'
import type { FailureTail } from './limitSignals.js'
import type { ToolCall } from './streamRun.js'
import type { RunUsage } from './usage.js'
import type { UsageLimitHit } from './usageLimit.js'

export type Verdict = 'confirmed' | 'refuted' | 'unsure'

/** `severity` is set only when the refuter confirmed the finding with a corrected severity. */
export type FindingVerdict = {
  finding: Finding
  verdict: Verdict
  reason: string
  severity?: Severity
  /** Whether it must be fixed before the merge; absent when the answer did not say with a boolean, or refuted it. */
  mustFix?: MustFix
  /** Its "accepted_in_text" as written: only ever compared with the title and description, never kept or posted. */
  acceptedQuote?: string
  /** Set when the refuter confirmed the finding but it rests on something the checkout does not show: it is then "unsure". */
  outside?: true
}

/** Why a run produced no usable result. Every one of these is a failure, never a pass. */
export type FailureKind =
  | 'timeout'
  | 'aborted'
  | 'truncated'
  | 'killed-by-signal'
  | 'exit-code'
  | 'not-json'
  | 'forbidden-tool'
  | 'bad-envelope'
  | 'engine-error'
  | 'budget'
  | 'usage-limit'
  | 'throttle'
  | 'admin-pause'
  | 'bad-findings'
  | 'bad-verdicts'
  | 'bad-cross'
  | 'checkout-failed'
  | 'pull-request-moved'
  | 'head-moved'
  | 'pull-request-closed'
  | 'too-big'
  // a large pull request whose text holds more matches than the safety scan keeps
  | 'scan-overflow'
  | 'prompt-too-large'
  | 'sanitize-failed'
  | 'unreadable-tree'
  | 'files-too-large'
  | 'low-disk'
  | 'spawn-failed'
  | 'pull-unreadable'
  | 'review-md-hit'
  | 'outside-read'

/**
 * `detail` is always a sentence the engine wrote, with at most a number or a short error code in it
 * (an exit code, a count, a position, `ENOENT`): never text that `claude`, git or a pull request
 * supplied, which can be steered by a pull request. `limit` is set exactly for `usage-limit`.
 * `tail` is the one place raw output travels: a bounded, cleaned copy of a failure nobody
 * recognised (and of a recognised usage limit, so its raw wording can be seen), kept only in the
 * local state database for the owner (never in `detail`, a history row or a notification). `disagree` says the structured signal and the text did not agree.
 */
/** What a large pull request whose every part ran out of money would have needed. */
export type BigBudget = {
  /** The setting that held each part to `partUsd`. */
  setting: 'big_review_budget_usd' | 'review_budget_usd'
  /** That setting's value now. */
  budgetUsd: number
  /** The most one part could spend. */
  partUsd: number
  /** About what to set it to. */
  needUsd: number
}

export type EngineFailure = {
  kind: FailureKind
  detail: string
  limit?: UsageLimitHit
  /** Set on a `budget` failure of a large pull request. */
  big?: BigBudget
  tail?: FailureTail
  disagree?: 'signal-without-limit' | 'limit-without-signal'
  /**
   * The tool calls a pass made before it failed, best effort (a cut stream may have lost the last one), set by
   * `parseStream` only for the panel's tripwire; the panel removes it before the failure goes any further.
   */
  toolCalls?: ToolCall[]
  /** What the review had spent on the owner's Claude seat when it failed: the cost its envelope reported plus that of the passes before it. Unset when nothing is known to have been charged. */
  spentUsd?: number
  /** What the failed run's own result line said it used, when it had one. */
  usage?: RunUsage
}

export type Result<T> = { ok: true; value: T } | { ok: false; failure: EngineFailure }

export function fail(kind: FailureKind, detail: string): { ok: false; failure: EngineFailure } {
  return { ok: false, failure: { kind, detail } }
}

export function failUsageLimit(limit: UsageLimitHit): { ok: false; failure: EngineFailure } {
  return {
    ok: false,
    failure: { kind: 'usage-limit', detail: 'the Claude usage limit was reached', limit },
  }
}

/** The system error code of a caught error (`ENOENT`), or `unknown`; never its message. */
export function errorCodeOf(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : 'unknown'
}
