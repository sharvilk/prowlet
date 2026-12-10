// The menu bar's menu as data: `prowlet inbox --json`'s document in, the icon state, the count beside the icon, the
// spoken name and the menu rows out. Pure and fixed-wording; the applet only draws what this returns and runs the
// action a row names, so every word and every decision about a click is here and tested.
//
//   InboxDocument + { window on?, daily cap } ─► buildMenuModel ─► { icon, countText, spoken, rows[] }
//
//   icon      one of the 15 tile states; the count is drawn in only where `drawCount` says so (macOS writes the
//             count as text beside the icon, so it asks for the plain `needs` tile)
//   rows      a status line, "Needs you" rows (at most five, then "See all"), "Recent" (at most three), then the
//             fixed actions; an action is one of open, link, pause, resume, quit
//   link      only `https://github.com/<owner>/<repo>/pull/<n>`; any other address makes the row open the window

import type { InboxDocument } from './views.js'
import { NEEDS_YOU_SUMMARIES } from './publication-policy.js'
import type { NeedsYouReason } from './publication-types.js'
import { headline, cleanLine } from './notifyEvent.js'
import type { NotifyKind } from './notifyEvent.js'
import { isPullPageUrl } from './openLinks.js'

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

export type MenuModel = {
  version: typeof MENU_MODEL_VERSION
  icon: IconState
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
}

/** At most this many "Needs you" rows; the rest are one row that opens the window. */
export const NEEDS_ROWS_MAX = 5
/** At most this many "Recent" rows. */
export const RECENT_ROWS_MAX = 3
const ROW_MAX = 60
const REASON_MAX = 36
const COUNT_TEXT_MAX = 99

export const OPEN_LABEL = 'Open PRowlet'
export const PAUSE_LABEL = 'Pause reviewing'
export const RESUME_LABEL = 'Resume reviewing'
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
}

const SHORT_BY_SENTENCE = new Map<string, string>(
  (Object.keys(NEEDS_YOU_SUMMARIES) as NeedsYouReason[]).map((reason) => [
    NEEDS_YOU_SUMMARIES[reason],
    SHORT_REASONS[reason],
  ]),
)

const TAIL = /, so (?:it needs your own review|it needs a fresh look)\.?$/

/** A reason sentence as a short row phrase: the table's words for PRowlet's own sentences, else the sentence without its tail. */
export function shortReason(sentence: string): string {
  const known = SHORT_BY_SENTENCE.get(sentence)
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

/** Why an item waits, in a few words. */
function reasonOf(item: Item): string {
  if (item.kind === 'draft_ready') {
    const total = findingTotal(item)
    return total > 0 ? `${plural(total, 'finding', 'findings')} · draft ready` : 'Draft ready'
  }
  const sentence = item.why ?? ''
  if (sentence !== '') return shortReason(sentence)
  return item.kind === 'failed' ? 'Review failed' : headline(item.kind)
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

/** `acme/api #412`, the pull request as a row names it; null for a notice about PRowlet itself. */
function pullName(item: Item): string | null {
  if (item.repo === null || item.number === null) return null
  return `${cleanLine(item.repo, 80)} #${item.number}`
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
  const reason = reasonOf(item)
  const name = pullName(item) ?? cleanLine(item.title, 40)
  const spokenName = pullSpoken(item) ?? cleanLine(item.title, 40)
  const action = pullAction(item, windowEnabled)
  return {
    kind: 'item',
    title: cleanLine(`${name} · ${reason} · ${ageShort(item.ageMs)}`, ROW_MAX),
    spoken: `Needs you: ${spokenName}, ${reason}, waiting ${ageSpoken(item.ageMs)}`,
    ...(action === undefined ? {} : { action }),
  }
}

function recentRow(item: Item, windowEnabled: boolean): MenuRow {
  const word = RECENT_WORDS[item.kind]
  const name = pullName(item) ?? cleanLine(item.title, 40)
  const spokenName = pullSpoken(item) ?? cleanLine(item.title, 40)
  const action = pullAction(item, windowEnabled)
  return {
    kind: 'item',
    title: cleanLine(`${word} · ${name} · ${ageShort(item.ageMs)}`, ROW_MAX),
    spoken: `${word}: ${spokenName}, ${ageSpoken(item.ageMs)} ago`,
    ...(action === undefined ? {} : { action }),
  }
}

/** Why PRowlet shows a problem (or a pause), as a short phrase and the same for speech. */
type Condition = {
  kind: 'problem' | 'paused'
  line: string
  spoken: string
  /** The label of the row that opens the window while this stands. */
  open: string
}

function conditionOf(inbox: InboxDocument): Condition | null {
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
  return null
}

/** The icon for a condition and a count: a problem wins, then a pause, then what needs the owner, then a review in progress. */
export function iconFor(
  condition: 'problem' | 'paused' | null,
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

function statusLine(
  inbox: InboxDocument,
  condition: Condition | null,
  reviewing: boolean,
  windowEnabled: boolean,
  dailyCap: number | null,
): string {
  if (condition !== null) return condition.line
  const done = inbox.health.today.reviews
  const today =
    dailyCap === null
      ? `${plural(done, 'review', 'reviews')} today`
      : `${done} of ${dailyCap} reviews today`
  const lead = !windowEnabled ? 'Window is off' : reviewing ? 'Reviewing' : 'Running'
  return `${lead} · ${today}`
}

export function buildMenuModel(input: MenuInput): MenuModel {
  const { inbox, windowEnabled, dailyCap } = input
  const needs = inbox.needsYou
  const total = Math.max(inbox.counts.needsYou, needs.length)
  const reviewing = inbox.health.queue.reviewing > 0
  const condition = conditionOf(inbox)
  const icon = iconFor(condition?.kind ?? null, total, reviewing, input.drawCount)

  const status = statusLine(inbox, condition, reviewing, windowEnabled, dailyCap)
  const rows: MenuRow[] = [
    {
      kind: 'item',
      title: status,
      spoken: status,
      ...(windowEnabled ? { action: { type: 'open' } as const } : {}),
    },
    { kind: 'separator' },
  ]

  if (total === 0) {
    rows.push({ kind: 'item', title: 'Nothing needs you', spoken: 'Nothing needs you' })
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

  const recent = inbox.recent.slice(0, RECENT_ROWS_MAX)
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
    countText: countText(total),
    spoken: spokenName(condition, total, reviewing),
    rows,
  }
}

/** What the applet shows when it cannot read the model at all: a problem icon, one sentence, and the way out. */
export function unreachableModel(): MenuModel {
  const line = "Can't reach PRowlet"
  return {
    version: MENU_MODEL_VERSION,
    icon: 'problem',
    countText: '',
    spoken: `PRowlet, problem: ${line.toLowerCase()}`,
    rows: [
      { kind: 'item', title: line, spoken: line },
      { kind: 'separator' },
      { kind: 'item', title: QUIT_LABEL, spoken: QUIT_LABEL, action: { type: 'quit' } },
    ],
  }
}
