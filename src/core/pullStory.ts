// What the pull request page says in words: where the review stands (the header), what the newest review decided
// (the review card's first line) and, when nothing waits on the owner, what happened last and what comes next. Built
// only from what PRowlet stored; the window draws the sentences and adds nothing of its own.
//
//   PullView (jobs, outcomes, notifications) + PullDetail (the newest review record)
//        └─► PullStory { head, state, review, happened, next }

import type { PullDetail } from './pullDetail.js'
import { shortSha } from './history.js'
import { NEEDS_YOU_SUMMARIES } from './publication-policy.js'
import type { NeedsYouReason } from './publication-types.js'
import { stateWords } from './stateWords.js'
import type { StateWords } from './stateWords.js'
import type { PullView } from './views.js'

export type PullStory = {
  /** The newest commit PRowlet knows of, in full; null when it knows none. */
  head: string | null
  state: StateWords | null
  review: {
    /** The outcome in one line: "Not approved: 1 blocker", "Approved", "Posted nothing: ...". */
    line: string
    /** The commit the review read, in full. */
    commit: string
    /** The pull request has a newer commit than the one reviewed. */
    moved: boolean
  } | null
  /** Why there is no review to show yet (queued, reviewing, failed, a dry run, never reviewed); null when a review was kept. */
  pending: string | null
  /** Why the approval was held back, from the notice of the review's own commit (a posted Comment); null when none. */
  held: string | null
  /** No review ran for the newest commit: PRowlet stopped before reading it (a fork, a sensitive or too big change). */
  notRun: boolean
  /** What happened last, in words; shown when nothing waits on the owner. */
  happened: string
  /** What comes next, in words. */
  next: string
}

const count = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`

/** The outcome of a review in one line. `whyNothing` is PRowlet's own sentence for why it wrote nothing, when it has one. */
export function reviewLine(
  detail: PullDetail,
  moved: boolean,
  whyNothing: string | null,
  reasonShownAbove = false,
): string {
  const kept = detail.findings.filter((f) => f.kept).length
  const keptAll = Object.values(detail.counts).reduce((a, b) => a + b, 0)
  const blockers = detail.counts['blocker'] ?? 0
  const notApproved =
    blockers > 0 ? `Not approved: ${count(blockers, 'blocker', 'blockers')}` : null
  const findings = count(Math.max(kept, keptAll), 'finding', 'findings')
  switch (detail.postedKind) {
    case 'approval':
      return 'Approved'
    case 'comment':
      return [
        notApproved,
        detail.gate === 'PASS' && keptAll === 0
          ? 'Posted a Comment: no blocking findings'
          : `Posted a Comment with ${findings}`,
      ]
        .filter((x) => x !== null)
        .join('. ')
    case 'draft':
      return [notApproved, `Kept as a private draft with ${findings}`]
        .filter((x) => x !== null)
        .join('. ')
    default: {
      // "the author pushed a new commit" is said only when the stored reason says the head moved; a pull request
      // that gained a newer commit later keeps its own reason, and the page says there is a newer commit apart.
      const why =
        whyNothing === NEEDS_YOU_SUMMARIES.head_moved
          ? 'the author pushed a new commit while PRowlet was reviewing'
          : whyNothing === null
            ? 'it needs your own review'
            : whyNothing.replace(/^([A-Z])(?=[a-z])/, (c) => c.toLowerCase())
      return [
        // the reason is given once, under "Why it needs you"; only the head-move explanation is worth repeating
        reasonShownAbove && whyNothing !== NEEDS_YOU_SUMMARIES.head_moved
          ? 'Posted nothing'
          : `Posted nothing: ${why.replace(/\.$/, '')}`,
        notApproved,
      ]
        .filter((x) => x !== null)
        .join('. ')
    }
  }
}

/** The reasons a review ran and still left the pull request to the owner; every other reason means no review ran. */
const RAN_REASONS: readonly NeedsYouReason[] = [
  'malformed_verdict',
  'unknown_gate',
  'gate_reasons',
  'inconsistent_verdict',
  'gate_stop',
  'steered_tool_call',
  'head_moved',
]
const RAN_SENTENCES: ReadonlySet<string> = new Set(RAN_REASONS.map((r) => NEEDS_YOU_SUMMARIES[r]))

const OUTCOME_HAPPENED: Record<string, string> = {
  approved: 'PRowlet approved',
  posted: 'PRowlet posted a Comment on',
  draft: 'PRowlet left a private draft for',
  needs_you: 'PRowlet left it for you on',
}

export function pullStory(view: PullView, detail: PullDetail | null): PullStory {
  const newest = view.jobs[0]
  const head = newest?.headSha ?? null
  const hasEarlier = view.outcomes.length > 0
  const state =
    newest === undefined
      ? null
      : stateWords({
          state: view.review?.state === 'reviewing' ? 'reviewing' : newest.state,
          ...(view.review?.state === 'queued'
            ? { place: view.review.place, held: view.review.held ?? null }
            : {}),
          failure: newest.failure,
          commit: shortSha(newest.headSha),
          hasEarlier,
        })
  const moved = detail !== null && head !== null && head !== detail.headSha
  const stopNotice =
    detail === null
      ? undefined
      : view.notifications.find((n) => n.commit === detail.headSha && n.kind === 'needs_you')
  const whyNothing = stopNotice?.why ?? null
  const last = view.outcomes[0]
  const happened =
    last === undefined
      ? newest === undefined
        ? 'PRowlet has not looked at it yet.'
        : 'PRowlet has not reviewed it yet.'
      : `${OUTCOME_HAPPENED[last.kind] ?? 'PRowlet did something on'} commit ${shortSha(last.headSha)}.`
  const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
  // The reason is given once, here; the header and the timeline only refer to it. A command in backticks is plain text.
  const reasonOf = (text: string): string => cap(text.replace(/`/g, '').replace(/\.$/, ''))
  // A failed review has one reason: the sentence of its own failed notice (what the Failed list shows), else the one
  // stored on the job.
  const failedNotice =
    newest === undefined
      ? undefined
      : view.notifications.find(
          (n) => n.kind === 'failed' && n.commit === newest.headSha && !n.dry && n.why !== null,
        )
  const stopped =
    newest === undefined
      ? undefined
      : view.notifications.find(
          (n) => n.kind === 'needs_you' && n.commit === newest.headSha && !n.dry,
        )
  const stoppedNeedsYou = stopped !== undefined
  // what the review card says of a commit PRowlet left to the owner with no review kept
  const notRun =
    detail === null &&
    stopped?.why !== undefined &&
    stopped.why !== null &&
    !RAN_SENTENCES.has(stopped.why)
  const pending =
    detail !== null
      ? null
      : newest === undefined
        ? 'PRowlet has not reviewed this pull request yet.'
        : newest.dry && newest.state === 'done'
          ? 'The last review was a dry run: nothing was kept or posted. Review again runs it for real.'
          : newest.state === 'failed'
            ? `Why it failed: ${reasonOf(failedNotice?.why ?? newest.failure ?? 'it did not finish').replace(/^(?!Claude|GitHub|PRowlet)./, (c) => c.toLowerCase())}.${
                newest.attempts > 0
                  ? ` It was tried ${count(newest.attempts, 'time', 'times')}.`
                  : ''
              }`
            : newest.state === 'done'
              ? stoppedNeedsYou
                ? notRun
                  ? 'No review ran for this commit: PRowlet stopped before reading it. The reason is above.'
                  : stopped.why !== null && RAN_SENTENCES.has(stopped.why)
                    ? 'The review ran, but PRowlet kept nothing from it. The reason is above.'
                    : 'PRowlet kept no review of this commit. The reason is above.'
                : 'The review finished and kept no findings.'
              : 'No review has been kept for this commit yet.'
  const held =
    detail === null
      ? null
      : (view.notifications.find(
          (n) => n.kind === 'posted' && n.commit === detail.headSha && !n.dry && n.why !== null,
        )?.why ?? null)
  return {
    head,
    state,
    pending,
    held,
    notRun,
    review:
      detail === null
        ? null
        : {
            line: reviewLine(detail, moved, whyNothing, stopNotice?.waiting === true),
            commit: detail.headSha,
            moved,
          },
    happened,
    next:
      state !== null
        ? state.next
        : 'Nothing more happens unless the author pushes a new commit or you ask for a review.',
  }
}
