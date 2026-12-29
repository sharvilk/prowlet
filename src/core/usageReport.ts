// Turns the stored pass rows into what `prowlet usage` and `prowlet status` show: one record per review attempt
// (a job's n-th run of the panel, whether it finished, failed or was stopped) and sums over a window.
//
//   StoredPassUsage[] ──attemptsOf──► UsageAttempt[] (newest first) ──totalsOf──► UsageTotals
//
// Pure: no clock, no I/O. The caller says which instants "today" and "the last 7 days" start at.

import type { StoredPassUsage } from './watch-types.js'
import type { AttemptOutcome } from './watch-types.js'
import { NO_TOTALS, addKnown, isPartialUsage } from './usage.js'
import type { UsageTotals } from './usage.js'

export type UsageAttempt = {
  jobId: number
  at: number
  repo: string
  number: number
  attempt: number
  outcome: AttemptOutcome
  totals: UsageTotals
}

/** A stored run with no figure at all: a pass that was cut off before `claude` reported. */
function reportedNothing(r: StoredPassUsage): boolean {
  return (
    r.models.length === 0 &&
    [
      r.inputTokens,
      r.outputTokens,
      r.cacheReadTokens,
      r.cacheWriteTokens,
      r.costUsd,
      r.turns,
      r.durationMs,
      r.apiDurationMs,
    ].every((v) => v === null)
  )
}

/** Whether an attempt's cost is not all there: none reported, or a pass of it unreported or cut off. */
export const isPartialAttempt = (a: UsageAttempt): boolean =>
  a.totals.costUsd === null || a.totals.partialPasses > 0 || a.totals.unreportedPasses > 0

/** One record per job and attempt, newest first (ties by job, then attempt, descending). */
export function attemptsOf(rows: readonly StoredPassUsage[]): UsageAttempt[] {
  const byKey = new Map<string, StoredPassUsage[]>()
  for (const row of rows) {
    const key = `${row.jobId}:${row.attempt}`
    const list = byKey.get(key)
    if (list === undefined) byKey.set(key, [row])
    else list.push(row)
  }
  const attempts: UsageAttempt[] = []
  for (const list of byKey.values()) {
    const first = list[0] as StoredPassUsage
    const sum = (pick: (r: StoredPassUsage) => number | null): number | null =>
      list.reduce<number | null>((total, r) => addKnown(total, pick(r)), null)
    const models: string[] = []
    for (const row of list) {
      for (const m of row.models) if (!models.includes(m.model)) models.push(m.model)
    }
    attempts.push({
      jobId: first.jobId,
      at: Math.max(...list.map((r) => r.at)),
      repo: first.repo,
      number: first.number,
      attempt: first.attempt,
      outcome: first.outcome,
      totals: {
        passes: list.length,
        unreportedPasses: list.filter(reportedNothing).length,
        partialPasses: list.filter(isPartialUsage).length,
        inputTokens: sum((r) => r.inputTokens),
        outputTokens: sum((r) => r.outputTokens),
        cacheReadTokens: sum((r) => r.cacheReadTokens),
        cacheWriteTokens: sum((r) => r.cacheWriteTokens),
        costUsd: sum((r) => r.costUsd),
        durationMs: sum((r) => r.durationMs),
        models,
      },
    })
  }
  return attempts.sort((a, b) => b.at - a.at || b.attempt - a.attempt)
}

/** The sums over some attempts; `passes` counts kinds of pass (the runs of one kind in an attempt are one row), so it is not the number of attempts. */
export function totalsOf(attempts: readonly UsageAttempt[]): UsageTotals & { attempts: number } {
  const total = attempts.reduce<UsageTotals>(
    (sum, a) => ({
      passes: sum.passes + a.totals.passes,
      unreportedPasses: sum.unreportedPasses + a.totals.unreportedPasses,
      partialPasses: sum.partialPasses + a.totals.partialPasses,
      inputTokens: addKnown(sum.inputTokens, a.totals.inputTokens),
      outputTokens: addKnown(sum.outputTokens, a.totals.outputTokens),
      cacheReadTokens: addKnown(sum.cacheReadTokens, a.totals.cacheReadTokens),
      cacheWriteTokens: addKnown(sum.cacheWriteTokens, a.totals.cacheWriteTokens),
      costUsd: addKnown(sum.costUsd, a.totals.costUsd),
      durationMs: addKnown(sum.durationMs, a.totals.durationMs),
      models: [...new Set([...sum.models, ...a.totals.models])],
    }),
    NO_TOTALS,
  )
  return { ...total, attempts: attempts.length }
}
