// The outbox: what PRowlet has to tell the owner, kept in the state database from the moment the
// thing happens until the notification went out. Each row is one notification item and carries the
// three facts the reminder rule needs (`notifiedAt`, `lastTouchedAt`, `reminded`). This file is the
// pure part: the shapes, how each kind of row is built, and how a row becomes the event the
// notifier sends. Sending is notifySender.ts; touched is touched.ts; the table is in ports.
//
//   review ends / condition begins ─► NewNotification ─► written with the outcome (one transaction)
//        │
//        ▼  (later, off the poll path)
//   StoredNotification ─ eventOf ─► NotifyEvent ─► notifier.send ─► notifiedAt recorded
//
// Text that came from a pull request (its title) travels in the row and is cleaned by the notifier
// when it is shown; the sentences PRowlet writes itself are fixed.

import { accountMismatchSentence } from './account.js'
import { budgetReason, engineReason, failureSentence, INTERRUPTED_REASON } from './history.js'
import type { FailureKind as EngineFailureKind } from './engineTypes.js'
import {
  DEFAULT_HEADLINE_STYLE,
  LIMITS,
  REQUEST_PREFIX,
  cleanLine,
  headline,
  heldHeadline,
} from './notifyEvent.js'
import type { FindingCounts, HeadlineStyle, NotifyEvent, NotifyKind } from './notifyEvent.js'
import type { WaitingItem } from './reminder.js'

/** A notification about the state of PRowlet itself rather than one pull request. */
export type NotificationCondition = 'breaker' | 'usage_limit'

export type NewNotification = {
  kind: NotifyKind
  jobId: number | null
  /** Lower-case `owner/name`; null for a condition. */
  repo: string | null
  number: number | null
  /** The head the notification is about; a changed head counts as the owner touching it. */
  headSha: string | null
  title: string
  summary: string | null
  counts: FindingCounts | null
  /** The pending review's id (digits), when the publisher made one. */
  reviewId: string | null
  condition: NotificationCondition | null
  /** Raising the same episode twice keeps the first row. */
  episode: string | null
  /** A dry run: the row is the record that it would have been sent, and it is never sent. */
  dry: boolean
  createdAt: number
}

export type StoredNotification = NewNotification & {
  id: number
  /** When it was sent (or given up on, or found to have nothing to send to); null while it waits. */
  notifiedAt: number | null
  /** Sends tried and failed. */
  attempts: number
  /** A failed send is tried again after this time. */
  retryAt: number | null
  lastTouchedAt: number | null
  reminded: boolean
  /** The item a `reminder` row is about. */
  reminderOf: number | null
  /** A failed read of GitHub for the touched check is tried again after this time. */
  touchRetryAt: number | null
}

/** A sent item that waits on the owner; what `remindersDue` reads. */
export type WaitingNotification = StoredNotification & WaitingItem

/** The job fields every pull request notification needs. */
export type NotifiedJob = {
  jobId: number
  /** Lower-case `owner/name`. */
  repo: string
  number: number
  headSha: string
  title: string
}

const base = (
  now: number,
): Pick<
  NewNotification,
  'summary' | 'counts' | 'reviewId' | 'condition' | 'episode' | 'dry' | 'createdAt'
> => ({
  summary: null,
  counts: null,
  reviewId: null,
  condition: null,
  episode: null,
  dry: false,
  createdAt: now,
})

function forJob(
  kind: NotifyKind,
  job: NotifiedJob,
): Pick<NewNotification, 'kind' | 'jobId' | 'repo' | 'number' | 'headSha' | 'title'> {
  return {
    kind,
    jobId: job.jobId,
    repo: job.repo,
    number: job.number,
    headSha: job.headSha,
    title: job.title,
  }
}

/** A clean pull request: the review found nothing worth a comment, so no draft was made. */
export function noFindingsNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return { ...forJob('no_findings', job), ...base(now), dry }
}

/** A review that ended `failed` for good (its attempts ran out). */
export function failedNotification(
  job: NotifiedJob,
  reason: EngineFailureKind,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('failed', job),
    ...base(now),
    summary: failureSentence(engineReason(reason)),
    dry,
  }
}

/** A review given up after the process was gone too many times in a row during it. */
export function interruptedNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('failed', job),
    ...base(now),
    summary: failureSentence(INTERRUPTED_REASON),
    dry,
  }
}

/** A review whose passes ran past the review budget: no review was made and none will be at this budget. The sentence is fixed and names the budget. */
export function budgetNotification(
  job: NotifiedJob,
  budgetUsd: number | null,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('failed', job),
    ...base(now),
    summary: failureSentence(budgetReason(budgetUsd)),
    dry,
  }
}

/** A pull request whose diff is too big for one review: no review ran and none will, so the owner is asked to do it. The sentence is fixed. */
export function tooBigNotification(job: NotifiedJob, now: number, dry: boolean): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason('too-big')),
    dry,
  }
}

/** A pull request the model could not take in full (the engine saved the prompt to a file): the review would be partial, so none is made and the owner is asked to do it. The sentence is fixed. */
export function promptTooLargeNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason('prompt-too-large')),
    dry,
  }
}

/** A pull request whose repository's REVIEW.md has steering or hidden text: no review ran and none will until the file is fixed. The sentence is fixed and holds none of the file's text. */
export function reviewMdHitNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason('review-md-hit')),
    dry,
  }
}

/** A large pull request whose text holds more matches than the safety scan keeps: no review ran. The sentence is fixed. */
export function scanOverflowNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason('scan-overflow')),
    dry,
  }
}

/** A pull request whose own files stop PRowlet from checking it out or making the checkout safe: no review ran and none will for this head. The sentence is fixed. */
export function unreadableTreeNotification(
  job: NotifiedJob,
  reason: 'unreadable-tree' | 'files-too-large' | 'sanitize-failed',
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason(reason)),
    dry,
  }
}

/** A review stopped because a pass opened a path outside its checkout: no draft was made and none will be. The sentence is fixed and holds no path. */
export function outsideReadNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: failureSentence(engineReason('outside-read')),
    dry,
  }
}

/**
 * A pull request that needs the owner and has no pending review to point at: the policy's fixed
 * sentence, or the publisher's. `summary` must be one of PRowlet's own sentences, never outside text.
 */
export function needsYouNotification(
  job: NotifiedJob,
  summary: string,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('needs_you', job),
    ...base(now),
    summary: summary.slice(0, MAX_SUMMARY_CHARS),
    dry,
  }
}

/** What a dry run records for a review that would have left a draft: a `draft_ready` row that is never sent and has no review id, since none was made. */
export function dryDraftNotification(
  job: NotifiedJob,
  counts: FindingCounts,
  now: number,
): NewNotification {
  return { ...forJob('draft_ready', job), ...base(now), counts, dry: true }
}

/** What a dry run records for a review that would have been posted as a Comment: a `posted` row that is never sent and has no review id. */
export function dryPostedNotification(
  job: NotifiedJob,
  counts: FindingCounts,
  now: number,
): NewNotification {
  return { ...forJob('posted', job), ...base(now), counts, dry: true }
}

/** What a dry run records for a review that would have been approved: an `approved` row that is never sent and has no review id. */
export function dryApprovedNotification(
  job: NotifiedJob,
  counts: FindingCounts,
  now: number,
): NewNotification {
  return { ...forJob('approved', job), ...base(now), counts, dry: true }
}

/** A job given up while it was being prepared for review, whatever the cause; no review ran. The sentence is fixed and never carries GitHub's text. */
export function claimFailedNotification(
  job: NotifiedJob,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    ...forJob('failed', job),
    ...base(now),
    summary:
      'The review could not start: PRowlet could not prepare the pull request; the job is given up',
    dry,
  }
}

const CONDITION_TEXT: Record<NotificationCondition, { title: string; summary: string }> = {
  breaker: {
    title: 'Reviews keep failing',
    summary:
      'Reviews failed in a row across pull requests, so they are paused; `prowlet status` has the detail',
  },
  usage_limit: {
    title: 'The Claude usage limit keeps coming back',
    summary:
      'The Claude usage limit keeps coming back; reviews are paused until you run prowlet resume',
  },
}

/** The pass found GitHub answering as another account than the pinned one: PRowlet stopped all GitHub work. Once per episode. */
export function accountMismatchNotification(
  pinned: string,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    kind: 'needs_you',
    jobId: null,
    repo: null,
    number: null,
    headSha: null,
    title: 'GitHub is answering as another account',
    ...base(now),
    summary: accountMismatchSentence(pinned),
    episode: `${ACCOUNT_MISMATCH_EPISODE}${now}`,
    dry,
  }
}

/** Prefix of the `episode` of the mismatch notice; `touched.ts` tells it from the others by it. */
export const ACCOUNT_MISMATCH_EPISODE = 'account_mismatch:'

/** The pass could not get a token for the pinned account (signed out of `gh`, `gh` too old, no settings): all GitHub work waits. Once per episode. */
export function accountUnavailableNotification(
  sentence: string,
  now: number,
  dry: boolean,
): NewNotification {
  return {
    kind: 'needs_you',
    jobId: null,
    repo: null,
    number: null,
    headSha: null,
    title: 'PRowlet cannot use its GitHub account',
    ...base(now),
    summary: sentence,
    episode: `${ACCOUNT_UNAVAILABLE_EPISODE}${now}`,
    dry,
  }
}

/** Prefix of the `episode` of the unavailable-account notice. */
export const ACCOUNT_UNAVAILABLE_EPISODE = 'account_unavailable:'

/** The second `usage_limit` notice: an administrator switched Claude off for the account, which waiting never lifts. */
const ADMIN_TEXT = {
  title: 'Claude reviews are switched off for this account',
  summary:
    'Claude reviews are switched off for this account by an administrator; PRowlet does not wait this out, and each review fails until it is switched back on',
}

/** Prefix of the `episode` of the administrator notice, to tell it from the limit-keeps-coming-back one. */
export const ADMIN_EPISODE = 'admin:'

/** PRowlet itself needs the owner: raised once per episode (`episode` tells episodes apart). */
export function conditionNotification(
  condition: NotificationCondition,
  episode: string,
  now: number,
  dry: boolean,
  admin = false,
): NewNotification {
  const text = admin ? ADMIN_TEXT : CONDITION_TEXT[condition]
  return {
    kind: 'needs_you',
    jobId: null,
    repo: null,
    number: null,
    headSha: null,
    title: text.title,
    ...base(now),
    summary: text.summary,
    condition,
    episode: `${condition}:${admin ? ADMIN_EPISODE : ''}${episode}`,
    dry,
  }
}

/** What the publisher tells the notifier about a pending review it made, a Comment it posted, or an approval it posted. */
export type PublisherEvent = {
  kind: 'draft_ready' | 'needs_you' | 'posted' | 'approved'
  job: NotifiedJob
  /** The review's id on GitHub: 1 to 15 digits; anything else is refused. */
  reviewId: string
  counts?: FindingCounts
  /** One line: why it needs the owner. */
  summary?: string
  dry: boolean
}

/** Longest summary a row keeps; the notifier shortens it further for display. */
export const MAX_SUMMARY_CHARS = 300

/** What the summary of an approval that carried comments starts with ("Approved with 2 minor findings (balanced mode)."). */
export const APPROVED_WITH_PREFIX = 'Approved with '

export { REQUEST_PREFIX }

/** What the summary of a Comment starts with when a request for changes was decided and not made ("Not requested because: ..."). */
export const REQUEST_NOT_MADE_PREFIX = 'Not requested because: '

/** What a reason summary starts with; `clipSummary` cuts by clause only after it. */
export const REASON_PREFIX = 'Not approved because: '
export const MORE_CLAUSES = 'and more'

/**
 * A summary cut to `MAX_SUMMARY_CHARS`. A "Not approved because: a; b; c." summary loses whole trailing
 * clauses and ends "; and more." instead of stopping mid-clause; any other text is cut at the limit.
 */
export function clipSummary(summary: string): string {
  if (summary.length <= MAX_SUMMARY_CHARS) return summary
  if (summary.startsWith(REASON_PREFIX) && summary.endsWith('.')) {
    const clauses = summary.slice(REASON_PREFIX.length, -1).split('; ')
    for (let kept = clauses.length - 1; kept >= 1; kept--) {
      const clipped = `${REASON_PREFIX}${[...clauses.slice(0, kept), MORE_CLAUSES].join('; ')}.`
      if (clipped.length <= MAX_SUMMARY_CHARS) return clipped
    }
  }
  return summary.slice(0, MAX_SUMMARY_CHARS)
}

/**
 * The row for a publisher event. Pass it to the store call that records the publish, to share its
 * transaction. A review id that is not 1 to 15 digits throws and no row is written: a row without
 * the id could never be seen as handled, and would be reminded about for good.
 */
export function publisherNotification(event: PublisherEvent, now: number): NewNotification {
  if (!/^[0-9]{1,15}$/.test(event.reviewId)) {
    throw new Error('the pending review has no usable id, so no notification was recorded')
  }
  return {
    ...forJob(event.kind, event.job),
    ...base(now),
    reviewId: event.reviewId,
    counts: event.counts ?? null,
    summary: event.summary === undefined ? null : clipSummary(event.summary),
    dry: event.dry,
  }
}

/**
 * What the publisher calls when it ends a review that made a pending review (`draft_ready`), needs
 * the owner for something else (`needs_you`) or approved (`approved`). One call writes one row;
 * the sender picks it up on the loop's next turn.
 */
export function raisePublisherEvent(
  store: { raiseNotification(notification: NewNotification): number | null },
  event: PublisherEvent,
  now: number,
): void {
  store.raiseNotification(publisherNotification(event, now))
}

const UNTOUCHED = ', untouched for 4 hours'

/** The one reminder for a waiting item. It names the item by the headline it has under `style`. */
export function reminderNotification(
  item: StoredNotification,
  now: number,
  style: HeadlineStyle = DEFAULT_HEADLINE_STYLE,
): NewNotification {
  const held = heldHeadline(style, {
    kind: item.kind,
    summary: item.summary,
    pull: item.repo !== null && item.number !== null,
    draft: item.reviewId !== null,
  })
  // A long reason is cut here, so the four hours are still said.
  const named =
    held === null ? headline(item.kind) : cleanLine(held, LIMITS.summary - UNTOUCHED.length)
  return {
    ...item,
    kind: 'reminder',
    summary: `${named}${UNTOUCHED}`,
    counts: null,
    reviewId: null,
    condition: item.condition,
    episode: `reminder:${item.id}`,
    createdAt: now,
  }
}

/** The pull request's address, built from its name. */
export function pullRequestUrl(repo: string, number: number): string {
  return `https://github.com/${repo}/pull/${number}`
}

/** The event the notifier sends for a row. A condition has no repository: it is shown as `prowlet`. */
export function eventOf(row: StoredNotification): NotifyEvent {
  const pull = row.repo !== null && row.number !== null
  return {
    kind: row.kind,
    repo: pull ? (row.repo as string) : 'prowlet',
    number: pull ? (row.number as number) : -1,
    title: row.title,
    ...(pull ? { url: pullRequestUrl(row.repo as string, row.number as number) } : {}),
    ...(row.summary === null ? {} : { summary: row.summary }),
    ...(row.counts === null ? {} : { counts: row.counts }),
    ...(row.kind === 'needs_you' && row.reviewId !== null ? { draft: true } : {}),
  }
}
