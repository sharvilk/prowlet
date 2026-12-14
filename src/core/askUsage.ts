// What chat questions cost, as the `asks` line of `prowlet status` and `prowlet usage` shows it. Kept apart from a
// review attempt's figures: a question is not an attempt, and no total here is added into one of theirs.
//
//   rows that ran ──asksIn(window)──► { count, costUsd, unreported } for today (owner's calendar day), the last n days or all time
//
// A question's cost is what its runs reported. One that reported none is counted as a question and adds nothing to
// the dollars, and the line says how many such questions there were instead of showing them as free.

import type { AskUsageRow } from './chatTurns.js'
import { formatUsd } from './usage.js'
import { DAY_MS } from './views.js'
import { localDay } from './zonedTime.js'

export type AskTotals = {
  /** Questions that ran to an end, failed and timed-out ones included. */
  count: number
  /** The sum of the costs that were reported; null when none was. */
  costUsd: number | null
  /** Questions that reported no cost. */
  unreported: number
}

/** The window a command asks about: the owner's calendar day, the last n days, or everything. */
export type AskWindow = { kind: 'today' } | { kind: 'days'; days: number } | { kind: 'all' }

export function askTotals(rows: readonly AskUsageRow[]): AskTotals {
  let costUsd: number | null = null
  let unreported = 0
  for (const row of rows) {
    if (row.costUsd === null) unreported += 1
    else costUsd = (costUsd ?? 0) + row.costUsd
  }
  return { count: rows.length, costUsd, unreported }
}

/** The totals of the questions that ended inside `window`. */
export function asksIn(
  rows: readonly AskUsageRow[],
  window: AskWindow,
  zone: string,
  now: number,
): AskTotals {
  switch (window.kind) {
    case 'all':
      return askTotals(rows)
    case 'today': {
      const day = localDay(now, zone)
      return askTotals(rows.filter((r) => localDay(r.endedAt, zone) === day))
    }
    case 'days':
      return askTotals(rows.filter((r) => r.endedAt >= now - window.days * DAY_MS))
  }
}

/** `3, $0.42`, `3, $0.42 (1 did not report its cost)`, `2, cost not reported`, or `0`. */
export function describeAsks(totals: AskTotals): string {
  if (totals.count === 0) return '0'
  if (totals.costUsd === null) return `${totals.count}, cost not reported`
  const rest =
    totals.unreported === 0
      ? ''
      : ` (${totals.unreported} did not report ${totals.unreported === 1 ? 'its' : 'their'} cost)`
  return `${totals.count}, ${formatUsd(totals.costUsd)}${rest}`
}
