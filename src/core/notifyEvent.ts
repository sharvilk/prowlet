// What the notifier is told and what it says about it. Everything here is pure: the same event always
// gives the same text. Pull request titles and repository names are written by strangers, so every
// piece of text is cleaned and capped here, before any channel sees it.

import { lookAt } from './lastLook.js'
import { stripHidden } from './markup.js'
import type { Severity } from './findings.js'

export type NotifyKind =
  'draft_ready' | 'needs_you' | 'no_findings' | 'posted' | 'approved' | 'failed' | 'reminder'

/** How many findings of each kind a review left. Missing or zero entries are not mentioned. */
export type FindingCounts = {
  blocker?: number
  major?: number
  minor?: number
  nit?: number
  question?: number
}

/**
 * The notifier's counts for a review's findings, each severity under its own name. A question (a
 * finding the verifier could not disprove) is not a severity:
 * the publish step adds its `question` count itself.
 */
export function countFindings(findings: readonly { severity: Severity }[]): FindingCounts {
  const counts: FindingCounts = {}
  for (const { severity } of findings) counts[severity] = (counts[severity] ?? 0) + 1
  return counts
}

export type NotifyEvent = {
  kind: NotifyKind
  /** `owner/name`. */
  repo: string
  number: number
  title: string
  /** The pull request's address; shown only when it is an https address. */
  url?: string | undefined
  /** One line of detail, such as why it needs the owner. */
  summary?: string | undefined
  counts?: FindingCounts | undefined
  /** A pending review (a private draft) was made for it. Absent means none. */
  draft?: boolean | undefined
}

/** `[notify] headline`: what a pull request left for the owner to review says first. */
export type HeadlineStyle = 'reason_first' | 'needs_you' | 'reason_only'

export const HEADLINE_STYLES: readonly HeadlineStyle[] = [
  'reason_first',
  'needs_you',
  'reason_only',
]

export const DEFAULT_HEADLINE_STYLE: HeadlineStyle = 'reason_first'

export type NotifyChannel = 'macos' | 'webhook'

const MAX_CHANNEL_LABEL = 32

/**
 * How a channel is named in a sentence for the owner. A name this build does not know is shown as
 * itself, cut to a short length and with anything but letters, digits, `_` and `-` replaced.
 */
export function channelName(channel: string): string {
  if (channel === 'macos') return 'macOS notifications'
  if (channel === 'webhook') return 'the webhook'
  return channel.slice(0, MAX_CHANNEL_LABEL).replace(/[^A-Za-z0-9_-]/g, '?')
}

/** Why a notification did not go out. The text never contains the webhook address or the notification text. */
export type NotifyError =
  | { kind: 'config'; message: string }
  | { kind: 'spawn'; message: string }
  | { kind: 'exit_code'; code: number | null }
  | { kind: 'timeout' }
  | { kind: 'network'; message: string }
  | { kind: 'unexpected'; message: string }
  | { kind: 'redirect'; status: number }
  | { kind: 'http_status'; status: number }

export type NotifyResult =
  | { channel: NotifyChannel; status: 'sent' }
  | { channel: NotifyChannel; status: 'unavailable'; reason: string }
  | { channel: NotifyChannel; status: 'failed'; error: NotifyError }

export const LIMITS = {
  title: 60,
  subtitle: 80,
  body: 200,
  repo: 100,
  prTitle: 150,
  summary: 140,
  /** A held pull request's reason where it is told whole. */
  reason: 300,
} as const

const ELLIPSIS = '…'

// Every character the Unicode standard marks as ignorable when displayed (soft hyphen, Hangul fillers,
// variation selectors and the like), the same property `markup.ts` strips. A zero-width joiner inside an
// emoji sequence is dropped too, so such a sequence may show as separate emoji, and dropping the emoji
// presentation selector shows some emoji (a heart, a warning sign, a keycap) as plain text symbols.
const IGNORABLE = /^\p{Default_Ignorable_Code_Point}$/u

/** Controls, the invisible and direction-changing characters, tag characters, and line and paragraph separators. */
function isDroppedCodePoint(cp: number): boolean {
  return (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0xfeff ||
    (cp >= 0xe0000 && cp <= 0xe0fff) ||
    (cp >= 0xfff9 && cp <= 0xfffb) ||
    (cp >= 0xd800 && cp <= 0xdfff) ||
    (cp >= 0xad && IGNORABLE.test(String.fromCodePoint(cp)))
  )
}

/**
 * One clean line: tabs and line breaks become a space, other control and invisible characters are
 * dropped, runs of whitespace collapse, and the result is cut to `max` characters (counted as code
 * points) with an ellipsis. Quotes, backslashes and the rest are left alone: they are only ever passed
 * as data, never interpolated into a script or a command.
 */
export function cleanLine(text: unknown, max: number): string {
  if (typeof text !== 'string') return ''
  let out = ''
  let pendingSpace = false
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    if (
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0d ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      cp === 0x20 ||
      cp === 0xa0
    ) {
      pendingSpace = out.length > 0
      continue
    }
    if (isDroppedCodePoint(cp)) continue
    if (pendingSpace) out += ' '
    pendingSpace = false
    out += ch
  }
  const points = Array.from(out)
  return points.length <= max
    ? out
    : points
        .slice(0, Math.max(0, max - 1))
        .join('')
        .trimEnd() + ELLIPSIS
}

const LINK_BREAK = String.fromCodePoint(0x200b)

/**
 * Puts a zero-width space after every `://`, so a chat or the notification centre does not turn a
 * web address inside a pull request title into a link or an unfurled preview. Run it after
 * `cleanLine`, which drops zero-width characters.
 */
export function breakLinks(text: string): string {
  return text.replaceAll('://', `://${LINK_BREAK}`)
}

/**
 * A cleaned pull request title shown as a quotation, so it reads as the author's words and not as
 * PRowlet's. Curly quotation marks inside the title become straight ones, so it cannot close its own quotation.
 */
export function quoteTitle(title: string): string {
  const inner = title.replace(/[\u201c\u201d\u201e\u201f]/g, '"')
  return inner === '' ? '' : `\u201c${inner}\u201d`
}

/** The event with no secret and nothing of this computer in the words that leave PRowlet with it. */
export function withoutLocal(event: NotifyEvent): NotifyEvent {
  // hidden characters go first: a path with one inside is that path again once they are gone
  const clean = <T>(text: T): T | string =>
    typeof text === 'string' ? lookAt(stripHidden(text).text).text : text
  return { ...event, title: clean(event.title), summary: clean(event.summary) }
}

/** A pull request address worth showing: https, no embedded login. Anything else is dropped. */
export function safePullRequestUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2000) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
    return url.href
  } catch {
    return undefined
  }
}

const HEADLINES: Record<NotifyKind, string> = {
  draft_ready: 'Draft ready',
  needs_you: 'Needs you',
  no_findings: 'No findings',
  posted: 'Review posted',
  approved: 'Approved',
  failed: 'Review failed',
  reminder: 'Still waiting',
}

/** What the summary of a request for changes starts with ("Requested changes: 1 blocker, 2 major."). */
export const REQUEST_PREFIX = 'Requested changes: '

/** Whether a posted review's summary says it is a request for changes: the one test every surface uses to tell a request from a Comment. */
export function isRequestSummary(summary: string | null | undefined): boolean {
  return typeof summary === 'string' && summary.startsWith(REQUEST_PREFIX)
}

/** The kind's words; a posted review that is a request for changes says so, whatever surface shows it. */
export function headline(kind: NotifyKind, summary?: string | null): string {
  return kind === 'posted' && isRequestSummary(summary) ? 'Requested changes' : HEADLINES[kind]
}

const DRAFT_HELD = 'Draft ready, your own review needed'

/** A reason as a headline: one line, without its closing full stop. */
const reasonHeadline = (summary: string | null | undefined): string =>
  cleanLine(summary, LIMITS.reason).replace(/\.$/, '')

/**
 * The headline of a pull request left for the owner, or null where the kind's own words apply: another
 * kind, a notice about PRowlet itself, or `headline = "needs_you"`. `draft` says a pending review exists.
 * Without one it stays "Needs you": some of those reasons ask for no review ("You reviewed it yourself ...").
 */
export function heldHeadline(
  style: HeadlineStyle,
  item: { kind: NotifyKind; summary?: string | null | undefined; pull: boolean; draft: boolean },
): string | null {
  if (style === 'needs_you' || item.kind !== 'needs_you' || !item.pull) return null
  const reason = style === 'reason_only' ? reasonHeadline(item.summary) : ''
  if (reason !== '') return reason
  return item.draft ? DRAFT_HELD : HEADLINES.needs_you
}

/** A waiting item as a terminal list shows it: its headline in the middle of a line, and whether that is its reason. */
export function inlineHeadline(item: {
  kind: NotifyKind
  why: string | null
  headline?: string | undefined
}): { words: string; isReason: boolean } {
  const held = item.headline
  if (held === undefined) {
    return { words: headline(item.kind, item.why).toLowerCase(), isReason: false }
  }
  // A reason keeps its own capitals: it can name a file or a setting.
  const isReason = item.why !== null && item.why.startsWith(held)
  return { words: isReason ? held : held.toLowerCase(), isReason }
}

/** `1 major, 2 nits`; empty when there is nothing to count. */
export function describeCounts(counts: FindingCounts | null | undefined): string {
  if (counts === undefined || counts === null || typeof counts !== 'object') return ''
  const parts: string[] = []
  const add = (n: number | undefined, one: string, many: string): void => {
    if (typeof n === 'number' && Number.isInteger(n) && n > 0)
      parts.push(`${n} ${n === 1 ? one : many}`)
  }
  add(counts.blocker, 'blocker', 'blockers')
  add(counts.major, 'major', 'major')
  add(counts.minor, 'minor', 'minor')
  add(counts.nit, 'nit', 'nits')
  add(counts.question, 'question', 'questions')
  return parts.join(', ')
}

export type NotificationText = {
  /** `PRowlet: Draft ready` */
  title: string
  /** `acme/api#412` */
  subtitle: string
  /** The pull request's title and the detail. */
  body: string
}

/** The shortest title worth showing after a reason; with less room it is left out. */
const MIN_TITLE = 12

const joined = (parts: readonly string[]): string => parts.filter((p) => p !== '').join(' · ')

/**
 * The body of a held pull request: the reason, then the title, then the counts. The title gives way first,
 * then the counts, so the reason keeps all the room there is. `told` says the headline already holds the whole reason.
 */
function heldBody(event: NotifyEvent, told: boolean): string {
  const reason = told ? '' : cleanLine(event.summary, LIMITS.body)
  const all = describeCounts(event.counts)
  const counts = joined([reason, all]).length > LIMITS.body ? '' : all
  const rest = joined([reason, counts])
  const room = LIMITS.body - rest.length - (rest === '' ? 0 : ' · '.length) - 2
  const title =
    room < MIN_TITLE ? '' : quoteTitle(cleanLine(event.title, Math.min(LIMITS.prTitle, room)))
  return cleanLine(joined([reason, title, counts]), LIMITS.body)
}

/** The body of every other notification: the pull request's title, then the detail. */
function plainBody(event: NotifyEvent): string {
  const detail = [describeCounts(event.counts), cleanLine(event.summary, LIMITS.summary)].filter(
    (p) => p !== '',
  )
  // The title gives way when the whole line would pass the body limit, so the detail (an instruction, often) survives.
  const room = LIMITS.body - detail.join(' · ').length - ' · '.length - 2
  const lead = quoteTitle(
    cleanLine(
      event.title,
      detail.length === 0 ? LIMITS.prTitle : Math.min(LIMITS.prTitle, Math.max(room, MIN_TITLE)),
    ),
  )
  return cleanLine(joined([lead, ...detail]), LIMITS.body)
}

/** Whether a headline of `reason_only` holds the whole reason, so nothing else needs to say it. */
export function headlineTellsAll(held: string, summary: string | undefined): boolean {
  return held === reasonHeadline(summary) && !held.endsWith(ELLIPSIS)
}

/** The three lines a desktop notification shows. */
export function notificationText(
  raw: NotifyEvent,
  style: HeadlineStyle = DEFAULT_HEADLINE_STYLE,
): NotificationText {
  const event = withoutLocal(raw)
  const repo = cleanLine(event.repo, LIMITS.repo)
  const number = Number.isInteger(event.number) && event.number >= 0 ? `#${event.number}` : ''
  const held = heldHeadline(style, {
    kind: event.kind,
    summary: event.summary,
    pull: number !== '',
    draft: event.draft === true,
  })
  const words = held ?? headline(event.kind, event.summary)
  const title = cleanLine(`PRowlet: ${words}`, LIMITS.title)
  const body =
    held === null
      ? plainBody(event)
      : heldBody(event, title === `PRowlet: ${held}` && headlineTellsAll(held, event.summary))
  return {
    title: held === null ? title : breakLinks(title),
    subtitle: cleanLine(`${repo}${number}`, LIMITS.subtitle),
    // An empty body can make `display notification` fail, so the headline stands in for it.
    body: body === '' ? title : breakLinks(body),
  }
}
