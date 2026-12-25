// `prowlet usage`: what each review attempt used of the owner's Claude, newest first, then the sums for today, the
// last 7 days and all time. Only ids, numbers and fixed words are printed: a pull request's title never is.
//
//   prowlet usage   last 7 days
//
//     when              pull request  try  result  passes  input   output  cache read  cache write  API-equiv  time   model
//     2026-12-05 20:37  acme/api#7      2  failed       3      3   30,358   2,684,057      193,852      $2.70  6 min  claude-opus-5-5
//
//     today         3 attempts        ...
//     last 7 days   ...
//     all time      ...
//
//   API-equivalent is the cost `claude` reports for the same usage at API prices. On a subscription it measures
//   usage; it is not a bill. How much of the plan is left is not available to PRowlet.
//
// Under the sums, one `asks` line counts the chat questions of the same window (`prowlet ask`): how many ran, failed
// and timed-out ones included, and what they reported costing, or "cost not reported" for the ones that reported none.
// It is a line of its own, shown only when a question ran in the window, and is never added into the attempts' figures
// above. `--json` always carries it, as `asks`: { count, costUsd, unreported } (costUsd null when none was reported).
//
// A pull request the owner opened is marked `(your own)` (`own` in `--json`). The author is read from the pull
// request's job, which is removed with the rest of a closed pull request long before its usage rows are, so an old
// one loses the mark.
//
// Flags: `--today`, `--days <n>` (1 to 3650; 7 when none is given), `--all`, and `--json` for programs. At most one
// of the three windows. Every column is as wide as its widest cell and nothing is wrapped, so a narrow terminal
// wraps or scrolls a row; the model name is last because it is the one field with no fixed width.

import { ownPullsOf } from './ownQueue.js'
import { asksIn, describeAsks } from './askUsage.js'
import type { CommandContext } from './commands.js'
import { formatCount, formatDuration, formatUsd, isMarked, orDash } from './usage.js'
import type { UsageTotals } from './usage.js'
import type { UsageAttempt } from './usageReport.js'
import { formatLocal, localDay } from './zonedTime.js'
import { USAGE_KEEP_DAYS } from './retention.js'
import { DAY_MS, usageView } from './views.js'
import type { UsageView } from './views.js'
import { EXIT_OK, usage, withState } from './command-common.js'

const SYNOPSIS = 'usage [--today | --days <n> | --all] [--json]'
export const DEFAULT_USAGE_DAYS = 7
export const MAX_USAGE_DAYS = 3650

export const EMPTY_USAGE = 'no reviews have used Claude yet'
/** Added under the table when a row includes passes that reported nothing, or no cost, or tokens from the main thread only. */
export const UNREPORTED_NOTE =
  '* some figures were not reported or are partial: a pass cut off before claude reported shows as - and adds nothing to the sums; a pass with no cost or no per-model split leaves the dollars or tokens understated.'
/** Says what the windows are: `today` is a calendar day, the others count back from now. */
export const WINDOW_NOTE =
  'today is the calendar day in your time zone; last 7 days and --days <n> are rolling windows counted back from now.'
export const USAGE_NOTE =
  'API-equivalent is the cost claude reports for the same usage at API prices. On a subscription it measures usage and is not a bill. How much of the plan is left is not available to PRowlet.'

type Window = { kind: 'today' } | { kind: 'days'; days: number } | { kind: 'all' }

function parseArgs(args: readonly string[]): { window: Window; json: boolean } | null {
  let window: Window | null = null
  let json = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--json' && !json) json = true
    else if (arg === '--today' && window === null) window = { kind: 'today' }
    else if (arg === '--all' && window === null) window = { kind: 'all' }
    else if (arg === '--days' && window === null) {
      const text = args[++i] ?? ''
      const days = /^\d{1,4}$/.test(text) ? Number(text) : NaN
      if (!Number.isInteger(days) || days < 1 || days > MAX_USAGE_DAYS) return null
      window = { kind: 'days', days }
    } else return null
  }
  return { window: window ?? { kind: 'days', days: DEFAULT_USAGE_DAYS }, json }
}

const windowTitle = (w: Window): string =>
  w.kind === 'today'
    ? 'today (calendar day)'
    : w.kind === 'all'
      ? 'all time'
      : `last ${w.days === 1 ? 'day' : `${w.days} days`} (rolling)`

/** Column titles and which side each aligns to; a column is as wide as its widest cell, so nothing is padded for show. */
const COLUMNS = [
  ['when', 'l'],
  ['pull request', 'l'],
  ['try', 'r'],
  ['result', 'l'],
  ['passes', 'r'],
  ['input', 'r'],
  ['output', 'r'],
  ['cache read', 'r'],
  ['cache write', 'r'],
  ['API-equiv', 'r'],
  ['time', 'l'],
  ['model', 'l'],
] as const

function layout(rows: readonly (readonly string[])[]): string[] {
  const widths = COLUMNS.map(([title], i) =>
    Math.max(title.length, ...rows.map((row) => (row[i] ?? '').length)),
  )
  return rows.map(
    (row) =>
      `  ${COLUMNS.map(([, side], i) => {
        const cell = row[i] ?? ''
        return side === 'r' ? cell.padStart(widths[i] ?? 0) : cell.padEnd(widths[i] ?? 0)
      })
        .join('  ')
        .trimEnd()}`,
  )
}

/** The five figure cells; `-` for an unknown one, and a `*` after the cost when some passes reported nothing or only part. */
function numbers(t: UsageTotals): string[] {
  return [
    orDash(t.inputTokens, formatCount),
    orDash(t.outputTokens, formatCount),
    orDash(t.cacheReadTokens, formatCount),
    orDash(t.cacheWriteTokens, formatCount),
    `${orDash(t.costUsd, formatUsd)}${isMarked(t) ? '*' : ''}`,
  ]
}

/** Said beside a pull request the owner opened. */
export const OWN_MARK = '(your own)'

function attemptRow(a: UsageAttempt, zone: string, own: boolean): string[] {
  const t = a.totals
  const [input, output, read, write, usd] = numbers(t)
  return [
    formatLocal(a.at, zone),
    `${a.repo}#${a.number}${own ? ` ${OWN_MARK}` : ''}`,
    String(a.attempt),
    a.outcome,
    String(t.passes),
    input as string,
    output as string,
    read as string,
    write as string,
    usd as string,
    t.durationMs !== null && t.durationMs > 0 ? formatDuration(t.durationMs) : '-',
    t.models.join(', ') || '-',
  ]
}

function totalRow(label: string, t: UsageView['totals']['today']): string[] {
  const [input, output, read, write, usd] = numbers(t)
  const attempts = `${t.attempts} ${t.attempts === 1 ? 'attempt' : 'attempts'}`
  return [
    label,
    attempts,
    '',
    '',
    String(t.passes),
    input as string,
    output as string,
    read as string,
    write as string,
    usd as string,
    t.attempts > 0 && t.durationMs !== null && t.durationMs > 0
      ? `${formatDuration(t.durationMs / t.attempts)} each`
      : '',
    '',
  ]
}

export async function usageCommand(context: CommandContext): Promise<number> {
  const parsed = parseArgs(context.args)
  if (parsed === null) return usage(context, SYNOPSIS)
  const { window, json } = parsed
  return withState(context, async ({ config, store }) => {
    const now = context.ports.clock.now()
    const zone = config.schedule.timeZone
    const { attempts: all, totals } = usageView(store.listUsage(null), zone, now)
    const today = localDay(now, zone)
    const openedByOwner = ownPullsOf(store, config.github.account)
    const isOwn = (a: UsageAttempt): boolean => openedByOwner(a.repo, a.number)
    const shown =
      window.kind === 'all'
        ? all
        : window.kind === 'today'
          ? all.filter((a) => localDay(a.at, zone) === today)
          : all.filter((a) => a.at >= now - window.days * DAY_MS)

    const asks = asksIn(store.listAskUsage(), window, zone, now)
    const asksLine = `  asks: ${describeAsks(asks)}`

    if (json) {
      context.io.out(
        `${JSON.stringify({
          window: windowTitle(window),
          attempts: shown.map((a) => ({
            ...a,
            at: new Date(a.at).toISOString(),
            own: isOwn(a),
          })),
          totals,
          asks,
        })}\n`,
      )
      return EXIT_OK
    }
    if (all.length === 0) {
      context.io.out(`${EMPTY_USAGE}\n`)
      if (asks.count > 0) context.io.out(`${asksLine}\n`)
      return EXIT_OK
    }
    const table = [
      COLUMNS.map(([title]) => title),
      ...shown.map((a) => attemptRow(a, zone, isOwn(a))),
      totalRow('today', totals.today),
      totalRow('last 7 days', totals.last7Days),
      totalRow('all time', totals.allTime),
    ]
    const lines = layout(table)
    const split = 1 + shown.length
    const out: string[] = [`prowlet usage   ${windowTitle(window)}`, '']
    if (shown.length === 0) out.push('  no review attempts in this window')
    else out.push(...lines.slice(0, split))
    out.push('', ...lines.slice(split), '')
    if (asks.count > 0) out.push(asksLine, '')
    const marked = shown.some((a) => isMarked(a.totals)) || isMarked(totals.allTime)
    if (marked) out.push(`  ${UNREPORTED_NOTE}`)
    if (window.kind === 'days' && window.days > USAGE_KEEP_DAYS) {
      out.push(
        `  PRowlet keeps ${USAGE_KEEP_DAYS} days of usage, so this shows at most the last ${USAGE_KEEP_DAYS} days.`,
      )
    }
    out.push(`  ${WINDOW_NOTE}`, `  ${USAGE_NOTE}`)
    context.io.out(`${out.join('\n')}\n`)
    return EXIT_OK
  })
}
