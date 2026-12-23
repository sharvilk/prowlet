// The menu bar's menu as data: `prowlet inbox --json`'s document in, the icon state, the count beside the icon, the
// spoken name and the menu rows out. Pure and fixed-wording; the applet only draws what this returns and runs the
// action a row names, so every word and every decision about a click is here and tested.
//
//   InboxDocument + { window on?, daily cap } ─► buildMenuModel ─► { icon, countText, spoken, rows[] }
//
//   icon      one of the 15 tile states; the count is drawn in only where `drawCount` says so (macOS writes the
//             count as text beside the icon, so it asks for the plain `needs` tile)
//   rows      a status line, "Needs you" rows (at most five, then "See all"), "Recent" (at most three), then the
//             fixed actions; an action is one of open, link, pause, resume, quit; a row is at most 50 characters
//   attention what the applet announces to VoiceOver when it changes: none, needs (something waits) or problem
//   link      only `https://github.com/<owner>/<repo>/pull/<n>`; any other address makes the row open the window

import type { InboxDocument } from './views.js'
import { NEEDS_YOU_SUMMARIES, isUnlistedExtensionSentence } from './publication-policy.js'
import type { NeedsYouReason } from './publication-types.js'
import { headline, cleanLine, isRequestSummary } from './notifyEvent.js'
import type { NotifyKind } from './notifyEvent.js'
import { isPullPageUrl } from './openLinks.js'
import type { FailureKind } from './watch-types.js'

export const MENU_MODEL_VERSION = 1

/** The 15 tiles, one per state; the names are the bundled files' names. */
export const ICON_STATES = [
  'idle',
  'needs',
  'needs-1',
  'needs-2',
  'needs-3',
  'needs-4',
  'needs-5',
  'needs-6',
  'needs-7',
  'needs-8',
  'needs-9',
  'needs-9plus',
  'reviewing',
  'paused',
  'problem',
] as const

export type IconState = (typeof ICON_STATES)[number]

export type MenuAction =
  | { type: 'open' }
  | { type: 'link'; url: string }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'quit' }

export type MenuRow =
  | { kind: 'separator' }
  | { kind: 'heading'; title: string; spoken: string }
  | {
      kind: 'item'
      title: string
      spoken: string
      /** The action a click runs; absent for a row that only informs. */
      action?: MenuAction
      /** One key that picks the row while the menu is open. */
      key?: string
    }

/** What a change of should be spoken aloud: something waits for the owner, or PRowlet has a problem. */
export type Attention = 'none' | 'needs' | 'problem'

export type MenuModel = {
  version: typeof MENU_MODEL_VERSION
  icon: IconState
  /** Whether anything needs the owner or is wrong, whatever the icon shows (a pause hides the count's tile, not the need). */
  attention: Attention
  /** The count shown beside the icon; empty when nothing needs the owner. */
  countText: string
  /** The icon's spoken name, which also says the count. */
  spoken: string
  rows: MenuRow[]
}

export type MenuInput = {
  inbox: InboxDocument
  /** `[window] enabled`: false means no row opens the window. */
  windowEnabled: boolean
  /** `max_reviews_per_day`, or null for no cap. */
  dailyCap: number | null
  /** True where the count is drawn into the tile (not macOS, which writes it as text). */
  drawCount: boolean
  /** The pull requests being reviewed right now; the inbox document does not name them. */
  reviewing?: readonly { repo: string; number: number }[]
  /** Why the last watch pass failed, when it did (the inbox document does not carry it). */
  githubFailure?: FailureKind | null
}

/** At most this many "Needs you" rows; the rest are one row that opens the window. */
export const NEEDS_ROWS_MAX = 5
/** At most this many "Recent" rows. */
export const RECENT_ROWS_MAX = 3
/** The length a row aims for, and the longest it may be: a reason is shortened only to reach the first, never past the second. */
export const ROW_TARGET = 44
export const ROW_HARD_MAX = 50
/** A reason shorter than this is never cut to reach ROW_TARGET; it may run on to ROW_HARD_MAX instead. */
const REASON_FLOOR = 25
const DRAFT_MARKER = ' · draft ready'
const REASON_MAX = 36
const COUNT_TEXT_MAX = 99

export const OPEN_LABEL = 'Open PRowlet'
export const PAUSE_LABEL = 'Pause reviewing'
export const RESUME_LABEL = 'Resume reviewing'
/** Asks Claude now during a usage-limit wait; it runs the same command as resuming. */
export const CHECK_NOW_LABEL = 'Check now'
export const QUIT_LABEL = 'Quit (reviews keep running)'

/** The needs-you reasons in the words of a menu row: the reason alone, with no "so it needs your own review". */
export const SHORT_REASONS: Record<NeedsYouReason, string> = {
  malformed_facts: "Couldn't read the PR details",
  no_lenses: "Review didn't run",
  files_unknown: 'Changed files unknown',
  malformed_verdict: 'Review result unreadable',
  unknown_gate: 'Review result unreadable',
  unknown_author: 'Author unknown',
  unknown_viewer: "Couldn't confirm your account",
  untrusted_author: "Author isn't on the repo",
  fork: 'From a fork',
  teams_not_listable: "Can't tell if it asks your team",
  repository_mismatch: 'Approval not enabled for this repo',
  head_moved: 'Changed after the review',
  pretrust_hit: 'Hidden text aimed at the reviewer',
  too_big: 'Too big to review in full',
  gate_reasons: "Review didn't cover everything",
  inconsistent_verdict: 'Passed, but with blocking findings',
  gate_stop: 'Serious concern found',
  steered_tool_call: 'Review may have been steered',
  sensitive_files: 'Touches sensitive files',
  files_not_ordinary: 'Touches unusual files',
  note_set_aside: 'A note set a finding aside',
}

/** The reasons that can come with a private draft, in the shorter words a row with " · draft ready" needs. */
const DRAFT_REASONS: Partial<Record<NeedsYouReason, string>> = {
  gate_reasons: 'Partial review',
  gate_stop: 'Serious concern',
  sensitive_files: 'Sensitive files',
}

const DRAFT_BY_SENTENCE = new Map<string, string>(
  (Object.keys(DRAFT_REASONS) as NeedsYouReason[]).map((reason) => [
    NEEDS_YOU_SUMMARIES[reason],
    DRAFT_REASONS[reason] as string,
  ]),
)

const SHORT_BY_SENTENCE = new Map<string, string>(
  (Object.keys(NEEDS_YOU_SUMMARIES) as NeedsYouReason[]).map((reason) => [
    NEEDS_YOU_SUMMARIES[reason],
    SHORT_REASONS[reason],
  ]),
)

const TAIL = /, so (?:it needs your own review|it needs a fresh look)\.?$/

/** A reason sentence as a short row phrase: the table's words for PRowlet's own sentences, else the sentence without its tail. */
export function shortReason(sentence: string): string {
  const known = isUnlistedExtensionSentence(sentence)
    ? SHORT_REASONS.files_not_ordinary
    : SHORT_BY_SENTENCE.get(sentence)
  if (known !== undefined) return known
  const bare = sentence.replace(TAIL, '').replace(/\.$/, '')
  const first = bare.charAt(0).toUpperCase() + bare.slice(1)
  return cleanLine(first, REASON_MAX)
}

/** The length of a wait as a menu row writes it: `now`, `12 min`, `2 h`, `yesterday`, `3 d`, `2 wk`. */
export function ageShort(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h`
  const days = Math.floor(hours / 24)
  if (days < 2) return 'yesterday'
  if (days < 14) return `${days} d`
  return `${Math.floor(days / 7)} wk`
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The same length in full words, for a screen reader: `2 hours`, `12 minutes`. */
export function ageSpoken(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 60) return plural(minutes, 'minute', 'minutes')
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return plural(hours, 'hour', 'hours')
  const days = Math.floor(hours / 24)
  return plural(days, 'day', 'days')
}

type Item = InboxDocument['needsYou'][number]

const findingTotal = (item: Item): number =>
  Object.values(item.counts ?? {}).reduce<number>(
    (sum, n) => sum + (typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0),
    0,
  )

/** Why an item waits, in a few words, and the marker that says a private draft is ready (empty when none is). */
function reasonOf(item: Item): { reason: string; marker: string } {
  const sentence = item.why ?? ''
  if (item.kind === 'draft_ready') {
    if (sentence !== '') {
      return {
        reason: DRAFT_BY_SENTENCE.get(sentence) ?? shortReason(sentence),
        marker: DRAFT_MARKER,
      }
    }
    const total = findingTotal(item)
    return total > 0
      ? { reason: plural(total, 'finding', 'findings'), marker: DRAFT_MARKER }
      : { reason: 'Draft ready', marker: '' }
  }
  if (sentence !== '') return { reason: shortReason(sentence), marker: '' }
  return {
    reason: item.kind === 'failed' ? 'Review failed' : headline(item.kind, item.why),
    marker: '',
  }
}

/**
 * A row as one line: the pull request, the reason, the draft marker if any, the wait. The row aims for ROW_TARGET and
 * may not pass ROW_HARD_MAX. Only the reason gives way: it is cut to reach ROW_TARGET when that leaves it at least
 * REASON_FLOOR characters (or all of it, if it is shorter), else it may run on to ROW_HARD_MAX, and when even that
 * leaves it no room it is left out, so the name, the draft marker and the wait always show.
 */
function needsLine(name: string, reason: string, marker: string, age: string): string {
  const fixed = name.length + ' · '.length + marker.length + ' · '.length + age.length
  const length = Array.from(reason).length
  let room = ROW_TARGET - fixed
  if (room < Math.min(REASON_FLOOR, length)) room = ROW_HARD_MAX - fixed
  const shown = length <= room ? reason : room >= 4 ? cleanLine(reason, room) : ''
  const middle = shown === '' ? '' : ` · ${shown}`
  return cleanLine(`${name}${middle}${marker} · ${age}`, ROW_HARD_MAX)
}

const RECENT_WORDS: Record<NotifyKind, string> = {
  approved: 'Approved',
  posted: 'Commented',
  no_findings: 'No findings',
  draft_ready: 'Draft ready',
  failed: 'Failed',
  needs_you: 'Needs you',
  reminder: 'Reminder',
}

/**
 * `owner/repo #412` within `max` characters. A long repository gives way and the number never does: the owner stays
 * when there is room for it and a few characters of the repository's end after it, else the repository's end alone.
 */
export function fitPull(repo: string, number: number, max: number): string {
  const suffix = ` #${number}`
  const room = max - Array.from(suffix).length
  const full = cleanLine(repo, 400)
  const chars = Array.from(full)
  if (chars.length <= room) return `${full}${suffix}`
  const slash = full.indexOf('/')
  if (slash > 0) {
    const owner = full.slice(0, slash + 1)
    const rest = Array.from(full.slice(slash + 1))
    const left = room - Array.from(owner).length
    if (left >= 4) return `${owner}…${rest.slice(-(left - 1)).join('')}${suffix}`
  }
  return `${room >= 2 ? '…' : ''}${chars.slice(-Math.max(room - 1, 0)).join('')}${suffix}`
}

/** `acme/api #412`, the pull request as a row names it within `max` characters; null for a notice about PRowlet itself. */
function pullName(item: Item, max: number): string | null {
  if (item.repo === null || item.number === null) return null
  return fitPull(item.repo, item.number, max)
}

function pullSpoken(item: Item): string | null {
  if (item.repo === null || item.number === null) return null
  return `${cleanLine(item.repo, 80)}, pull request ${item.number}`
}

/** What a click on a pull request's row does: open that pull request, only when its address is exactly a GitHub pull request page. */
function pullAction(item: Item, windowEnabled: boolean): MenuAction | undefined {
  if (item.url !== null && isPullPageUrl(item.url)) return { type: 'link', url: item.url }
  return windowEnabled ? { type: 'open' } : undefined
}

function needsRow(item: Item, windowEnabled: boolean): MenuRow {
  const { reason, marker } = reasonOf(item)
  const age = ageShort(item.ageMs)
  // Without its reason a row is the name, the draft marker and the wait: the name never takes more than what is left.
  const nameMax = ROW_HARD_MAX - marker.length - ' · '.length - age.length
  const name = pullName(item, nameMax) ?? cleanLine(item.title, nameMax)
  const spokenName = pullSpoken(item) ?? cleanLine(item.title, 40)
  const action = pullAction(item, windowEnabled)
  return {
    kind: 'item',
    title: needsLine(name, reason, marker, age),
    spoken: `Needs you: ${spokenName}, ${reason}${marker === '' ? '' : ', draft ready'}, waiting ${ageSpoken(item.ageMs)}`,
    ...(action === undefined ? {} : { action }),
  }
}

function recentRow(item: Item, windowEnabled: boolean): MenuRow {
  const word =
    item.kind === 'posted' && isRequestSummary(item.why)
      ? 'Requested changes'
      : RECENT_WORDS[item.kind]
  const nameMax = ROW_HARD_MAX - word.length - 2 * ' · '.length - ageShort(item.ageMs).length
  const name = pullName(item, nameMax) ?? cleanLine(item.title, nameMax)
  const spokenName = pullSpoken(item) ?? cleanLine(item.title, 40)
  const action = pullAction(item, windowEnabled)
  return {
    kind: 'item',
    title: cleanLine(`${word} · ${name} · ${ageShort(item.ageMs)}`, ROW_HARD_MAX),
    spoken: `${word}: ${spokenName}, ${ageSpoken(item.ageMs)} ago`,
    ...(action === undefined ? {} : { action }),
  }
}

/**
 * Why PRowlet shows a problem, a pause or a passing notice, as a short phrase and the same for speech. A notice is
 * only a status line (GitHub slow to answer, which clears by itself): the icon and the spoken name stay as they were.
 */
type Condition = {
  kind: 'problem' | 'paused' | 'notice'
  line: string
  spoken: string
  /** The label of the row that opens the window while this stands. */
  open: string
}

const SIGN_IN_OPEN = 'Open PRowlet to sign in'

/** What the last watch pass's failure says about GitHub; null for a failure that is not about the account or the connection. */
function githubCondition(failure: FailureKind | null | undefined): Condition | null {
  switch (failure) {
    case 'token_unavailable':
    case 'account_unavailable':
    case 'auth':
      return {
        kind: 'problem',
        line: 'GitHub sign-in expired',
        spoken: 'problem: GitHub sign-in expired',
        open: SIGN_IN_OPEN,
      }
    case 'account_mismatch':
      return {
        kind: 'problem',
        line: 'GitHub is another account',
        spoken: 'problem: GitHub is answering as another account',
        open: 'Open PRowlet to see why',
      }
    case 'network':
    case 'server':
      return {
        kind: 'notice',
        line: 'GitHub unreachable · retrying',
        spoken: 'GitHub unreachable, retrying',
        open: OPEN_LABEL,
      }
    case 'rate_limited':
      return {
        kind: 'notice',
        line: 'GitHub is rate-limiting · retrying',
        spoken: 'GitHub is rate-limiting, retrying',
        open: OPEN_LABEL,
      }
    default:
      return null
  }
}

function conditionOf(
  inbox: InboxDocument,
  failure: FailureKind | null | undefined,
): Condition | null {
  const { health } = inbox
  if (!health.service.running) {
    return {
      kind: 'problem',
      line: "PRowlet isn't running",
      spoken: 'problem: service is not running',
      open: 'Open PRowlet to fix it',
    }
  }
  if (health.adminSwitchedOff) {
    return {
      kind: 'problem',
      line: 'Paused · Claude is off for this account',
      spoken: 'problem: Claude is switched off for this account',
      open: OPEN_LABEL,
    }
  }
  if (health.breaker !== null) {
    return {
      kind: 'problem',
      line: 'Paused · reviews keep failing',
      spoken: 'problem: reviews keep failing',
      open: 'Open PRowlet to see why',
    }
  }
  const github = githubCondition(failure)
  if (github !== null && github.kind === 'problem') return github
  if (health.paused !== null) {
    return health.paused.by === 'you'
      ? { kind: 'paused', line: 'Paused by you', spoken: 'paused by you', open: OPEN_LABEL }
      : {
          kind: 'paused',
          line: 'Paused · usage limit keeps coming back',
          spoken: 'paused, usage limit reached',
          open: OPEN_LABEL,
        }
  }
  if (health.usageLimit !== null) {
    return {
      kind: 'paused',
      line: 'Paused · Claude usage limit',
      spoken: 'paused, usage limit reached',
      open: OPEN_LABEL,
    }
  }
  if (github !== null) return github
  if (health.reserve !== null) {
    return {
      kind: 'notice',
      line: 'GitHub is rate-limiting · retrying',
      spoken: 'GitHub is rate-limiting, retrying',
      open: OPEN_LABEL,
    }
  }
  return null
}

/** The icon for a condition and a count: a problem wins, then a pause, then what needs the owner, then a review in progress (a notice changes none of it). */
export function iconFor(
  condition: 'problem' | 'paused' | 'notice' | null,
  needs: number,
  reviewing: boolean,
  drawCount: boolean,
): IconState {
  if (condition === 'problem') return 'problem'
  if (condition === 'paused') return 'paused'
  if (needs > 0) {
    if (!drawCount) return 'needs'
    return needs > 9 ? 'needs-9plus' : (`needs-${needs}` as IconState)
  }
  return reviewing ? 'reviewing' : 'idle'
}

export function countText(needs: number): string {
  if (needs <= 0) return ''
  return needs > COUNT_TEXT_MAX ? `${COUNT_TEXT_MAX}+` : String(needs)
}

/** The icon's name for a screen reader: the product first, then the most important fact, then the mode. */
export function spokenName(condition: Condition | null, needs: number, reviewing: boolean): string {
  const needsWords = needs === 1 ? '1 pull request needs you' : `${needs} pull requests need you`
  const short = `${needs} need you`
  if (condition !== null) {
    return `PRowlet, ${condition.spoken}${needs > 0 ? `, ${short}` : ''}`
  }
  if (needs > 0)
    return reviewing ? `PRowlet, ${short}, reviewing a pull request` : `PRowlet, ${needsWords}`
  return reviewing ? 'PRowlet, reviewing a pull request' : 'PRowlet, all clear'
}

/** What the applet announces: a problem first, then something waiting; a pause or a quiet notice announces nothing. */
function attentionOf(condition: Condition | null, needs: number): Attention {
  if (condition?.kind === 'problem') return 'problem'
  return needs > 0 ? 'needs' : 'none'
}

type StatusFacts = {
  inbox: InboxDocument
  condition: Condition | null
  windowEnabled: boolean
  dailyCap: number | null
  reviewing: readonly { repo: string; number: number }[]
  reviewingNow: boolean
  firstRun: boolean
}

/** The line at the top of the menu: never more than ROW_HARD_MAX characters, however long a repository's name is. */
function statusLine(facts: StatusFacts): string {
  return cleanLine(statusText(facts), ROW_HARD_MAX)
}

function statusText(facts: StatusFacts): string {
  const { inbox, condition, windowEnabled, dailyCap } = facts
  if (condition !== null) return condition.line
  const done = inbox.health.today.reviews
  if (!windowEnabled) {
    const today =
      dailyCap === null
        ? `${plural(done, 'review', 'reviews')} today`
        : `${done} of ${dailyCap} reviews today`
    return `Window is off · ${today}`
  }
  if (dailyCap !== null && done >= dailyCap) return `Daily limit reached (${done} of ${dailyCap})`
  if (facts.reviewingNow) {
    const [first] = facts.reviewing
    if (facts.reviewing.length === 1 && first !== undefined) {
      return `Reviewing ${fitPull(first.repo, first.number, ROW_HARD_MAX - 'Reviewing '.length)}`
    }
    return facts.reviewing.length > 1
      ? `Reviewing ${facts.reviewing.length} pull requests`
      : 'Reviewing'
  }
  if (facts.firstRun) return 'Running · no reviews yet'
  return dailyCap === null
    ? `Running · ${plural(done, 'review', 'reviews')} today`
    : `Running · ${done} of ${dailyCap} reviews today`
}

export const FIRST_RUN_ROW = 'Reviews start with new pull requests'

export function buildMenuModel(input: MenuInput): MenuModel {
  const { inbox, windowEnabled, dailyCap } = input
  const needs = inbox.needsYou
  const total = Math.max(inbox.counts.needsYou, needs.length)
  const reviewing = inbox.health.queue.reviewing > 0
  const condition = conditionOf(inbox, input.githubFailure)
  // A passing notice changes the status line only; the icon and the spoken name stay as they were.
  const standing = condition?.kind === 'notice' ? null : condition
  const icon = iconFor(condition?.kind ?? null, total, reviewing, input.drawCount)
  const recent = inbox.recent.slice(0, RECENT_ROWS_MAX)
  const firstRun =
    inbox.health.today.reviews === 0 &&
    inbox.health.today.attempts === 0 &&
    total === 0 &&
    recent.length === 0

  const status = statusLine({
    inbox,
    condition,
    windowEnabled,
    dailyCap,
    reviewing: input.reviewing ?? [],
    reviewingNow: reviewing,
    firstRun,
  })
  const rows: MenuRow[] = [
    {
      kind: 'item',
      title: status,
      spoken: status,
      ...(windowEnabled ? { action: { type: 'open' } as const } : {}),
    },
  ]
  // A pause has its own row, and no check runs during one.
  if (inbox.health.usageLimit !== null && inbox.health.paused === null) {
    rows.push({
      kind: 'item',
      title: CHECK_NOW_LABEL,
      spoken: CHECK_NOW_LABEL,
      action: { type: 'resume' },
    })
  }
  rows.push({ kind: 'separator' })

  if (total === 0) {
    rows.push({ kind: 'item', title: 'Nothing needs you', spoken: 'Nothing needs you' })
    if (firstRun) rows.push({ kind: 'item', title: FIRST_RUN_ROW, spoken: FIRST_RUN_ROW })
  } else {
    rows.push({ kind: 'heading', title: `Needs you (${total})`, spoken: `Needs you, ${total}` })
    for (const item of needs.slice(0, NEEDS_ROWS_MAX)) rows.push(needsRow(item, windowEnabled))
    if (total > NEEDS_ROWS_MAX && windowEnabled) {
      rows.push({
        kind: 'item',
        title: `See all ${total} in PRowlet`,
        spoken: `See all ${total} in PRowlet`,
        action: { type: 'open' },
      })
    }
  }

  if (recent.length > 0) {
    rows.push({ kind: 'heading', title: 'Recent', spoken: 'Recent' })
    for (const item of recent) rows.push(recentRow(item, windowEnabled))
  }

  rows.push({ kind: 'separator' })
  const paused = inbox.health.paused !== null
  if (windowEnabled) {
    const label = condition?.open ?? OPEN_LABEL
    rows.push({ kind: 'item', title: label, spoken: label, action: { type: 'open' }, key: 'o' })
  }
  rows.push(
    paused
      ? {
          kind: 'item',
          title: RESUME_LABEL,
          spoken: RESUME_LABEL,
          action: { type: 'resume' },
        }
      : { kind: 'item', title: PAUSE_LABEL, spoken: PAUSE_LABEL, action: { type: 'pause' } },
  )
  rows.push({ kind: 'item', title: QUIT_LABEL, spoken: QUIT_LABEL, action: { type: 'quit' } })

  return {
    version: MENU_MODEL_VERSION,
    icon,
    attention: attentionOf(standing, total),
    countText: countText(total),
    spoken: spokenName(standing, total, reviewing),
    rows,
  }
}

/** What the applet shows when it cannot read the model at all: a problem icon, one sentence, and the way out. */
export function unreachableModel(): MenuModel {
  const line = "Can't reach PRowlet"
  return {
    version: MENU_MODEL_VERSION,
    icon: 'problem',
    attention: 'problem',
    countText: '',
    spoken: `PRowlet, problem: ${line.toLowerCase()}`,
    rows: [
      { kind: 'item', title: line, spoken: line },
      { kind: 'separator' },
      { kind: 'item', title: QUIT_LABEL, spoken: QUIT_LABEL, action: { type: 'quit' } },
    ],
  }
}
