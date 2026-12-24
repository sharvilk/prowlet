// The one place the command line reads a review's outcome. It takes the panel's result and says
// what the queue needs: how many findings stand, or why nothing usable came out.
//
//   PanelReviewResult ──summarizeReview──► { ok, findings, costUsd, panel, diff, pullText? } | { ok: false, failure }
//
// pullText: the uncut description and commit messages, for the pre-trust scan.

import type { EngineFailure } from './engineTypes.js'
import type { PanelOptions, PanelReviewResult } from './panel.js'
import type { PanelResult } from './panelResult.js'
import type { GithubHttp } from './watch-ports.js'
import type { ReviewJob } from './watch-types.js'

export type ReviewRecord =
  | {
      ok: true
      findings: number
      costUsd: number
      panel: PanelResult
      diff: string
      pullText?: { body: string; commitMessages: readonly string[] }
    }
  | { ok: false; failure: EngineFailure }

export function summarizeReview(result: PanelReviewResult): ReviewRecord {
  if (!result.ok) return { ok: false, failure: result.failure }
  const { panel } = result
  return {
    ok: true,
    findings: panel.blocking.length + panel.nits.length,
    costUsd: panel.costUsd,
    panel,
    diff: result.diff,
    ...(result.pullText === undefined ? {} : { pullText: result.pullText }),
  }
}

/**
 * Runs the review panel on one job and returns its result. The real one (ports/reviewRunner.ts) finds
 * the clone, gets the diff, the changed files, the description and the commit messages, and calls
 * `runPanel`; tests hand in a scripted one.
 */
export type ReviewRunner = (
  job: ReviewJob,
  options: PanelOptions,
  signal?: AbortSignal,
  /** For reads the review can do without: the port the request reserve guards. Left out, the runner's own. */
  optionalReads?: GithubHttp,
) => Promise<PanelReviewResult>
