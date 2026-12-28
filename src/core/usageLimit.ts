// Telling a usage limit from an ordinary failure, and turning one into a pause.
//
//   a failed run's output ──classifyUsageLimit (inside the engine)──► hit { scope, reset clause } | null
//   hit ──pauseAfterLimit(now, zone, previous pause)──► pause { until, hits, ... }
//
// A limit is the owner's seat running out, not this job's fault: the job goes back to the queue
// without an attempt counted, and the whole queue waits until the reset plus a random one to three
// minutes. The wording of a limit message in `claude -p` has not been recorded yet; the patterns
// below come from the messages the interactive client documents and are unverified for `-p` output.
// A message that is not recognised is an ordinary failure, which
// fails closed: it counts an attempt. So is a message about money (a spending, billing or credit
// cap) and one saying an administrator switched Claude off for the account: neither lifts by
// waiting, so pausing the queue for it would stall it for good. Only the text around the limit
// phrase is checked for the money wording, so an unrelated word elsewhere in the output cannot hide
// a limit.
//
// When a pause ends, `scheduling.ts` runs one tiny check before the next review (see `afterCheckFailed`
// for the retry schedule). While the pause is still in force it runs the same check every
// `EARLY_CHECK_MS` (see `earlyCheckDue`), since the limit can lift early: the owner switches to another
// account or buys more. A switch of account is noticed sooner (`seatLook.ts`) and makes the check due at
// once. The pause's counters, the time of its last early check and the account's fingerprint live in the
// stored `UsagePause`.

import type { Rng } from './ports.js'
import { isValidTimeZone, localDay, localParts, nextLocalTime, wallInstants } from './zonedTime.js'

/**
 * The queue stays paused past the stated reset by a random time from the first to the second of these,
 * so the first retry is not a second early and the owner's other tools do not all start at the reset.
 */
export const RESET_MARGIN_MIN_MS = 60_000
export const RESET_MARGIN_MAX_MS = 180_000
/** The wait when a limit gives no usable time: 15 minutes, doubling per consecutive hit, up to 3 hours. */
export const BACKOFF_FIRST_MS = 15 * 60_000
export const BACKOFF_MAX_MS = 3 * 3_600_000
/** The waits before the first, second and third retry of a failed check; later retries keep the last. */
export const CHECK_RETRY_MS: readonly number[] = [2 * 60_000, 4 * 60_000, 8 * 60_000]
/** While a wait is in force, Claude is checked this long after the limit was seen or last checked. */
export const EARLY_CHECK_MS = 15 * 60_000
/** The longest gap: it doubles each time a check answers and the next review is refused anyway. */
export const EARLY_CHECK_MAX_MS = 4 * 3_600_000
/** A check the owner asked for (`prowlet resume`) still waits this long after the one before it. */
export const ASKED_CHECK_GAP_MS = 60_000
/** What every sentence that says when a wait ends adds. */
export const MAY_BE_SOONER = 'PRowlet keeps checking, so it may be sooner'
/** Consecutive hits older than this start the count again. */
const HITS_FORGOTTEN_AFTER_MS = 24 * 3_600_000
/** A stored pause is never obeyed for longer than this after the limit was seen: an edited database cannot pause for ever. */
export const MAX_PAUSE_MS = 8 * 86_400_000
/** A stated clock time that went by this recently is not a reset to wait for: the message was stale or the clock reading is not the limit's. */
export const STALE_RESET_MS = 15 * 60_000
/** The length of a session limit; a session reset further away than this is not read as stated. */
const SESSION_HOURS = 5

/** What the message said about when the limit lifts: a clock time, maybe a weekday or a month and day, maybe a zone. */
export type ResetClause = {
  hour: number
  minute: number
  /** 0 = Sunday; absent when the message names no day. */
  weekday?: number
  /** 1 to 12, with `day`, when the message gave a date ("resets Nov 29 at 3am"); the year is never stated. */
  month?: number
  day?: number
  /** An IANA zone the message named in parentheses, when it did. */
  zone?: string
  /** The clause rebuilt from the parsed fields only, for display (never the printed wording). */
  text: string
}

export type UsageLimitHit = {
  /** `session`, `weekly`, `opus` or `N-hour`; empty when the message named none of those. */
  scope: string
  reset: ResetClause | null
}

/** The pause kept in the state database. */
export type UsagePause = {
  /** The queue starts nothing before this instant (ms). */
  until: number
  /** Limits hit in a row, for the back-off; cleared by the next review that works. */
  hits: number
  /** Limits in a row that came straight after an earlier pause ended (0 for the first); `[retries] usage_limit_repeats` makes PRowlet stop by itself. */
  relimits: number
  /** True once the check at the end of the wait has been answered (or the wait was let go after repeated failed checks): reviews may start. */
  cleared: boolean
  /** Checks in a row that failed for a reason other than a limit. */
  failedChecks: number
  /** When the last limit was seen (ms). */
  at: number
  scope: string
  /** `reset`: the message's own time; `backoff`: no usable time, so a growing wait. */
  source: 'reset' | 'backoff'
  /** The message's reset wording, when it had one. */
  resetText: string | null
  /** When the last early check started (ms); absent before the first. */
  checkedAt?: number
  /** The owner asked for a check that has not started yet. */
  asked?: boolean
  /** The fingerprint of the Claude account signed in during the wait (`seatLook.ts`): a SHA-256, never the account. */
  seat?: string
  /** Another account was seen, and the check that follows has not started yet. */
  switched?: boolean
  /** The check begun at `checkedAt` has not ended, for the screens to say so. */
  checking?: boolean
  /** Early checks answered since a review last worked or a reset passed; the gap between checks doubles with each. */
  early?: number
  /** When the wait an early check ended was to end (ms): a refused review goes back to it. */
  wasUntil?: number
}

/** Wording about money or a spending allowance: waiting does not lift it. */
const NOT_A_PAUSE =
  /\b(?:spend(?:ing)?[ -](?:limit|cap)|monthly (?:spend(?:ing)? )?cap|billing|credit (?:balance|limit)|out of credits|budget)\b/i
/** How far either side of the limit phrase counts as "around" it when the line is very long. */
const AROUND_CHARS = 200

/**
 * Wording that says an administrator or the organisation switched Claude off for the account (or
 * paused it with a daily cap): waiting never lifts it. The first two alternatives are the wording
 * Seat Relay's own matcher treats the same way; the rest are the wordings the owner named. All are
 * unverified for `claude -p` output.
 */
const ADMIN_PAUSE =
  /\b(?:disabled by your admin(?:istrator)?|allocation has been disabled|your organi[sz]ation (?:has )?(?:paused|disabled|turned off)|paused by your (?:admin(?:istrator)?|organi[sz]ation)|daily (?:usage )?cap (?:was |has been |is )?(?:reached|paused|hit))/i

/** Whether the text says an administrator switched Claude off for this account. */
export function isAdminPause(output: string): boolean {
  return ADMIN_PAUSE.test(output)
}

/** Only these scope words are kept, so no free text from `claude`'s output is stored. */
const KNOWN_SCOPE = /^(?:session|weekly|opus|\d{1,3}-hour)$/

/** The line holding `index`, cut to `AROUND_CHARS` either side of it, and where `index` falls in it. */
function around(text: string, index: number): { window: string; offset: number } {
  const start = Math.max(text.lastIndexOf('\n', index - 1) + 1, index - AROUND_CHARS)
  const nl = text.indexOf('\n', index)
  const end = Math.min(nl === -1 ? text.length : nl, index + AROUND_CHARS)
  return { window: text.slice(start, end), offset: index - start }
}

const HIT_PATTERNS: readonly RegExp[] = [
  /\bhit your\s+(?:([a-z0-9][a-z0-9 -]{0,30}?)\s+)?limit\b/gi,
  /\breached your\s+(?:([a-z0-9][a-z0-9 -]{0,30}?)\s+)?(?:usage\s+)?limit\b/gi,
  /\busage limit reached\b/gi,
]

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const MONTH_NAMES = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
]

// "resets 8pm", "resets Fri 3pm", "resets Nov 29 at 3am (America/Los_Angeles)", "resets November 29 at
// 3:30pm", "resets Nov 29, 3am": an optional weekday or an optional month and day, then the clock.
const RESET =
  /\bresets?\s+(?:at\s+)?(?:(?<month>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?<date>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?|(?<weekday>sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>[ap])\.?m\.?(?:\s*\((?<zone>[^)]{1,64})\))?/i

function parseReset(text: string): ResetClause | null {
  const m = RESET.exec(text)
  if (m === null) return null
  const g = m.groups as Record<string, string | undefined>
  const hour12 = Number(g['hour'])
  const minute = g['minute'] === undefined ? 0 : Number(g['minute'])
  if (hour12 < 1 || hour12 > 12 || minute > 59) return null
  const pm = (g['meridiem'] as string).toLowerCase() === 'p'
  const zone = g['zone']?.trim()
  const weekday =
    g['weekday'] === undefined ? undefined : WEEKDAYS.indexOf(g['weekday'].toLowerCase())
  const month = g['month'] === undefined ? undefined : MONTHS.indexOf(g['month'].toLowerCase()) + 1
  const date = g['date'] === undefined ? undefined : Number(g['date'])
  if (date !== undefined && (date < 1 || date > 31)) return null
  const validZone = zone !== undefined && isValidTimeZone(zone) ? zone : undefined
  const clock = `${hour12}:${String(minute).padStart(2, '0')}${pm ? 'pm' : 'am'}`
  const when =
    month !== undefined && date !== undefined
      ? `${MONTH_NAMES[month - 1] as string} ${date} at `
      : weekday === undefined
        ? ''
        : `${WEEKDAY_NAMES[weekday] as string} `
  return {
    hour: (hour12 % 12) + (pm ? 12 : 0),
    minute,
    ...(weekday === undefined ? {} : { weekday }),
    ...(month === undefined || date === undefined ? {} : { month, day: date }),
    ...(validZone === undefined ? {} : { zone: validZone }),
    text: `resets ${when}${clock}${validZone === undefined ? '' : ` (${validZone})`}`,
  }
}

/**
 * Reads a usage limit out of what a failed run printed (both streams, in full), or returns null.
 * The caller decides that the run failed; this only reads the wording. Every match of every phrase
 * is tried in turn: one with wording about money or a spending allowance around it is passed over
 * (a later real limit still counts), and the reset is read only from the same line and window.
 */
export function classifyUsageLimit(output: string): UsageLimitHit | null {
  for (const pattern of HIT_PATTERNS) {
    for (const m of output.matchAll(pattern)) {
      const { window, offset } = around(output, m.index)
      if (NOT_A_PAUSE.test(window)) continue
      const scope = (m[1] ?? '').trim().toLowerCase()
      return {
        scope: KNOWN_SCOPE.test(scope) ? scope : '',
        reset: parseReset(window.slice(offset)),
      }
    }
  }
  return null
}

const DAY_MS = 86_400_000
/** A stated date further ahead than this is not believed (the longest limit is a week). */
const MAX_DATED_WAIT_MS = 8 * DAY_MS

/**
 * The instant a dated clause ("Nov 29 at 3am") points at, or null when it is not a believable stated
 * reset. The year is never stated: this year's date is used when it is still ahead, and then it must
 * be within 8 days. A date already past is not believed (the limit has lifted, or the message is
 * stale), except that when next year's date is within 8 days it is taken in the next year (a message
 * about 2 January read on 30 December). A date that does not exist (31 February) is never believed.
 */
function resolveDated(reset: ResetClause, now: number, zone: string): number | null {
  if (reset.month === undefined || reset.day === undefined) return null
  const at = (year: number): number | null => {
    const probe = new Date(Date.UTC(year, (reset.month as number) - 1, reset.day as number))
    if (probe.getUTCMonth() !== (reset.month as number) - 1) return null // 31 February and the like
    return (
      wallInstants(
        zone,
        { year, month: reset.month as number, day: reset.day as number },
        reset.hour,
        reset.minute,
      )[0] ?? null
    )
  }
  const year = localParts(now, zone).year
  const thisYear = at(year)
  if (thisYear !== null && thisYear > now) {
    return thisYear - now <= MAX_DATED_WAIT_MS ? thisYear : null
  }
  const nextYear = at(year + 1)
  return nextYear !== null && nextYear - now <= MAX_DATED_WAIT_MS ? nextYear : null
}

/**
 * The instant a reset clause points at: the next time that clock reading comes round after `now`, or,
 * for a clause with a date, that date (null when the date is not believable, see `resolveDated`).
 */
export function resolveReset(
  reset: ResetClause,
  now: number,
  ownerTimeZone: string,
): number | null {
  if (reset.month !== undefined) return resolveDated(reset, now, reset.zone ?? ownerTimeZone)
  return nextLocalTime(now, reset.zone ?? ownerTimeZone, {
    hour: reset.hour,
    minute: reset.minute,
    ...(reset.weekday === undefined ? {} : { weekday: reset.weekday }),
  })
}

export function backoffMs(hits: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(Math.max(hits, 1) - 1, 20))
}

/** The hours a scope's limit lasts, when its name says: a reset further away than that is not believed. */
function scopeHours(scope: string): number | null {
  if (scope === 'session') return SESSION_HOURS
  const m = /^(\d{1,3})-hour$/.exec(scope)
  return m === null ? null : Number(m[1])
}

/**
 * The pause a limit hit starts. With a reset time in the message the queue waits until the reset plus
 * a random one to three minutes; without one, it backs off. When the same pause is hit again straight
 * after, the longer of the two waits wins, so a wrongly read time cannot make the queue spin. The
 * back-off stops growing at `BACKOFF_MAX_MS`; what ends the waiting for good is `[retries] usage_limit_repeats` (5 unless set), counted by the caller.
 *
 * A stated time is not believed, and the back-off is used instead, when the clock reading went by
 * in the last `STALE_RESET_MS` (the reset is already past, so the "next" one would be a day away)
 * or when a session or N-hour limit would end further away than its own length.
 */
export function pauseAfterLimit(input: {
  hit: UsageLimitHit
  now: number
  ownerTimeZone: string
  previous: UsagePause | null
  /** Draws the random part of the margin after a stated reset. */
  rng: Rng
}): UsagePause {
  const { hit, now, previous, rng } = input
  // A check ended the wait early and the review was refused all the same. That is the check's mistake, not one more
  // limit in a row: the counters stay, and the wait goes back to the stated reset unless this message states one.
  if (
    previous?.cleared === true &&
    previous.early !== undefined &&
    (previous.wasUntil ?? 0) > now
  ) {
    const fresh = pauseAfterLimit({ ...input, previous: null })
    const { until, source, resetText } = fresh.source === 'reset' ? fresh : previous
    return {
      ...fresh,
      until: fresh.source === 'reset' ? until : (previous.wasUntil as number),
      source,
      resetText,
      hits: previous.hits,
      relimits: previous.relimits,
      early: previous.early,
    }
  }
  // The wait this limit began is still in force, so the review that met it now was already running beside the first:
  // the same limit, not one more in a row. The later of the two ends stands, with what it was said of, and what the
  // early checks have learned stays.
  if (previous !== null && !previous.cleared && previous.until > now) {
    const fresh = pauseAfterLimit({ ...input, previous: null })
    const later = fresh.until > previous.until ? fresh : previous
    const { until, source, resetText, scope } = later
    const { hits, relimits, early, seat, switched, asked, checkedAt } = previous
    return {
      ...fresh,
      ...(early === undefined ? {} : { early }),
      ...(asked === undefined ? {} : { asked }),
      ...(checkedAt === undefined ? {} : { checkedAt }),
      ...(seat === undefined ? {} : { seat }),
      ...(switched === undefined ? {} : { switched }),
      until,
      source,
      resetText,
      scope,
      hits,
      relimits,
    }
  }
  const recent = previous !== null && now - previous.at < HITS_FORGOTTEN_AFTER_MS
  const hits = recent ? previous.hits + 1 : 1
  const backoff = now + backoffMs(hits)
  let until = backoff
  let source: UsagePause['source'] = 'backoff'
  if (hit.reset !== null) {
    const clock = {
      hour: hit.reset.hour,
      minute: hit.reset.minute,
      ...(hit.reset.weekday === undefined ? {} : { weekday: hit.reset.weekday }),
    }
    const zone = hit.reset.zone ?? input.ownerTimeZone
    const nextReset = resolveReset(hit.reset, now, input.ownerTimeZone)
    const dated = hit.reset.month !== undefined
    const justPassed = !dated && nextLocalTime(now - STALE_RESET_MS, zone, clock) <= now
    const hours = scopeHours(hit.scope)
    const tooFar = nextReset === null || (hours !== null && nextReset - now > hours * 3_600_000)
    const stated =
      (nextReset ?? now) +
      RESET_MARGIN_MIN_MS +
      Math.floor(rng.next() * (RESET_MARGIN_MAX_MS - RESET_MARGIN_MIN_MS))
    if (!justPassed && !tooFar && !(hits > 1 && backoff > stated)) {
      until = stated
      source = 'reset'
    }
  }
  return {
    until,
    hits,
    relimits:
      previous !== null && now - previous.until < HITS_FORGOTTEN_AFTER_MS
        ? previous.relimits + 1
        : 0,
    cleared: false,
    failedChecks: 0,
    at: now,
    scope: hit.scope,
    source,
    resetText: hit.reset?.text ?? null,
  }
}

/** Whether the pause still holds reviews, so that a check could end it early. */
export function waitInForce(pause: UsagePause | null, now: number): pause is UsagePause {
  return pause !== null && !pause.cleared && pause.until > now
}

/**
 * When the next check of a wait in force is due, never earlier than `now`; null outside a wait, and while the check at
 * the end of one is being retried (`failedChecks`), whose next try is `until`, unless the owner or a switch of account
 * asks sooner. The last check is read from the stored pause, so a restart neither starts the 15 minutes again nor
 * checks at once. A recorded time ahead of the clock (a clock set back, an edited database) is ignored, and the check
 * that follows writes a good one.
 */
export function nextCheckAt(pause: UsagePause | null, now: number): number | null {
  if (!waitInForce(pause, now)) return null
  const past = (t: number | undefined): t is number => t !== undefined && t <= now
  const checked = past(pause.checkedAt) ? pause.checkedAt : undefined
  if (pause.asked === true || pause.switched === true) {
    return checked === undefined ? now : Math.max(now, checked + ASKED_CHECK_GAP_MS)
  }
  if (pause.failedChecks > 0) return null
  const last = checked ?? (past(pause.at) ? pause.at : undefined)
  const gap = Math.min(EARLY_CHECK_MAX_MS, EARLY_CHECK_MS * 2 ** Math.min(pause.early ?? 0, 10))
  return last === undefined ? now : Math.max(now, last + gap)
}

/** Whether an early check is due. */
export function earlyCheckDue(pause: UsagePause | null, now: number): boolean {
  return nextCheckAt(pause, now) === now
}

/** A check marked as running longer ago than this was left by a service that was killed. */
const CHECKING_MOST_MS = 5 * 60_000

/** What a screen says of the checks of a wait: one is running or due, when the next one is, or neither. */
export type WaitCheck = { nextCheck?: number; checking?: true }

/**
 * `WaitCheck` for a wait that a running service is checking. Nothing is said of a check that would come no sooner than
 * the end of the wait, or of one that is due while a review runs, which holds it back.
 */
export function waitCheck(
  pause: UsagePause,
  now: number,
  held: {
    reviewing: boolean
    /** The end of the quiet hours that hold at an instant, or null. */
    quietUntil(at: number): number | null
  },
): WaitCheck {
  const since = pause.checkedAt
  if (pause.checking === true && since !== undefined && since <= now) {
    if (now - since < CHECKING_MOST_MS) return { checking: true }
  }
  const due = nextCheckAt(pause, now)
  if (due === null) return {}
  const at = held.quietUntil(due) ?? due
  if (at >= pause.until) return {}
  if (at > now) return { nextCheck: at }
  return held.reviewing ? {} : { checking: true }
}

/** A time on the owner's clock as short as it can be told: `12:52` today, else with its date, `Jan 3 12:52`. */
export function shortWhen(at: number, now: number, zone: string): string {
  const p = localParts(at, zone)
  const clock = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
  return localDay(at, zone) === localDay(now, zone)
    ? clock
    : `${MONTH_NAMES[p.month - 1] as string} ${p.day} ${clock}`
}

/** `checking now`, `next check 10:37`, or null when there is nothing to say. */
export function checkWords(check: WaitCheck, now: number, zone: string): string | null {
  if (check.checking === true) return 'checking now'
  return check.nextCheck === undefined
    ? null
    : `next check ${shortWhen(check.nextCheck, now, zone)}`
}

/** What a failed check at the end of a wait does to the pause: let reviews start, or wait and check again. */
export function afterCheckFailed(
  pause: UsagePause,
  now: number,
): { resume: true } | { resume: false; until: number; failedChecks: number } {
  const failedChecks = pause.failedChecks + 1
  // A stated reset has passed by the time a check runs, so the third failed check lets reviews start.
  // Without a stated reset nothing says the limit lifted, so the checks go on.
  if (pause.source === 'reset' && failedChecks >= CHECK_RETRY_MS.length) return { resume: true }
  const wait = CHECK_RETRY_MS[Math.min(failedChecks - 1, CHECK_RETRY_MS.length - 1)] as number
  return { resume: false, until: now + wait, failedChecks }
}

const SEAT = /^[0-9a-f]{64}$/

/**
 * The stored pause, checked for shape: a value that is not a whole pause (an edited database, an
 * older layout) is `malformed` and ignored, never read as NaN. A pause missing the check counters (an
 * older layout) is read with them filled in as a first limit whose check has not run, and `until` is cut to `MAX_PAUSE_MS` after `at` and,
 * when `now` is given, after `now` (a recorded time in the future slips past the first cut).
 */
export function readUsagePause(
  value: unknown,
  now?: number,
): { pause: UsagePause | null; malformed: boolean } {
  if (value === null || value === undefined) return { pause: null, malformed: false }
  const v = value as Record<string, unknown>
  const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x)
  const ok =
    typeof value === 'object' &&
    finite(v['until']) &&
    finite(v['hits']) &&
    (v['relimits'] === undefined || finite(v['relimits'])) &&
    (v['cleared'] === undefined || typeof v['cleared'] === 'boolean') &&
    (v['failedChecks'] === undefined || finite(v['failedChecks'])) &&
    finite(v['at']) &&
    typeof v['scope'] === 'string' &&
    (v['source'] === 'reset' || v['source'] === 'backoff') &&
    (v['resetText'] === null || typeof v['resetText'] === 'string')
  if (!ok) return { pause: null, malformed: true }
  const stored = value as Omit<UsagePause, 'relimits' | 'cleared' | 'failedChecks'> &
    Partial<Pick<UsagePause, 'relimits' | 'cleared' | 'failedChecks'>>
  return {
    pause: {
      hits: stored.hits,
      at: stored.at,
      scope: stored.scope,
      source: stored.source,
      resetText: stored.resetText,
      relimits: Math.max(0, Math.floor(stored.relimits ?? 0)),
      cleared: stored.cleared ?? false,
      failedChecks: Math.max(0, Math.floor(stored.failedChecks ?? 0)),
      until: Math.min(stored.until, stored.at + MAX_PAUSE_MS, (now ?? Infinity) + MAX_PAUSE_MS),
      // Never a reason to drop the pause: a value that does not read is as good as none.
      ...(finite(v['checkedAt']) ? { checkedAt: v['checkedAt'] } : {}),
      ...(v['asked'] === true ? { asked: true } : {}),
      ...(typeof v['seat'] === 'string' && SEAT.test(v['seat']) ? { seat: v['seat'] } : {}),
      ...(v['switched'] === true ? { switched: true } : {}),
      ...(v['checking'] === true ? { checking: true } : {}),
      ...(finite(v['early']) && v['early'] >= 1 ? { early: Math.floor(v['early']) } : {}),
      ...(finite(v['wasUntil'])
        ? { wasUntil: Math.min(v['wasUntil'], (now ?? Infinity) + MAX_PAUSE_MS) }
        : {}),
    },
    malformed: false,
  }
}

/** The holds after the first, second and third throttle in a row; a fourth hands the failure to the circuit breaker. */
export const THROTTLE_HOLD_MS: readonly number[] = [2 * 60_000, 4 * 60_000, 8 * 60_000]

export type Throttle = { streak: number; until: number }

/** A throttle whose hold ended longer ago than this is forgotten: the next one starts at the first hold. */
export const THROTTLE_FORGOTTEN_MS = 30 * 60_000

/** The stored throttle, or null when it is not a whole one (an edited database). Its end is never read as more than the longest hold from `now`. */
export function readThrottle(value: unknown, now: number): Throttle | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  const streak = v['streak']
  const until = v['until']
  if (typeof streak !== 'number' || !Number.isInteger(streak) || streak < 1) return null
  if (typeof until !== 'number' || !Number.isFinite(until)) return null
  return { streak, until: Math.min(until, now + (THROTTLE_HOLD_MS.at(-1) as number)) }
}

/**
 * What one more throttle does: the next hold (2, then 4, then 8 minutes), or `breaker` once the
 * streak is past the holds, when the failure goes to the circuit breaker like any ordinary one.
 */
export function throttleFailure(
  previous: Throttle | null,
  now: number,
): { hold: true; throttle: Throttle } | { hold: false; streak: number } {
  const recent = previous !== null && now - previous.until <= THROTTLE_FORGOTTEN_MS
  const streak = (recent ? previous.streak : 0) + 1
  if (streak > THROTTLE_HOLD_MS.length) return { hold: false, streak }
  return { hold: true, throttle: { streak, until: now + (THROTTLE_HOLD_MS[streak - 1] as number) } }
}
