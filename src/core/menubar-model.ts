// The menu bar's menu as data: `prowlet inbox --json`'s document in, the icon state, the
// spoken name and the menu rows out. Pure and fixed-wording; the applet only draws what this returns and runs the
// action a row names, so every word and every decision about a click is here and tested.
//
//   InboxDocument + { window on?, daily cap } ─► buildMenuModel ─► { icon, countText, spoken, rows[], refreshAt }
//
//   icon      one of ten states; no number is drawn in it or written beside it: how many need the owner is in the
//             spoken name and the menu. The first that
//             is true: problem, paused by the owner, waiting for Claude, needs (with or without a review), approved a
//             moment ago, reviewing, retrying, quiet hours, idle. An applet of an older version is answered with the
//             states it knows (`states: 1`)
//   refreshAt the next moment at which the answer changes with nothing written anywhere, for the applet to ask again
//   rows      a status line (then Resume while paused, or what to run when no row can help), "Needs you" rows (at most
//             five, then "See all"), "Recent" (at most three), then the fixed actions; an action is one of open, link,
//             pause, resume, quit; a row is at most 50 characters and a reason in it is never cut
//   attention what the applet announces to VoiceOver when it changes: none, needs (something waits) or problem
//   link      only `https://github.com/<owner>/<repo>/pull/<n>`; any other address makes the row open the window

import { absoluteLocal } from './askNotes.js'
import type { InboxDocument } from './views.js'
import { NEEDS_YOU_SUMMARIES, isUnlistedExtensionSentence } from './publication-policy.js'
import type { NeedsYouReason } from './publication-types.js'
import { cleanLine, isRequestSummary } from './notifyEvent.js'
import type { NotifyKind } from './notifyEvent.js'
import { isPullPageUrl } from './openLinks.js'
import { checkWords, shortWhen } from './usageLimit.js'
import type { FailureKind } from './watch-types.js'

/** The model the applet of this build asks for (`menubar model --json --states 2`). */
export const MENU_MODEL_VERSION = 2
/** The model `menubar model --json` answers: an applet installed by an older version asks without `--states`. */
export const LEGACY_MODEL_VERSION = 1
export type StatesVersion = typeof MENU_MODEL_VERSION | typeof LEGACY_MODEL_VERSION

/** The ten states of the owl; each name is also the name of its two pictures. */
export const ICON_STATES = [
  'idle',
  'needs',
  'reviewing',
  'needs-reviewing',
  'waiting',
  'retrying',
  'quiet',
  'approved',
  'paused',
  'problem',
] as const

export type IconState = (typeof ICON_STATES)[number]

/** How long after PRowlet posted an approval the owl shows it. */
export const APPROVED_SHOWN_MS = 60_000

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

/** What a change should be spoken aloud for: something waits for the owner, or PRowlet has a problem. */
export type Attention = 'none' | 'needs' | 'problem'

export type MenuModel = {
  version: StatesVersion
  icon: IconState
  /** Whether anything needs the owner or is wrong, whatever the icon shows (a pause changes the owl, not the need). */
  attention: Attention
  /** Always empty: the owl stands alone. The key stays because an applet installed by an older version reads it. */
  countText: string
  /** The icon's spoken name, which also says the count. */
  spoken: string
  rows: MenuRow[]
  /** Whole seconds since 1970 at which the answer changes by itself, or null; version 2 only. */
  refreshAt?: number | null
}

export type MenuInput = {
  inbox: InboxDocument
  /** `[window] enabled`: false means no row opens the window. */
  windowEnabled: boolean
  /** `max_reviews_per_day`, or null for no cap. */
  dailyCap: number | null
  /** Which states the asker knows; 2 when not said. */
  states?: StatesVersion
  /** When each recent approval that still stands was given, by the item's id, in ms; the inbox document does not say. */
  approvals?: ReadonlyMap<number, number>
  /** When quiet hours next begin (ms); null or absent when none are set. */
  quietStartsAt?: number | null
  /** The pull requests being reviewed right now; the inbox document does not name them. */
  reviewing?: readonly { repo: string; number: number }[]
  /** Why the last watch pass failed, when it did (the inbox document does not carry it). */
  githubFailure?: FailureKind | null
  /** True when config.toml allows no repository, so no review can ever start. */
  noRepos?: boolean
}

/** At most this many "Needs you" rows; the rest are one row that opens the window. */
export const NEEDS_ROWS_MAX = 5
/** At most this many "Recent" rows. */
export const RECENT_ROWS_MAX = 3
/** The longest a row may be. */
export const ROW_HARD_MAX = 50
/** The longest a reason's short phrase may be, so that it fits a row beside a pull request and a wait. */
export const REASON_MAX = 25
/** What says a private draft is ready, longest first: a row takes the longest that leaves the repository's name readable. */
const DRAFT_MARKERS = [' · draft ready', ' · draft', ''] as const
/** How much of a repository's name (with its number) a row keeps before the draft marker gives way. */
const NAME_FLOOR = 14

export const OPEN_LABEL = 'Open PRowlet'
export const PAUSE_LABEL = 'Pause reviewing'
export const RESUME_LABEL = 'Resume reviewing'
/** Asks Claude now during a usage-limit wait; it runs the same command as resuming. */
export const CHECK_NOW_LABEL = 'Check now'
export const QUIT_LABEL = 'Quit (reviews keep running)'

/** The needs-you reasons in the words of a menu row: the reason alone, understandable on its own. */
export const SHORT_REASONS: Record<NeedsYouReason, string> = {
  malformed_facts: "Couldn't read PR details",
  no_lenses: "Review didn't run",
  files_unknown: 'Changed files unknown',
  malformed_verdict: 'Review result unreadable',
  unknown_gate: 'Review result unreadable',
  unknown_author: 'Author unknown',
  unknown_viewer: 'Your account is unknown',
  untrusted_author: "Author isn't on the repo",
  fork: 'From a fork',
  teams_not_listable: 'Team request unconfirmed',
  repository_mismatch: "Repo doesn't match opt-in",
  head_moved: 'Changed after the review',
  pretrust_hit: 'Hidden text aimed at AI',
  too_big: 'Too big to review in full',
  gate_reasons: "Review wasn't complete",
  inconsistent_verdict: 'Passed but has blockers',
  gate_stop: 'Serious concern found',
  steered_tool_call: 'Review may be steered',
  sensitive_files: 'Touches sensitive files',
  files_not_ordinary: 'Touches unusual files',
  note_set_aside: 'Note set a finding aside',
}

const CHECK_APPROVAL = 'Check if it was approved'
const CHECK_REQUEST = 'Check requested changes'

/**
 * PRowlet's other sentences for an item that waits, by how each begins (a sentence may have more after it): the
 * publisher's, the head-move and request passes', and the reviews that could not run.
 */
const SHORT_BY_OPENING: readonly (readonly [string, string])[] = [
  ['Merged while PRowlet was reading it', 'Merged meanwhile'],
  ['Fix before merging', 'Fix before merging'],
  ['Fix first', 'Fix before merging'],
  ['To answer before merging', 'Answer before merging'],
  ['To answer first', 'Answer before merging'],
  ['PRowlet could not review it', 'Could not review it'],
  ['PRowlet did not post its review of your own', 'Your review not posted'],
  ['PRowlet posted nothing on your own', 'Nothing posted on yours'],
  ['PRowlet posted its review of your own', 'Posted on yours'],
  ['The review tried a tool call', 'A refused tool call'],
  ['PRowlet could not check this pull request in full', 'Not checked in full'],
  ['The safety scan found a match', 'Safety scan matched'],
  ['The change adds invisible characters', 'Invisible characters'],
  ['Redacted in the review', 'Redacted in the review'],
  ['There was nothing PRowlet could read', 'No readable files'],
  ['PRowlet could not decide what to post', 'What to post is unclear'],
  ['The review could not be written', "Couldn't post the review"],
  ['PRowlet could not post this review', "Couldn't post the review"],
  ['PRowlet could not leave this review', "Couldn't save the draft"],
  ['The review is too long to post', 'Review too long to post'],
  ['GitHub refused PRowlet access', 'GitHub refused access'],
  ['An earlier PRowlet draft', 'Earlier draft is pending'],
  ["PRowlet could not check the pull request's pending", "Couldn't check drafts"],
  ["PRowlet could not read the pull request's full commit", "Couldn't read all commits"],
  ["PRowlet's safety scan could not read all", 'Text not scanned in full'],
  ['The safety scan matched text in this pull request', 'Scan match: not approved'],
  ['PRowlet could not find the pending review', 'Pending review not found'],
  ['The approval may have been posted', CHECK_APPROVAL],
  ['PRowlet recorded an approval', CHECK_APPROVAL],
  ['PRowlet stopped while approving', CHECK_APPROVAL],
  ['PRowlet may have approved', CHECK_APPROVAL],
  ['PRowlet may already have approved', CHECK_APPROVAL],
  ['PRowlet approved this pull request but could not record', 'Approved but not recorded'],
  ['The approval could not be posted', "Approval didn't post"],
  ['PRowlet could not post its approval', "Approval didn't post"],
  ['PRowlet could not take back its approval', 'Approval not taken back'],
  ['PRowlet cannot confirm its earlier approval', 'Check the old approval'],
  ['PRowlet may have requested changes', CHECK_REQUEST],
  ['PRowlet recorded a request for changes', CHECK_REQUEST],
  ['PRowlet stopped while requesting changes', CHECK_REQUEST],
  ['PRowlet cannot confirm its earlier request', CHECK_REQUEST],
  ['PRowlet could not read all the reviews', CHECK_REQUEST],
  ['PRowlet could not find the request for changes', CHECK_REQUEST],
  ['PRowlet could not take back its request', 'Change request stuck'],
  ['PRowlet stopped watching its request', 'Request left on closed PR'],
  ["PRowlet's request for changes did land", 'Change request landed'],
  ['The request for changes could not be posted', 'Change request not posted'],
  ['The Comment may have been posted', 'Check if comment posted'],
  ['A pending review that PRowlet did not make', 'Another draft is pending'],
  ['PRowlet could not post the draft', "Couldn't post the draft"],
  ['A private draft of this review is pending', 'Send the draft yourself'],
  ['PRowlet was paused before', 'Paused before posting'],
  ['The repository no longer posts reviews', 'Repo stopped posting'],
  ['The pull request or its author is now on a skip list', 'Now on your skip list'],
  ['You are no longer a requested reviewer', 'Review no longer asked'],
  ['The check right before posting', 'Pre-post check failed'],
  ['You reviewed the pull request yourself', 'You reviewed it yourself'],
  ['You or your team were taken off the reviewers', 'Taken off: comment only'],
  ['PRowlet could not read whether you were taken off', 'Timeline unread'],
  ['A record PRowlet kept', 'Saved record unreadable'],
  ['PRowlet could not tell what changed', 'Changes unclear'],
  ['This pull request is no longer in the repository', 'PR moved repositories'],
  ['the pull request is too big for one review', SHORT_REASONS.too_big],
  ['the pull request was too large to send', SHORT_REASONS.too_big],
  ["the repository's REVIEW.md", 'REVIEW.md has hidden text'],
  ['the checkout could not be made safe', 'Unsafe to check out'],
  ["the pull request's files cannot be checked out", "Can't check out the files"],
  ['not enough free disk space', 'Not enough free disk'],
  ['the files of this pull request are too large', 'Files too large to read'],
  ['a review pass opened a path outside', 'Review left its checkout'],
  // notices about PRowlet itself, which have no pull request
  ['Reviews failed in a row', 'Reviews keep failing'],
  ['The Claude usage limit keeps coming back', 'Usage limit keeps hitting'],
  ['Claude reviews are switched off', 'Claude is switched off'],
  ['GitHub answered as another account', 'GitHub is another account'],
]

/** The title of the notice whose sentence varies with what is wrong with the account. */
const ACCOUNT_NOTICE_TITLE = 'PRowlet cannot use its GitHub account'

/** Shorter words for the reasons that can come with a private draft, so " · draft ready" fits beside them. */
const DRAFT_REASONS: Partial<Record<NeedsYouReason, string>> = {
  gate_reasons: 'Partial review',
  gate_stop: 'Serious concern',
  sensitive_files: 'Sensitive files',
}

/** The policy's sentences by how each begins: all but the last character, which more text may replace. */
const POLICY_OPENINGS = (Object.keys(NEEDS_YOU_SUMMARIES) as NeedsYouReason[]).map((reason) => ({
  reason,
  opening: NEEDS_YOU_SUMMARIES[reason].slice(0, -1),
}))

const policyReason = (sentence: string): NeedsYouReason | undefined =>
  isUnlistedExtensionSentence(sentence)
    ? 'files_not_ordinary'
    : POLICY_OPENINGS.find(({ opening }) => sentence.startsWith(opening))?.reason

/** The short phrase of a sentence PRowlet wrote; undefined for one with none. */
export function knownReason(sentence: string): string | undefined {
  const reason = policyReason(sentence)
  if (reason !== undefined) return SHORT_REASONS[reason]
  return SHORT_BY_OPENING.find(([opening]) => sentence.startsWith(opening))?.[1]
}

const TAIL = /, so (?:it needs your own review|it needs a fresh look)\.?$/
/** Said for a sentence that has no short phrase and is too long to show whole. */
const UNKNOWN_REASON = 'Needs your own review'

/** A reason sentence as a short row phrase, never cut: its known words, else the sentence without its tail if that is short. */
export function shortReason(sentence: string): string {
  const known = knownReason(sentence)
  if (known !== undefined) return known
  const bare = cleanLine(sentence.replace(TAIL, '').replace(/\.$/, ''), 400)
  if (bare === '' || Array.from(bare).length > REASON_MAX) return UNKNOWN_REASON
  return bare.charAt(0).toUpperCase() + bare.slice(1)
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

/** Why an item waits, in a few words, and whether a private draft is ready. */
function reasonOf(item: Item): { reason: string; draft: boolean } {
  const sentence = item.why ?? ''
  if (item.kind === 'draft_ready') {
    const policy = policyReason(sentence)
    const known =
      (policy === undefined ? undefined : DRAFT_REASONS[policy]) ?? knownReason(sentence)
    if (known !== undefined) return { reason: known, draft: true }
    // a draft's other sentences are about the review (what changed since the last one), not why it waits
    const total = findingTotal(item)
    return total > 0
      ? { reason: plural(total, 'finding', 'findings'), draft: true }
      : { reason: 'Draft ready', draft: false }
  }
  if (sentence !== '') return { reason: shortReason(sentence), draft: false }
  return {
    reason: item.kind === 'failed' ? 'Review failed' : UNKNOWN_REASON,
    draft: false,
  }
}

const length = (text: string): number => Array.from(text).length

/**
 * A row as one line: the pull request, the reason, the draft marker if any, the wait. The reason, the number and the
 * wait are always whole. When the row is too long the repository's owner goes first, then the draft marker is
 * shortened and left out, then the start of the repository's name goes.
 */
function needsLine(
  repo: string,
  number: number,
  reason: string,
  draft: boolean,
  age: string,
): string {
  const short = cleanLine(repo, 400).replace(/^[^/]*\//, '')
  const needed = Math.min(length(`${short} #${number}`), NAME_FLOOR)
  const room = (marker: string): number => ROW_HARD_MAX - length(` · ${reason}${marker} · ${age}`)
  const markers = draft ? DRAFT_MARKERS : ([''] as const)
  const marker = markers.find((m) => room(m) >= needed) ?? ''
  return `${fitPull(repo, number, room(marker))} · ${reason}${marker} · ${age}`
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
 * `owner/repo #412` within `max` characters. The number never gives way. The owner goes first: `repo #412`. A
 * repository too long even alone keeps its end, after the owner when there is room for both.
 */
export function fitPull(repo: string, number: number, max: number): string {
  const suffix = ` #${number}`
  const room = max - Array.from(suffix).length
  const full = cleanLine(repo, 400)
  const chars = Array.from(full)
  if (chars.length <= room) return `${full}${suffix}`
  const slash = full.indexOf('/')
  if (slash > 0) {
    const short = full.slice(slash + 1)
    if (Array.from(short).length <= room) return `${short}${suffix}`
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

/** The pull request for speech, whole: GitHub allows 100 characters each for the owner and the repository. */
function pullSpoken(item: Item): string | null {
  if (item.repo === null || item.number === null) return null
  return `${cleanLine(item.repo, 201)}, pull request ${item.number}`
}

/** What a click on a pull request's row does: open that pull request, only when its address is exactly a GitHub pull request page. */
function pullAction(item: Item, windowEnabled: boolean): MenuAction | undefined {
  if (item.url !== null && isPullPageUrl(item.url)) return { type: 'link', url: item.url }
  return windowEnabled ? { type: 'open' } : undefined
}

/** A notice about PRowlet itself: what is wrong, in a phrase. */
function noticeReason(item: Item): string {
  if (item.title === ACCOUNT_NOTICE_TITLE) {
    return knownReason(item.why ?? '') ?? 'GitHub account unusable'
  }
  return knownReason(item.why ?? '') ?? shortReason(item.title)
}

function needsRow(item: Item, windowEnabled: boolean): MenuRow {
  const age = ageShort(item.ageMs)
  const action = pullAction(item, windowEnabled)
  const spokenName = pullSpoken(item)
  let title: string
  let said: string
  if (item.repo === null || item.number === null) {
    said = noticeReason(item)
    title = `${said} · ${age}`
  } else {
    const { reason, draft } = reasonOf(item)
    title = needsLine(item.repo, item.number, reason, draft, age)
    said = `${spokenName}, ${reason}${draft ? ', draft ready' : ''}`
  }
  return {
    kind: 'item',
    title,
    spoken: `Needs you: ${said}, waiting ${ageSpoken(item.ageMs)}`,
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
  const spokenName = pullSpoken(item) ?? cleanLine(item.title, 200)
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
  kind: 'problem' | 'paused' | 'waiting' | 'notice'
  line: string
  spoken: string
  /** The label of the row that opens the window while this stands. */
  open: string
  /** The status row's spoken text, when the line is too terse to read aloud. */
  said?: string
}

const WHY_OPEN = 'Open PRowlet to see why'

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
        open: WHY_OPEN,
      }
    case 'account_mismatch':
      return {
        kind: 'problem',
        line: 'GitHub is another account',
        spoken: 'problem: GitHub is answering as another account',
        open: WHY_OPEN,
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

/** A pause: how long ago it started and how many queued reviews wait for it to end. */
function pausedCondition(
  inbox: InboxDocument,
  paused: NonNullable<InboxDocument['health']['paused']>,
): Condition {
  const since =
    paused.since === null ? null : Date.parse(inbox.generatedAt) - Date.parse(paused.since)
  // a start in the future (the clock was set back) says nothing about how long ago
  const ms = since === null || since < 0 ? null : since
  const ago =
    ms === null
      ? ''
      : ms < 60_000
        ? ' just now'
        : ageShort(ms) === 'yesterday'
          ? ' yesterday'
          : ` ${ageShort(ms)} ago`
  const { queued } = inbox.health.queue
  const limit = paused.by === 'you' ? '' : ' · usage limit'
  const waiting = queued > 0 ? `${queued} waiting` : 'reviews wait'
  const saidAgo = ms === null ? '' : ` ${ageSpoken(ms)} ago`
  const saidWaiting = queued > 0 ? `${plural(queued, 'review', 'reviews')} waiting` : 'reviews wait'
  return {
    // Either way it stands until the owner resumes it: PRowlet pausing itself is not a wait that ends by itself.
    kind: 'paused',
    line: `Paused${ago}${limit} · ${waiting}`,
    spoken: paused.by === 'you' ? 'paused by you' : 'paused, usage limit reached',
    said: `Paused${paused.by === 'you' ? ' by you' : ' for the usage limit'}${saidAgo}, ${saidWaiting}`,
    open: OPEN_LABEL,
  }
}

/** The wait for the usage limit: when it ends and when Claude is next asked, in the longest words that fit a row. */
function waitingCondition(
  inbox: InboxDocument,
  wait: NonNullable<InboxDocument['health']['usageLimit']>,
): Condition {
  const now = Date.parse(inbox.generatedAt)
  const { zone } = inbox.health
  const until = shortWhen(Date.parse(wait.until), now, zone)
  const check = checkWords(
    {
      ...(wait.nextCheckAt === undefined ? {} : { nextCheck: Date.parse(wait.nextCheckAt) }),
      ...(wait.checking === undefined ? {} : { checking: wait.checking }),
    },
    now,
    zone,
  )
  const lines = ['Waiting for Claude until', 'Usage limit until', 'Until'].map(
    (lead) => `${lead} ${until}${check === null ? '' : ` · ${check}`}`,
  )
  return {
    kind: 'waiting',
    line: lines.find((line) => line.length <= ROW_HARD_MAX) ?? (lines.at(-1) as string),
    spoken: 'paused, usage limit reached',
    open: OPEN_LABEL,
    said: `Waiting for Claude, usage limit, until ${until}${check === null ? '' : `, ${check}`}`,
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
      open: OPEN_LABEL,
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
  if (health.paused !== null) return pausedCondition(inbox, health.paused)
  if (health.usageLimit !== null) return waitingCondition(inbox, health.usageLimit)
  if (github !== null) return github
  if (health.throttle !== null) {
    return {
      kind: 'notice',
      line: 'Claude is rate-limiting · retrying',
      spoken: 'Claude is rate-limiting, retrying',
      open: OPEN_LABEL,
    }
  }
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

/** What decides the icon, each a fact of the inbox or of its condition. */
export type IconFacts = {
  condition: 'problem' | 'paused' | 'waiting' | 'notice' | null
  needs: number
  approved: boolean
  reviewing: boolean
  quiet: boolean
}

/** The first state that is true, in the order the states are listed here. Only the owner ends a pause; a wait ends by itself. */
export function iconFor(facts: IconFacts): IconState {
  const { condition, needs, reviewing } = facts
  if (condition === 'problem') return 'problem'
  if (condition === 'paused') return 'paused'
  if (condition === 'waiting') return 'waiting'
  if (needs > 0) return reviewing ? 'needs-reviewing' : 'needs'
  if (facts.approved) return 'approved'
  if (reviewing) return 'reviewing'
  if (condition === 'notice') return 'retrying'
  return facts.quiet ? 'quiet' : 'idle'
}

/** The icon for an applet of an older version, which knows these states only: a wait is a pause to it. */
export function legacyIconFor(facts: IconFacts): IconState {
  const { condition, needs, reviewing } = facts
  if (condition === 'problem') return 'problem'
  if (condition === 'paused' || condition === 'waiting') return 'paused'
  if (needs > 0) return 'needs'
  return reviewing ? 'reviewing' : 'idle'
}

const WAITING_SPOKEN = 'waiting for Claude, usage limit reached'

/**
 * The icon's name for a screen reader: the product first, then the most important fact, then the mode. It says what the
 * icon shows, so a state an older applet cannot draw is not named to it either.
 */
export function spokenName(
  icon: IconState,
  condition: Condition | null,
  needs: number,
  /** True while one is under review; with several places and several under review, how many. */
  reviewing: boolean | number,
): string {
  const read = typeof reviewing === 'number' ? `${reviewing} pull requests` : 'a pull request'
  const needsWords = needs === 1 ? '1 pull request needs you' : `${needs} pull requests need you`
  const short = `${needs} ${needs === 1 ? 'needs' : 'need'} you`
  // A passing notice is named only when it is what the icon shows.
  if (condition !== null && condition.kind !== 'notice') {
    const words = icon === 'waiting' ? WAITING_SPOKEN : condition.spoken
    return `PRowlet, ${words}${needs > 0 ? `, ${short}` : ''}`
  }
  if (needs > 0)
    return reviewing ? `PRowlet, ${short}, reviewing ${read}` : `PRowlet, ${needsWords}`
  if (icon === 'approved') return 'PRowlet, just approved a pull request'
  if (reviewing) return `PRowlet, reviewing ${read}`
  if (icon === 'retrying' && condition !== null) return `PRowlet, ${condition.spoken}`
  if (icon === 'quiet') return 'PRowlet, quiet hours'
  return 'PRowlet, all clear'
}

/** What the applet announces: a problem first, then something waiting; a pause or a quiet notice announces nothing. */
function attentionOf(condition: Condition | null, needs: number): Attention {
  if (condition?.kind === 'problem') return 'problem'
  return needs > 0 ? 'needs' : 'none'
}

/**
 * When the newest approval that still stands was given, if that was under a minute ago; null otherwise. Not when its
 * notification went out: one that could not be sent goes out later, and the approval is then no news.
 */
function approvedAt(inbox: InboxDocument, approvals: ReadonlyMap<number, number>): number | null {
  const now = Date.parse(inbox.generatedAt)
  for (const item of inbox.recent) {
    const at = item.kind === 'approved' ? approvals.get(item.id) : undefined
    if (at === undefined) continue
    // a time in the future (the clock was set back) is not "a moment ago"
    if (at <= now && now - at < APPROVED_SHOWN_MS) return at
  }
  return null
}

/** The earliest moment after the answer at which it changes with nothing written: in whole seconds, rounded up. */
function refreshAtOf(input: MenuInput, approval: number | null): number | null {
  const { health, generatedAt } = input.inbox
  const now = Date.parse(generatedAt)
  const moments = [
    approval === null ? null : approval + APPROVED_SHOWN_MS,
    input.quietStartsAt ?? null,
    ...[health.quietHours, health.usageLimit, health.throttle, health.reserve].map((held) =>
      held === null ? null : Date.parse(held.until),
    ),
    health.usageLimit?.nextCheckAt === undefined ? null : Date.parse(health.usageLimit.nextCheckAt),
  ].filter((at): at is number => at !== null && at > now)
  return moments.length === 0 ? null : Math.ceil(Math.min(...moments) / 1000)
}

type StatusFacts = {
  inbox: InboxDocument
  condition: Condition | null
  windowEnabled: boolean
  dailyCap: number | null
  reviewing: readonly { repo: string; number: number }[]
  reviewingNow: boolean
  firstRun: boolean
  noRepos: boolean
}

/** The line at the top of the menu: never more than ROW_HARD_MAX characters, however long a repository's name is. */
function statusLine(facts: StatusFacts): string {
  return cleanLine(statusText(facts), ROW_HARD_MAX)
}

function statusText(facts: StatusFacts): string {
  const { inbox, condition, windowEnabled, dailyCap } = facts
  if (condition !== null) return condition.line
  const { quietHours, zone } = inbox.health
  // said while nothing is under review: a review asked for directly may run inside quiet hours
  if (quietHours !== null && !facts.reviewingNow) {
    const until = Date.parse(quietHours.until)
    return `Quiet hours until ${absoluteLocal(until, Date.parse(inbox.generatedAt), zone)}`
  }
  const done = inbox.health.today.reviews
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
  if (facts.noRepos) return NO_REPOS_LINE
  if (!windowEnabled) {
    const today =
      dailyCap === null
        ? `${plural(done, 'review', 'reviews')} today`
        : `${done} of ${dailyCap} reviews today`
    return `Window is off · ${today}`
  }
  if (facts.firstRun) return 'Running · no reviews yet'
  return dailyCap === null
    ? `Running · ${plural(done, 'review', 'reviews')} today`
    : `Running · ${done} of ${dailyCap} reviews today`
}

/** The status line for speech: the pull request under review by its whole name. */
function spokenStatus(status: string, reviewing: NonNullable<MenuInput['reviewing']>): string {
  const [first] = reviewing
  if (!status.startsWith('Reviewing ') || reviewing.length !== 1 || first === undefined) {
    return status
  }
  return `Reviewing ${cleanLine(first.repo, 201)}, pull request ${first.number}`
}

/** What to type when no row of the menu can help. */
function hintFor(
  condition: Condition | null,
  running: boolean,
  windowEnabled: boolean,
  noRepos: boolean,
): string | null {
  if (!running) return SERVICE_HINT
  if (condition?.kind === 'problem') return windowEnabled ? null : DOCTOR_HINT
  return noRepos && condition === null ? NO_REPOS_HINT : null
}

const info = (title: string): MenuRow => ({ kind: 'item', title, spoken: title })

export const FIRST_RUN_ROW = 'Reviews start with new pull requests'
export const NO_REPOS_LINE = 'No repositories set up'
export const NO_REPOS_HINT = 'Set them up: run prowlet init'
export const SERVICE_HINT = 'Run prowlet service install in Terminal'
export const DOCTOR_HINT = 'Run prowlet doctor in Terminal'

export function buildMenuModel(input: MenuInput): MenuModel {
  const { inbox, windowEnabled, dailyCap } = input
  const needs = inbox.needsYou
  const total = Math.max(inbox.counts.needsYou, needs.length)
  const reviewing = inbox.health.queue.reviewing > 0
  const condition = conditionOf(inbox, input.githubFailure)
  const states = input.states ?? MENU_MODEL_VERSION
  const approval = approvedAt(inbox, input.approvals ?? new Map())
  const facts: IconFacts = {
    condition: condition?.kind ?? null,
    needs: total,
    approved: approval !== null,
    reviewing,
    quiet: inbox.health.quietHours !== null,
  }
  const icon = states === LEGACY_MODEL_VERSION ? legacyIconFor(facts) : iconFor(facts)
  const recent = inbox.recent.slice(0, RECENT_ROWS_MAX)
  const firstRun =
    inbox.health.today.reviews === 0 &&
    inbox.health.today.attempts === 0 &&
    total === 0 &&
    recent.length === 0
  const noRepos = input.noRepos === true
  const running = inbox.health.service.running
  // The window is served by the service: with either off, no row can open it.
  const canOpen = windowEnabled && running

  const status = statusLine({
    inbox,
    condition,
    windowEnabled,
    dailyCap,
    reviewing: input.reviewing ?? [],
    reviewingNow: reviewing,
    firstRun,
    noRepos,
  })
  const paused = inbox.health.paused !== null
  const rows: MenuRow[] = [
    {
      kind: 'item',
      title: status,
      spoken: condition?.said ?? spokenStatus(status, input.reviewing ?? []),
      ...(canOpen ? { action: { type: 'open' } as const } : {}),
    },
  ]
  if (paused) {
    rows.push({
      kind: 'item',
      title: RESUME_LABEL,
      spoken: RESUME_LABEL,
      action: { type: 'resume' },
    })
  } else if (inbox.health.usageLimit !== null) {
    // the same command: during a wait it asks Claude now; a pause has its own row and no checks
    rows.push({
      kind: 'item',
      title: CHECK_NOW_LABEL,
      spoken: CHECK_NOW_LABEL,
      action: { type: 'resume' },
    })
  }
  const hint = hintFor(condition, running, windowEnabled, noRepos)
  if (hint !== null) rows.push(info(hint))
  rows.push({ kind: 'separator' })

  if (total === 0) {
    rows.push({ kind: 'item', title: 'Nothing needs you', spoken: 'Nothing needs you' })
    if (firstRun && !noRepos) rows.push(info(FIRST_RUN_ROW))
  } else {
    rows.push({ kind: 'heading', title: `Needs you (${total})`, spoken: `Needs you, ${total}` })
    const shown = needs.slice(0, NEEDS_ROWS_MAX)
    for (const item of shown) rows.push(needsRow(item, canOpen))
    const more = total - shown.length
    if (more > 0) {
      rows.push(
        canOpen
          ? {
              kind: 'item',
              title: `See all ${total} in PRowlet`,
              spoken: `See all ${total} in PRowlet`,
              action: { type: 'open' },
            }
          : info(`${more} more: run prowlet inbox in Terminal`),
      )
    }
  }

  if (recent.length > 0) {
    rows.push({ kind: 'heading', title: 'Recent', spoken: 'Recent' })
    for (const item of recent) rows.push(recentRow(item, canOpen))
  }

  rows.push({ kind: 'separator' })
  if (canOpen) {
    const label = condition?.open ?? OPEN_LABEL
    rows.push({ kind: 'item', title: label, spoken: label, action: { type: 'open' }, key: 'o' })
  }
  if (!paused) {
    rows.push({ kind: 'item', title: PAUSE_LABEL, spoken: PAUSE_LABEL, action: { type: 'pause' } })
  }
  rows.push({ kind: 'item', title: QUIT_LABEL, spoken: QUIT_LABEL, action: { type: 'quit' } })

  return {
    version: states,
    icon,
    attention: attentionOf(condition, total),
    countText: '',
    spoken: spokenName(
      icon,
      condition,
      total,
      inbox.health.places !== undefined && inbox.health.queue.reviewing > 1
        ? inbox.health.queue.reviewing
        : reviewing,
    ),
    rows,
    ...(states === LEGACY_MODEL_VERSION ? {} : { refreshAt: refreshAtOf(input, approval) }),
  }
}

/** What the applet shows when it cannot read the model at all: a problem icon, one sentence, and the way out. */
export function unreachableModel(): MenuModel {
  const line = "Can't reach PRowlet"
  return {
    version: MENU_MODEL_VERSION,
    refreshAt: null,
    icon: 'problem',
    attention: 'problem',
    countText: '',
    spoken: `PRowlet, problem: ${line.toLowerCase()}`,
    rows: [
      { kind: 'item', title: line, spoken: line },
      info(DOCTOR_HINT),
      { kind: 'separator' },
      { kind: 'item', title: QUIT_LABEL, spoken: QUIT_LABEL, action: { type: 'quit' } },
    ],
  }
}
