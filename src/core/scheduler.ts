// When the next review may start: the pure decision, and the settings it follows.
//
//   queue, clock, settings, today's count, usage pause, interactive session
//        │
//        ▼
//   decide ──► run            start the next job now
//         ──► idle           nothing is waiting
//         ──► wait until T   with a typed reason (and no T while a review is running)
//
// Order: every place taken by a review under way (`reviews_at_once`), then a pause (the owner's, or PRowlet's own after the usage limit
// kept coming back), then nothing queued, then the blocks that name an instant (a usage-limit pause,
// a throttle's short hold, the circuit breaker, quiet hours, the daily cap: the latest instant wins,
// since nothing can start before all of them end), then an interactive Claude session (checked again soon). Time is the
// `now` handed in and the zone is the owner's, so every case is testable with a fixed clock.

import { DEFAULT_PANEL_OPTIONS } from './panel.js'
import type { PanelOptions } from './panel.js'
import type { ReviewOptions } from './runner.js'
import { DEFAULT_REVIEW_OPTIONS } from './runner.js'
import type { InteractiveState } from './interactive.js'
import type { Timeouts } from './giveUp.js'
import type { Limits } from './limits.js'
import { DEFAULT_REVIEW_SETTINGS } from './reviewSettings.js'
import type { ReviewSettings } from './reviewSettings.js'
import { minutesLeft } from './firstReviewWait.js'
import { OWN_WAITS_WORDS, stillHeadWords } from './stateWords.js'
import { REVIEW_MODEL } from './usage.js'
import { MAY_BE_SOONER } from './usageLimit.js'
import type { UsagePause } from './usageLimit.js'
import { formatLocal, isValidTimeZone, minuteOfDay, nextLocalTime } from './zonedTime.js'

/** How long to wait before asking again whether an interactive session is still open. */
export const INTERACTIVE_RECHECK_MS = 2 * 60_000

/** A window of local clock time, in minutes since midnight; it may cross midnight (`22:00-07:00`). */
export type QuietHours = { startMinute: number; endMinute: number }

export type ScheduleConfig = {
  /** The owner's IANA time zone: quiet hours and "today" are read in it. */
  timeZone: string
  /** Reviews started per local day; null for no cap. */
  dailyCap: number | null
  quietHours: QuietHours | null
  /** Hold reviews while a Claude Code session of the owner's is open. */
  waitForInteractive: boolean
  /** What to do when open sessions cannot be detected. */
  whenInteractiveUnknown: 'run' | 'wait'
  /** `reviews_at_once`, 1 to `MOST_REVIEWS_AT_ONCE`; absent means 1. Read it with `reviewPlaces`. */
  reviewsAtOnce?: number
  /** What one review may spend in total, split across the panel's passes, in dollars; null for no budget. */
  reviewBudgetUsd: number | null
  /** The model every review pass runs on (`--model`); null leaves the owner's own default. */
  reviewModel: string | null
  /** Whether a chat answer is written as it arrives. */
  askStream: boolean
  /** The model a chat answer runs on; null follows the review model. */
  askModel: string | null
  /** What one chat answer may spend, in dollars; null for no budget. */
  askBudgetUsd: number | null
}

export const DEFAULT_ASK_STREAM = true

export const DEFAULT_SCHEDULE: Omit<ScheduleConfig, 'timeZone'> = {
  dailyCap: null,
  quietHours: null,
  waitForInteractive: false,
  whenInteractiveUnknown: 'run',
  reviewBudgetUsd: null,
  reviewModel: null,
  askStream: DEFAULT_ASK_STREAM,
  askModel: null,
  askBudgetUsd: null,
}

/** The most `reviews_at_once` may be. */
export const MOST_REVIEWS_AT_ONCE = 4

/** How many reviews may be under way at once under these settings. */
export const reviewPlaces = (config: Pick<ScheduleConfig, 'reviewsAtOnce'>): number =>
  config.reviewsAtOnce ?? 1

/** The reviewer pass's part of a budget; the disprove pass gets the rest. */
const REVIEWER_SHARE = 2 / 3

export type ConfigIssue = { key: string; message: string }

const MODEL_SENTENCE =
  'must be a model alias or name of up to 100 letters, digits, dots, dashes, underscores, colons and square brackets, such as "sonnet" or "opus[1m]"'

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

/** `22:00-07:00` as minutes; null for an empty string or `off`; a string error for anything else. */
export function parseQuietHours(text: string): QuietHours | null | string {
  const value = text.trim().toLowerCase()
  if (value === '' || value === 'off' || value === 'none') return null
  const parts = value.split('-')
  const start = parts.length === 2 ? HHMM.exec((parts[0] as string).trim()) : null
  const end = parts.length === 2 ? HHMM.exec((parts[1] as string).trim()) : null
  if (start === null || end === null)
    return 'must look like "22:00-07:00" (24-hour times), or be empty for none'
  const startMinute = Number(start[1]) * 60 + Number(start[2])
  const endMinute = Number(end[1]) * 60 + Number(end[2])
  if (startMinute === endMinute) return 'the start and the end are the same time'
  return { startMinute, endMinute }
}

/**
 * The settings from their `config.toml` keys (already parsed to plain values), each checked. A bad
 * value is an issue naming its key, never a silent default. `systemTimeZone` is used when
 * `time_zone` is absent.
 *
 *   max_reviews_per_day   whole number; absent or 0 means no cap (no upper bound)
 *   quiet_hours           "22:00-07:00" or ""
 *   time_zone             an IANA name
 *   wait_for_interactive  true | false
 *   interactive_unknown   "run" | "wait"
 *   reviews_at_once       a whole number from 1 to 4; absent means 1
 *   review_budget_usd     a number above 0 (no upper bound); absent means no budget
 *   review_model          a model alias or name (letters, digits, . _ : - [ ]), up to 100 characters; absent means the default
 *   ask_stream            true | false; absent means true
 *   ask_model             a model, as review_model; absent follows review_model
 *   ask_budget_usd        a number above 0; absent means no budget
 */
export function resolveScheduleConfig(
  input: Readonly<Record<string, unknown>>,
  systemTimeZone: string,
): { ok: true; value: ScheduleConfig } | { ok: false; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = []
  const bad = (key: string, message: string): void => void issues.push({ key, message })
  const config: ScheduleConfig = { ...DEFAULT_SCHEDULE, timeZone: systemTimeZone }

  const zone = input['time_zone']
  if (zone !== undefined) {
    if (typeof zone === 'string' && isValidTimeZone(zone)) config.timeZone = zone
    else bad('time_zone', 'must be a time zone name such as "America/Los_Angeles"')
  } else if (!isValidTimeZone(systemTimeZone)) {
    bad('time_zone', 'the system time zone is not known; set one such as "America/Los_Angeles"')
  }

  const cap = input['max_reviews_per_day']
  if (cap !== undefined) {
    if (typeof cap === 'number' && Number.isSafeInteger(cap) && cap >= 0) {
      config.dailyCap = cap === 0 ? null : cap
    } else bad('max_reviews_per_day', 'must be a whole number, or 0 for no cap')
  }

  const quiet = input['quiet_hours']
  if (quiet !== undefined) {
    const parsed = typeof quiet === 'string' ? parseQuietHours(quiet) : 'must be a string'
    if (typeof parsed === 'string') bad('quiet_hours', parsed)
    else config.quietHours = parsed
  }

  const wait = input['wait_for_interactive']
  if (wait !== undefined) {
    if (typeof wait === 'boolean') config.waitForInteractive = wait
    else bad('wait_for_interactive', 'must be true or false')
  }

  const unknown = input['interactive_unknown']
  if (unknown !== undefined) {
    if (unknown === 'run' || unknown === 'wait') config.whenInteractiveUnknown = unknown
    else bad('interactive_unknown', 'must be "run" or "wait"')
  }

  const atOnce = input['reviews_at_once']
  if (atOnce !== undefined) {
    if (
      typeof atOnce === 'number' &&
      Number.isInteger(atOnce) &&
      atOnce >= 1 &&
      atOnce <= MOST_REVIEWS_AT_ONCE
    ) {
      config.reviewsAtOnce = atOnce
    } else bad('reviews_at_once', `must be a whole number from 1 to ${MOST_REVIEWS_AT_ONCE}`)
  }

  const budget = input['review_budget_usd']
  if (budget !== undefined) {
    if (typeof budget === 'number' && Number.isFinite(budget) && budget > 0) {
      config.reviewBudgetUsd = budget
    } else bad('review_budget_usd', 'must be a number of dollars above 0')
  }

  const model = input['review_model']
  if (model !== undefined) {
    if (typeof model === 'string' && REVIEW_MODEL.test(model)) config.reviewModel = model
    else bad('review_model', MODEL_SENTENCE)
  }

  const stream = input['ask_stream']
  if (stream !== undefined) {
    if (typeof stream === 'boolean') config.askStream = stream
    else bad('ask_stream', 'must be true or false')
  }

  const askModel = input['ask_model']
  if (askModel !== undefined) {
    if (typeof askModel === 'string' && REVIEW_MODEL.test(askModel)) config.askModel = askModel
    else bad('ask_model', MODEL_SENTENCE)
  }

  const askBudget = input['ask_budget_usd']
  if (askBudget !== undefined) {
    if (typeof askBudget === 'number' && Number.isFinite(askBudget) && askBudget > 0) {
      config.askBudgetUsd = askBudget
    } else bad('ask_budget_usd', 'must be a number of dollars above 0')
  }

  return issues.length > 0 ? { ok: false, issues } : { ok: true, value: config }
}

/** The chat settings of `[schedule]` that are set, as `key = value` text for `status` and `doctor`; `ask_stream` shows when it is off. */
export function describeAskSchedule(
  config: Pick<ScheduleConfig, 'askStream' | 'askModel' | 'askBudgetUsd'>,
): string[] {
  const set: string[] = []
  if (config.askStream !== DEFAULT_ASK_STREAM) set.push(`ask_stream = ${config.askStream}`)
  if (config.askModel !== null) set.push(`ask_model = "${config.askModel}"`)
  if (config.askBudgetUsd !== null) set.push(`ask_budget_usd = ${config.askBudgetUsd}`)
  return set
}

/**
 * The engine's per-pass options for one review's budget: a budget is split between the reviewer
 * pass and the disprove pass in 2 to 1 proportion, and the timeouts stay as they are. With no
 * budget, neither pass has one.
 */
export function reviewOptionsFor(
  config: Pick<ScheduleConfig, 'reviewBudgetUsd'>,
  base: ReviewOptions = DEFAULT_REVIEW_OPTIONS,
): ReviewOptions {
  const budget = config.reviewBudgetUsd
  if (budget === null) return { ...base, reviewerBudgetUsd: null, disproveBudgetUsd: null }
  const cents = (usd: number): number => Math.max(0.01, Math.round(usd * 100) / 100)
  return {
    ...base,
    reviewerBudgetUsd: cents(budget * REVIEWER_SHARE),
    disproveBudgetUsd: cents(budget * (1 - REVIEWER_SHARE)),
  }
}

/**
 * The panel's options for the configured per-review budget: the whole budget is one review's total,
 * shared out between its passes (budget.ts). With no budget configured there is none (null): no pass
 * is given a spending cap.
 */
export function panelOptionsFor(
  config: Pick<ScheduleConfig, 'reviewBudgetUsd'> & Partial<Pick<ScheduleConfig, 'reviewModel'>>,
  limits: Pick<Limits, 'maxVerifiedFindings'>,
  timeouts: Pick<Timeouts, 'lensMs' | 'topupMs' | 'crossMs' | 'verifyMs'> &
    Partial<Pick<Timeouts, 'traceMs' | 'tiebreakMs'>>,
  review: ReviewSettings = DEFAULT_REVIEW_SETTINGS,
  base: PanelOptions = DEFAULT_PANEL_OPTIONS,
): PanelOptions {
  const budget = config.reviewBudgetUsd
  return {
    ...base,
    totalBudgetUsd: budget,
    model: config.reviewModel ?? null,
    maxVerifiedFindings: limits.maxVerifiedFindings,
    trace: review.trace,
    traceModel: review.traceModel,
    tiebreakModel: review.tiebreakModel,
    effort: review.effort,
    traceEffort: review.traceEffort,
    approvalTraceEffort: review.approvalTraceEffort,
    tiebreakEffort: review.tiebreakEffort,
    lensesDisagree: review.lensesDisagree,
    ...(review.lookups ? { lookups: true } : {}),
    big: {
      minLines: review.bigMinLines,
      minFiles: review.bigMinFiles,
      budgetUsd: review.bigReviewBudgetUsd,
    },
    ...(timeouts.traceMs === undefined ? {} : { traceTimeoutMs: timeouts.traceMs }),
    ...(timeouts.tiebreakMs === undefined ? {} : { tiebreakTimeoutMs: timeouts.tiebreakMs }),
    lensTimeoutMs: timeouts.lensMs,
    topupTimeoutMs: timeouts.topupMs,
    crossTimeoutMs: timeouts.crossMs,
    verifyTimeoutMs: timeouts.verifyMs,
  }
}

export type WaitReason =
  | { reason: 'already-running' }
  | { reason: 'paused' }
  | { reason: 'paused-usage-limit' }
  | { reason: 'usage-limit-check'; scope: string; resetText: string | null }
  | { reason: 'throttle' }
  | { reason: 'request-reserve' }
  | { reason: 'usage-limit'; scope: string; resetText: string | null }
  | { reason: 'circuit-breaker' }
  | { reason: 'first-review-wait'; minutesLeft: number }
  | { reason: 'quiet-hours' }
  | { reason: 'daily-cap'; cap: number; done: number }
  | { reason: 'interactive-session'; detection: 'open' | 'unknown' }

export type NextAction =
  | { action: 'run' }
  /** `ownWaiting`: the owner's own pull requests are queued, and none of them may start yet. */
  | { action: 'idle'; ownWaiting?: true }
  /** `until` is an instant (ms), or null when it is "when the running review ends". */
  | ({ action: 'wait'; until: number | null } & WaitReason)

export type DecideInput = {
  now: number
  config: ScheduleConfig
  /** Jobs waiting to be reviewed and ready to start (a first review still waiting for its head to stand still is not counted). */
  queued: number
  /** The earliest time a queued first review that is still waiting for its head to stand still may start; absent or null when none waits. */
  firstReviewReadyAt?: number | null
  /** Queued reviews of the owner's own pull requests that `queued` leaves out: they wait for colleagues' ones. */
  ownWaiting?: number
  /** How many reviews are under way; none may start once they fill `reviews_at_once`. */
  running: number
  /** Reviews are paused: by the owner, or by PRowlet itself (see `pausedFor`). */
  paused: boolean
  /** Why PRowlet paused itself, when it did. */
  pausedFor?: 'usage-limit' | null
  /** Reviews started on the local day `now` falls on. */
  reviewsToday: number
  /** The stored pause; one whose `until` has passed is ignored. */
  usagePause: UsagePause | null
  /** Reviews are held until this time by the circuit breaker (see breaker.ts); absent or null when they are not. */
  breakerUntil?: number | null
  /** Reviews are held until this time after a rate-limit signal that was not a usage limit; absent or null when they are not. */
  throttleUntil?: number | null
  /** Reviews do not start until this time because `reserve_requests` holds the GitHub reads a claim needs; absent or null when it does not. */
  reserveUntil?: number | null
  interactive: InteractiveState
}

export function inQuietHours(now: number, quiet: QuietHours, timeZone: string): boolean {
  const m = minuteOfDay(now, timeZone)
  return quiet.startMinute < quiet.endMinute
    ? m >= quiet.startMinute && m < quiet.endMinute
    : m >= quiet.startMinute || m < quiet.endMinute
}

/** When the quiet hours that hold at `now` end; null outside them, or with none set. */
export function quietUntil(now: number, quiet: QuietHours | null, timeZone: string): number | null {
  if (quiet === null || !inQuietHours(now, quiet, timeZone)) return null
  return nextLocalTime(now, timeZone, {
    hour: Math.floor(quiet.endMinute / 60),
    minute: quiet.endMinute % 60,
  })
}

/** When quiet hours next begin after `now`; null with none set. */
export function nextQuietStart(
  now: number,
  quiet: QuietHours | null,
  timeZone: string,
): number | null {
  if (quiet === null) return null
  return nextLocalTime(now, timeZone, {
    hour: Math.floor(quiet.startMinute / 60),
    minute: quiet.startMinute % 60,
  })
}

export function decide(input: DecideInput): NextAction {
  const { now, config } = input
  if (input.running >= reviewPlaces(config))
    return { action: 'wait', until: null, reason: 'already-running' }
  if (input.paused) {
    return {
      action: 'wait',
      until: null,
      reason: input.pausedFor === 'usage-limit' ? 'paused-usage-limit' : 'paused',
    }
  }
  const ready = input.firstReviewReadyAt
  const stillWaiting = ready !== undefined && ready !== null && ready > now
  if (input.queued === 0 && !stillWaiting) {
    return (input.ownWaiting ?? 0) > 0 ? { action: 'idle', ownWaiting: true } : { action: 'idle' }
  }

  const blocks: ({ until: number } & WaitReason)[] = []
  const pause = input.usagePause
  if (pause !== null && pause.until > now) {
    blocks.push({
      until: pause.until,
      reason: 'usage-limit',
      scope: pause.scope,
      resetText: pause.resetText,
    })
  }
  if (
    input.throttleUntil !== undefined &&
    input.throttleUntil !== null &&
    input.throttleUntil > now
  ) {
    blocks.push({ until: input.throttleUntil, reason: 'throttle' })
  }
  if (input.reserveUntil !== undefined && input.reserveUntil !== null && input.reserveUntil > now) {
    blocks.push({ until: input.reserveUntil, reason: 'request-reserve' })
  }
  if (input.breakerUntil !== undefined && input.breakerUntil !== null && input.breakerUntil > now) {
    blocks.push({ until: input.breakerUntil, reason: 'circuit-breaker' })
  }
  const quietEnd = quietUntil(now, config.quietHours, config.timeZone)
  if (quietEnd !== null) blocks.push({ until: quietEnd, reason: 'quiet-hours' })
  if (config.dailyCap !== null && input.reviewsToday >= config.dailyCap) {
    blocks.push({
      until: nextLocalTime(now, config.timeZone, { hour: 0, minute: 0 }),
      reason: 'daily-cap',
      cap: config.dailyCap,
      done: input.reviewsToday,
    })
  }
  // with nothing else ready, the wait for a head to stand still is one more hold, and the longest hold is the one named
  if (input.queued === 0 && stillWaiting) {
    blocks.push({
      until: ready,
      reason: 'first-review-wait',
      minutesLeft: minutesLeft(ready, now),
    })
  }
  let latest: ({ until: number } & WaitReason) | undefined
  for (const block of blocks) if (latest === undefined || block.until > latest.until) latest = block
  if (latest !== undefined) return { action: 'wait', ...latest }

  if (config.waitForInteractive) {
    const holds =
      input.interactive === 'open' ||
      (input.interactive === 'unknown' && config.whenInteractiveUnknown === 'wait')
    if (holds) {
      return {
        action: 'wait',
        until: now + INTERACTIVE_RECHECK_MS,
        reason: 'interactive-session',
        detection: input.interactive === 'open' ? 'open' : 'unknown',
      }
    }
  }
  return { action: 'run' }
}

/** How many reviews are under way and how many may be, and what to say of the owner's own that wait. */
export type Load = { running: number; places: number; own?: string }

/**
 * One line for `status` and the log: what is being waited for, and until when in the owner's time. With two or more
 * places it also says how many reviews are running.
 */
export function describeNextAction(action: NextAction, timeZone: string, load?: Load): string {
  if (load === undefined || load.places < 2) return nextWords(action, timeZone)
  const { running, places, own } = load
  const waitsOwn = action.action === 'idle' && action.ownWaiting === true
  if (running === 0) {
    return waitsOwn && own !== undefined ? `waiting: ${own}` : nextWords(action, timeZone)
  }
  // more than the places: a number lowered in config.toml while they run
  const count = running > places ? `${running}` : `${running} of ${places}`
  const head = `${count} ${count === '1' ? 'review is' : 'reviews are'} running`
  if (action.action === 'wait' && action.reason === 'already-running') return head
  if (action.action === 'idle') {
    return `${head}; ${waitsOwn ? (own ?? nextWords(action, timeZone)) : 'nothing else is ready to start'}`
  }
  return `${head}; ${nextWords(action, timeZone)}`
}

function nextWords(action: NextAction, timeZone: string): string {
  if (action.action === 'run') return 'ready to review the next pull request'
  if (action.action === 'idle') {
    return action.ownWaiting === true
      ? `waiting: ${OWN_WAITS_WORDS}`
      : 'nothing is waiting for a review'
  }
  const until = action.until === null ? '' : ` until ${formatLocal(action.until, timeZone)}`
  switch (action.reason) {
    case 'already-running':
      return 'a review is already running'
    case 'paused':
      return 'paused by you: `prowlet resume` starts reviewing again'
    case 'paused-usage-limit':
      return 'paused by PRowlet: the Claude usage limit kept coming back; `prowlet resume` starts reviewing again'
    case 'usage-limit': {
      const which = action.scope === '' ? 'usage' : action.scope
      return `paused${until}: the Claude ${which} limit was reached; ${MAY_BE_SOONER}`
    }
    case 'usage-limit-check': {
      const which = action.scope === '' ? 'usage' : action.scope
      return `the Claude ${which} limit's wait is over; one small check runs before the next review`
    }
    case 'throttle':
      return `waiting${until}: Claude is rate-limiting requests`
    case 'request-reserve':
      return `waiting${until}: your \`reserve_requests\` setting keeps the GitHub requests that are left for your other tools`
    case 'circuit-breaker':
      return `paused${until}: reviews keep failing for the same kind of reason`
    case 'first-review-wait':
      return `waiting${until}: ${stillHeadWords(action.minutesLeft)}`
    case 'quiet-hours':
      return `waiting${until}: quiet hours`
    case 'daily-cap':
      return `waiting${until}: ${action.done} of ${action.cap} reviews started today`
    case 'interactive-session':
      return action.detection === 'open'
        ? `waiting${until}: a Claude Code session is open (checked again soon)`
        : `waiting${until}: open Claude Code sessions could not be checked, and the setting says wait`
  }
}
